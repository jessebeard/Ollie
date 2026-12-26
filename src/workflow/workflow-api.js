'use strict';
/**
 * Layer 2 — headless workflow API.
 *
 * The single entry point the UI (Layer 3) talks to. It orchestrates
 * Layer 1 format codecs through format-pluggable transports and
 * owns session + hygiene state. It never touches the DOM.
 *
 * - `exportVault({ mode: 'stc' | 'aegis', profile?, maxDim?, ... })`
 *   — `profile` / `maxDim` apply only when `mode === 'aegis'`.
 * - `importVault({ mode: 'auto' | 'stc' | 'aegis', ... })` — `auto`
 *   probes STC first, then Aegis, so recovery never requires
 *   remembering which mode produced the photos.
 * - `verifyBackup` / `runRecoveryDrill` share one non-destructive
 *   decode-and-compare path; the drill additionally records a
 *   hygiene event when the backup passes.
 *
 * @module src/workflow/workflow-api
 */
import { StcBatchTransport } from './transport/stc-batch-transport.js';
import { AegisTransport } from './transport/aegis-transport.js';
import { VaultSession } from './vault-session.js';
import { HygieneStore } from './hygiene-store.js';
import { PasswordVault } from '../structures/vault/immutable-vault.js';
import { importFromCsv } from '../structures/vault/csv-import.js';
import { decodeQR } from '../codec/qr-decoder.js';
import { FileScanner } from '../codec/file-scanner.js';
import { CapacityScanner } from '../codec/capacity-scanner.js';
import { codeFromOtpauthUri, normalizeTotpInput, buildOtpauthUri, parseOtpauthUri } from '../information-theory/cryptography/totp.js';
import { logger } from '../utils/logger.js';
import { getCrypto } from '../information-theory/cryptography/crypto-provider.js';
import { encodeBase32 } from '../utils/base32.js';
import { escapeHtml } from '../utils/escape-html.js';
import { isSafeHttpUrl } from '../utils/url-safety.js';
import { calculatePasswordStrength, generateStrongPassword } from '../utils/password-strength.js';
import { encodeQR } from '../codec/qr-encoder.js';

function bytesEqual(a, b) {
    if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
}

export class Workflow {
    constructor() {
        this._transports = { stc: new StcBatchTransport(), aegis: new AegisTransport() };
        this.hygiene = new HygieneStore();
        this.session = new VaultSession(this.hygiene);
    }

    /** Layer 1 logger, re-exported so Layer 3 never imports core directly. */
    get logger() {
        return logger;
    }

    /** TOTP helpers re-exported from Layer 1. */
    get totp() {
        return { codeFromOtpauthUri, normalizeTotpInput, buildOtpauthUri, parseOtpauthUri };
    }

    /** Presentation helpers re-exported from Layer 1. */
    get html() {
        return { escapeHtml };
    }

    /** URL safety helpers re-exported from Layer 1. */
    get safety() {
        return { isSafeHttpUrl };
    }

    /** Password-strength helpers re-exported from Layer 1. */
    get passwordStrength() {
        return { calculatePasswordStrength, generateStrongPassword };
    }

    /** QR codec re-exported from Layer 1 (encode/decode raw tuples). */
    get qr() {
        return { encode: encodeQR, decode: decodeQR };
    }

    /** File scanner re-exported from Layer 1. */
    get fileScanner() {
        return { scanDirectory: FileScanner.scanDirectory, matchesPattern: FileScanner.matchesPattern, getJpegHandles: FileScanner.getJpegHandles };
    }

    /**
     * Layer 1 vault format class, re-exported so Layer 3 callers
     * (including the CLI) never import core modules directly.
     */
    get vaultFormat() {
        return { PasswordVault };
    }

