#!/usr/bin/env node
/**
 * Ollie CLI - Headless vault operations over steganographic carriers.
 *
 * Layer 3 caller: talks only to the Layer 2 `Workflow` API
 * (`src/workflow/workflow-api.js`); Layer 1 codecs are reached
 * exclusively through it.
 *
 * Commands:
 *   node scripts/cli.mjs save   --fromExport seed.json --imagesDir dir --outDir dir --password pw [--threshold k]
 *   node scripts/cli.mjs load   --imagesDir dir --password pw [--outExport out.json]
 *   node scripts/cli.mjs verify --imagesDir dir --password pw
 *   node scripts/cli.mjs import-csv --csv passwords.csv --password pw [--format auto] [--outExport out.json]
 */
import fs from 'fs';
import path from 'path';
import { Workflow } from '../src/workflow/workflow-api.js';

const wf = new Workflow();
const { PasswordVault } = wf.vaultFormat;

function carrierFromFile(filePath) {
    return { name: path.basename(filePath), data: new Uint8Array(fs.readFileSync(filePath)) };
}

/** @returns {Promise<[{name: string, data: Uint8Array}[]|null, Error|null]>} */
async function readCarrierFiles(imagesDir) {
    const names = fs.readdirSync(imagesDir).filter(f => /\.(jpe?g)$/i.test(f));
    if (names.length === 0) {
        return [null, new Error(`No JPEG carriers found in ${imagesDir}`)];
    }
    return [names.map((name) => carrierFromFile(path.join(imagesDir, name))), null];
}

function describeVault(vault) {
    const savedDate = vault.metadata.modified
        ? new Date(vault.metadata.modified).toISOString().replace('T', ' ').slice(0, 16) + ' UTC'
        : 'unknown';
    return `Rev ${vault.metadata.revision} · ${savedDate} · ${vault.entries.length} entries`;
}

/** @returns {Promise<[import('../src/structures/vault/immutable-vault.js').PasswordVault|null, Error|null]>} */
async function loadVaultFromCarriers(imagesDir, password) {
    const [carriers, carriersErr] = await readCarrierFiles(imagesDir);
    if (carriersErr) return [null, carriersErr];
    const [vaultBytes, importErr] = await wf.importVault({ mode: 'auto', carriers, password });
    if (importErr || !vaultBytes) return [null, importErr || new Error('CLI: import failed')];
    return PasswordVault.importEncrypted(new TextDecoder().decode(vaultBytes), password);
}

/**
 * Embeds a vault from an encrypted export envelope into carrier images.
 */
export async function cliSave({ fromExport, imagesDir, outDir, password, threshold }) {
    try {
        const envelope = fs.readFileSync(fromExport, 'utf8');
        const [vault, importErr] = await PasswordVault.importEncrypted(envelope, password);
        if (importErr) return { error: importErr };

        const [json, exportErr] = await vault.exportEncrypted(password);
        if (exportErr) return { error: exportErr };

        const [carriers, carriersErr] = await readCarrierFiles(imagesDir);
        if (carriersErr) return { error: carriersErr };

        const [results, saveErr] = await wf.exportVault({
            mode: 'stc',
            carriers,
            password,
            threshold,
            vaultBytes: new TextEncoder().encode(json)
        });
        if (saveErr || !results) return { error: saveErr || new Error('CLI: export failed') };

        fs.mkdirSync(outDir, { recursive: true });
        for (const result of results) {
            fs.writeFileSync(path.join(outDir, result.name), result.data);
        }

        const summary = `${describeVault(vault)} — written to ${results.length} carrier(s) in ${outDir}`;
        return { error: null, revision: vault.metadata.revision, entries: vault.entries.length, summary };
    } catch (e) {
        return { error: e instanceof Error ? e : new Error(String(e)) };
    }
}

/**
 * Decrypts carriers back into a portable encrypted export envelope.
 */
export async function cliLoad({ imagesDir, password, outExport }) {
    try {
        const [vault, loadErr] = await loadVaultFromCarriers(imagesDir, password);
        if (loadErr || !vault) return { error: loadErr || new Error('CLI: load failed') };

        const [json, exportErr] = await vault.exportEncrypted(password);
        if (exportErr) return { error: exportErr };

        let outputPath = outExport;
        if (!outputPath) {
            outputPath = path.join(process.cwd(), `ollie-vault-rev${vault.metadata.revision}.json`);
        }
        fs.writeFileSync(outputPath, json);

        const summary = `${describeVault(vault)} — envelope written to ${outputPath}`;
        return { error: null, revision: vault.metadata.revision, entries: vault.entries.length, summary };
    } catch (e) {
        return { error: e instanceof Error ? e : new Error(String(e)) };
    }
}

/**
 * Generates current TOTP codes for all entries that have a totp field.
 */