    /**
     * Exports vault bytes across carriers in the given mode.
     *
     * @param {{mode: 'stc'|'aegis', profile?: 'fortress'|'vault'|0|1, maxDim?: number, carriers: Array, password: string, pepper?: string, threshold?: number, vaultBytes: Uint8Array, filename?: string}} request
     * @returns {Promise<[Array|null, Error|null]>}
     */
    async exportVault(request) {
        if (!request || typeof request !== 'object') return [null, new Error('workflow: exportVault requires a request object')];
        if (request.mode !== 'stc' && request.mode !== 'aegis') {
            return [null, new Error(`workflow: mode must be 'stc' or 'aegis' (got ${JSON.stringify(request.mode)})`)];
        }
        if (request.mode === 'aegis') {
            const p = request.profile;
            if (p !== undefined && p !== 'fortress' && p !== 'vault' && p !== 0 && p !== 1) {
                return [null, new Error(`workflow: profile must be 'fortress' or 'vault' (got ${JSON.stringify(p)})`)];
            }
        }
        const transport = this._transports[request.mode];
        const [outputs, err] = await transport.embed({
            vaultBytes: request.vaultBytes,
            carriers: request.carriers,
            password: request.password,
            pepper: request.pepper,
            profile: request.profile,
            maxDim: request.maxDim,
            threshold: request.threshold,
            filename: request.filename
        });
        if (err || !outputs) return [null, err || new Error('workflow: export failed')];
        this.hygiene.recordExport({
            mode: request.mode,
            shareCount: outputs.length,
            threshold: request.threshold ?? outputs.length,
            at: Date.now()
        });
        return [outputs, null];
    }

    /**
     * Imports vault bytes from carriers. `mode: 'auto'` tries STC
     * first, then Aegis; the first authenticated success wins.
     *
     * @param {{mode?: 'auto'|'stc'|'aegis', carriers: Array, password: string, pepper?: string, threshold?: number}} request
     * @returns {Promise<[Uint8Array|null, Error|null]>}
     */
    /**
     * Imports and reports which mode succeeded ('auto' probes STC,
     * then Aegis). Returns [bytes|null, mode|null, err].
     *
     * @param {{mode?: 'auto'|'stc'|'aegis', carriers: Array, password: string, pepper?: string, threshold?: number}} request
     * @returns {Promise<[Uint8Array|null, string|null, Error|null]>}
     */
    async _importResolved(request) {
        const mode = request.mode ?? 'auto';
        if (mode !== 'auto' && mode !== 'stc' && mode !== 'aegis') {
            return [null, null, new Error(`workflow: mode must be 'auto', 'stc' or 'aegis' (got ${JSON.stringify(mode)})`)];
        }
        if (mode === 'auto') {
            const [stcBytes, stcErr] = await this._transports.stc.extract({ carriers: request.carriers, password: request.password });
            if (!stcErr && stcBytes) return [stcBytes, 'stc', null];
            const [aegisBytes, aegisErr] = await this._transports.aegis.extract({ carriers: request.carriers, password: request.password, pepper: request.pepper, threshold: request.threshold });
            if (!aegisErr && aegisBytes) return [aegisBytes, 'aegis', null];
            return [null, null, new Error('workflow: import failed in both STC and Aegis modes (wrong password or not a vault carrier set)')];
        }
        const [bytes, err] = await this._transports[mode].extract({ carriers: request.carriers, password: request.password, pepper: request.pepper, threshold: request.threshold });
        return [bytes, err ? null : mode, err];
    }

    /**
     * Imports vault bytes from carriers. `mode: 'auto'` tries STC
     * first, then Aegis; the first authenticated success wins.
     *
     * @param {{mode?: 'auto'|'stc'|'aegis', carriers: Array, password: string, pepper?: string, threshold?: number}} request
     * @returns {Promise<[Uint8Array|null, Error|null]>}
     */
    async importVault(request) {
        if (!request || typeof request !== 'object') return [null, new Error('workflow: importVault requires a request object')];
        const [bytes, , err] = await this._importResolved(request);
        return [bytes, err];
    }