export async function cliTotp({ imagesDir, password, now = undefined }) {
    try {
        const [vault, loadErr] = await loadVaultFromCarriers(imagesDir, password);
        if (loadErr || !vault) return { error: loadErr || new Error('CLI: load failed') };

        const [sessionKey] = await vault._getSessionKey();
        if (!sessionKey) return { error: new Error('Cannot derive session key') };

        const codes = [];
        for (const entry of vault.entries) {
            const [plain, decErr] = await entry.decrypt(sessionKey);
            if (decErr || !plain.totp) continue;

            const [code, genErr] = await wf.totp.codeFromOtpauthUri(plain.totp, { now });
            if (genErr || !code) continue;

            const [params] = wf.totp.parseOtpauthUri(plain.totp);
            codes.push({ label: params.label || plain.title || entry.id, code });
        }

        if (codes.length === 0) return { error: new Error('No TOTP-enabled entries found.') };
        return { error: null, codes };
    } catch (e) {
        return { error: e instanceof Error ? e : new Error(String(e)) };
    }
}

/**
 * Converts a password-manager CSV export into an encrypted export envelope
 * compatible with `save --fromExport`. Vendor format auto-detected unless
 * --format names a profile explicitly.
 */
export async function cliImportCsv({ csv, password, outExport, format }) {
    try {
        const text = fs.readFileSync(csv, 'utf8');
        const [imported, importErr] = await wf.importCsv(text, password);
        if (importErr || !imported) return { error: importErr || new Error('CLI: CSV import failed') };
        const { vault, format: detectedFormat, skipped } = imported;
        if (format && format !== 'auto' && detectedFormat !== format) {
            return { error: new Error(`Detected format "${detectedFormat}" does not match requested --format ${format}`) };
        }
        const [json, exportErr] = await vault.exportEncrypted(password);
        if (exportErr) return { error: exportErr };
        let outputPath = outExport;
        if (!outputPath) {
            outputPath = path.join(process.cwd(), 'ollie-imported.json');
        }
        fs.writeFileSync(outputPath, json);
        const summary =
            `${vault.entries.length} entr${vault.entries.length === 1 ? 'y' : 'ies'} imported from ${path.basename(csv)} ` +
            `(format: ${detectedFormat}${skipped.length ? `, skipped ${skipped.length} row(s)` : ''}) — ` +
            `envelope written to ${outputPath}`;
        return { error: null, revision: vault.metadata.revision, entries: vault.entries.length, summary };
    } catch (e) {
        return { error: e instanceof Error ? e : new Error(String(e)) };
    }
}

/**
 * Non-destructive integrity and identity check against carriers.
 */
export async function cliVerify({ imagesDir, password }) {
    try {
        const [vault, loadErr] = await loadVaultFromCarriers(imagesDir, password);
        if (loadErr || !vault) return { error: loadErr || new Error('CLI: verify failed') };

        const summary = `OK — ${describeVault(vault)}`;
        return { error: null, revision: vault.metadata.revision, entries: vault.entries.length, summary };
    } catch (e) {
        return { error: e instanceof Error ? e : new Error(String(e)) };
    }
}

/**
 * Parses CLI flag pairs into an options object. Flags without a following
 * value become `true`; a token starting with `--` is always treated as the
 * next flag, never as a value. A bare `--` ends option parsing.
 *
 * @param {string[]} argv
 * @returns {Object} Parsed flag map
 */
export function parseArgs(argv) {
    const args = {};
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg.startsWith('--')) {
            const key = arg.slice(2);
            if (key === '') break;   // bare "--" ends option parsing
            const next = argv[i + 1];
            if (next !== undefined && !next.startsWith('--')) {
                args[key] = next;
                i++;
            } else {
                args[key] = true;
            }
        }
    }
    return args;
}

if (process.argv[1] && (
    import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}` ||
    path.basename(process.argv[1]) === 'cli.mjs'
)) {
    const [, , command, ...rest] = process.argv;
    const args = parseArgs(rest);

    let report;
    switch (command) {
        case 'save':
            report = await cliSave({
                fromExport: args.fromExport,
                imagesDir: args.imagesDir,
                outDir: args.outDir,
                password: args.password,
                threshold: args.threshold !== undefined ? Number(args.threshold) : undefined
            });
            break;
        case 'load':
            report = await cliLoad({
                imagesDir: args.imagesDir,
                password: args.password,
                outExport: args.outExport
            });
            break;
        case 'verify':
            report = await cliVerify({
                imagesDir: args.imagesDir,
                password: args.password
            });
            break;
        case 'totp':
            report = await cliTotp({
                imagesDir: args.imagesDir,
                password: args.password
            });
            if (!report.error) {
                for (const c of report.codes) {
                    console.log(`${c.label}: ${c.code}`);
                }
            }
            break;
        case 'import-csv':
            report = await cliImportCsv({
                csv: args.csv,
                password: args.password,
                outExport: args.outExport,
                format: args.format
            });
            break;
        default:
            console.error('Usage: node scripts/cli.mjs <save|load|verify|totp|import-csv> --help for flags');
            process.exit(1);
    }

    if (report.error) {
        console.error('Error:', report.error.message);
        process.exit(1);
    }
    console.log(report.summary);
}