    /**
     * Shared non-destructive decode-and-compare path for backup
     * verification and recovery drills. Mutates no session state.
     *
     * @param {{carriers: Array, password: string, pepper?: string, mode?: 'auto'|'stc'|'aegis', threshold?: number, expectedVaultBytes: Uint8Array}} request
     * @returns {Promise<[boolean|null, string|null, Error|null]>} [matches, resolvedMode, error]
     */
    async _decodeAndCompare(request) {
        if (!request || !(request.expectedVaultBytes instanceof Uint8Array)) {
            return [null, null, new Error('workflow: verify requires expectedVaultBytes (Uint8Array)')];
        }
        const [actual, resolvedMode, err] = await this._importResolved({
            mode: request.mode ?? 'auto',
            carriers: request.carriers,
            password: request.password,
            pepper: request.pepper,
            threshold: request.threshold
        });
        if (err || !actual) return [null, null, err || new Error('workflow: backup decode failed')];
        return [bytesEqual(actual, request.expectedVaultBytes), resolvedMode, null];
    }

    /**
     * Verifies a backup reproduces `expectedVaultBytes` exactly.
     *
     * @param {{carriers: Array, password: string, pepper?: string, mode?: 'auto'|'stc'|'aegis', threshold?: number, expectedVaultBytes: Uint8Array}} request
     * @returns {Promise<[boolean|null, Error|null]>}
     */
    async verifyBackup(request) {
        const [matches, resolvedMode, err] = await this._decodeAndCompare(request);
        if (err || matches === null) return [null, err || new Error('workflow: backup verification failed')];
        this.hygiene.recordVerification({ mode: resolvedMode, at: Date.now(), ok: matches });
        return [matches, null];
    }

    /**
     * Runs a recovery drill: decode-and-compare, and on pass records
     * a `drillCompleted` hygiene event.
     *
     * @param {{carriers: Array, password: string, pepper?: string, mode?: 'auto'|'stc'|'aegis', threshold?: number, expectedVaultBytes: Uint8Array}} request
     * @returns {Promise<[boolean|null, Error|null]>}
     */
    async runRecoveryDrill(request) {
        const [matches, resolvedMode, err] = await this._decodeAndCompare(request);
        if (err || matches === null) return [null, err || new Error('workflow: recovery drill failed')];
        this.hygiene.recordDrill({ mode: resolvedMode, at: Date.now(), passed: matches });
        return [matches, null];
    }

    /**
     * Plans capacity for a carrier set in the given mode.
     *
     * @param {{mode?: 'stc'|'aegis', carriers: Array, vaultBytesLength?: number, profile?: 'fortress'|'vault'|0|1, maxDim?: number}} request
     * @returns {Promise<[Object|null, Error|null]>}
     */
    async planCapacity(request) {
        if (!request || typeof request !== 'object') return [null, new Error('workflow: planCapacity requires a request object')];
        const mode = request.mode ?? 'stc';
        if (mode !== 'stc' && mode !== 'aegis') return [null, new Error(`workflow: mode must be 'stc' or 'aegis' (got ${JSON.stringify(mode)})`)];
        return this._transports[mode].planCapacity({
            carriers: request.carriers,
            vaultBytesLength: request.vaultBytesLength,
            profile: request.profile,
            maxDim: request.maxDim
        });
    }

    /**
     * Decrypts one entry behind the Layer 2 boundary: the session
     * key is derived and used here, never exposed to Layer 3.
     *
     * @param {Object} vault - Layer 1 vault instance
     * @param {Object} entry - Secure record
     * @returns {Promise<[Object|null, Error|null]>} Decrypted entry
     */
    async decryptEntry(vault, entry) {
        if (!vault || !vault.isUnlocked) return [null, new Error('workflow: vault is not unlocked')];
        if (!entry || typeof entry.decrypt !== 'function') return [null, new Error('workflow: entry is not decryptable')];
        const [sessionKey, , keyErr] = await vault._getSessionKey();
        if (keyErr || !sessionKey) return [null, keyErr || new Error('workflow: session key unavailable')];
        const [decrypted, decErr] = await entry.decrypt(sessionKey);
        if (decErr || !decrypted) return [null, decErr || new Error('workflow: entry decrypt failed')];
        return [decrypted, null];
    }

    /**
     * Generates a temporary TOTP secret + otpauth URI behind the
     * Layer 2 boundary (CSPRNG and base32 encoding stay internal).
     *
     * @returns {Promise<[{secret: string, uri: string}|null, Error|null]>}
     */
    async generateTempTotp() {
        const [cryptoObj, cryptoErr] = getCrypto();
        if (cryptoErr || !cryptoObj) return [null, cryptoErr || new Error('workflow: crypto provider unavailable')];
        const secretBytes = new Uint8Array(20);
        cryptoObj.getRandomValues(secretBytes);
        const secret = encodeBase32(secretBytes);
        const [uri, uriErr] = buildOtpauthUri({ label: 'Ollie Vault', secret });
        if (uriErr) return [null, uriErr];
        return [{ secret, uri }, null];
    }

    /**
     * Computes a TOTP code for an otpauth URI (display-level intent;
     * no key material involved).
     *
     * @param {string} uri
     * @param {{now?: number}} [options]
     * @returns {Promise<[string|null, Error|null]>}
     */
    totpCode(uri, options = {}) {
        return codeFromOtpauthUri(uri, options);
    }

    /**
     * Decodes a QR code from ImageData (Layer 1 wrapper).
     *
     * @param {Object} imageData - { data, width, height }
     * @returns {[Object|null, Error|null]}
     */
    decodeQr(imageData) {
        // decodeQR is tuple-returning and fail-closed by construction;
        // no try/catch needed for predictable failures (Rule 6).
        return decodeQR(imageData);
    }

    /**
     * Parses CSV text (Layer 1 wrapper); returns the parsed result
     * tuple `{ format, entries, skipped }` without building a vault.
     *
     * @param {string} text
     * @returns {Promise<[Object|null, Error|null]>}
     */
    parseCsv(text) {
        return importFromCsv(text);
    }

    /**
     * Scans a directory via the File System Access API (Layer 1 wrapper).
     *
     * @param {string} [pattern='*.*']
     * @returns {Promise<Array>}
     */
    scanDirectory(pattern = '*.*') {
        return FileScanner.scanDirectory(pattern);
    }

    /**
     * Scans carriers for STC capacity (Layer 1 wrapper).
     *
     * @param {Array} files - File-like objects
     * @param {Object} [options]
     * @returns {Promise<[Object|null, Error|null]>}
     */
    scanCapacity(files, options = {}) {
        return CapacityScanner.scan(files, { ...options, multithreaded: options.multithreaded ?? false });
    }

    /**
     * Imports CSV entries into a fresh unlocked PasswordVault
     * (headless; no file I/O — the caller supplies the CSV text).
     *
     * @param {string} csvText
     * @param {string} password
     * @returns {Promise<[{vault: Object, format: string, skipped: Array}|null, Error|null]>}
     */
    async importCsv(csvText, password) {
        if (typeof csvText !== 'string' || csvText.length === 0) {
            return [null, new Error('workflow: importCsv requires CSV text')];
        }
        const [result, importErr] = await importFromCsv(csvText);
        if (importErr || !result) return [null, importErr || new Error('workflow: CSV import failed')];
        let vault = new PasswordVault([], null, true, password);
        for (const entry of result.entries) {
            const [next, addErr] = await vault.addEntry(entry);
            if (addErr) return [null, addErr];
            vault = next;
        }
        if (vault.entries.length === 0) return [null, new Error('workflow: no entries imported from CSV')];
        return [{ vault, format: result.format, skipped: result.skipped }, null];
    }
}
