import { describe, it, expect } from '../utils/test-runner.js';
import { JpegEncoder } from '../../src/codec/encoder.js';
import { Workflow } from '../../src/workflow/workflow-api.js';

function syntheticRgba(width, height) {
    // Textured (checkerboard + gradient) so STC capacity is non-zero.
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const idx = (y * width + x) * 4;
        if ((x + y) % 4 === 0) {
            const g = Math.floor((y / height) * 60 + 180);
            data[idx] = g; data[idx + 1] = g + 10; data[idx + 2] = g + 20;
        } else {
            const tx = ((Math.floor(x / 8) + Math.floor(y / 8)) % 2 === 0) ? 60 : 200;
            data[idx] = tx; data[idx + 1] = (tx * 2) % 256; data[idx + 2] = 255 - tx;
        }
        data[idx + 3] = 255;
    }
    return { data, width, height };
}

async function makeCarrier(name, width = 512, height = 512) {
    const jpeg = await new JpegEncoder(92).encode(syntheticRgba(width, height));
    return { name, data: new Uint8Array(jpeg) };
}

function deterministicPayload(length, seed = 0xBEEF) {
    const out = new Uint8Array(length);
    let state = seed >>> 0;
    for (let i = 0; i < length; i++) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        out[i] = (state >>> 24) & 0xFF;
    }
    return out;
}

describe('Workflow — unified export/import over format-pluggable transport', () => {
    it('exports and imports in STC mode', async () => {
        const wf = new Workflow();
        const carriers = [await makeCarrier('c1.jpg'), await makeCarrier('c2.jpg')];
        const payload = deterministicPayload(200);
        const [outputs, err] = await wf.exportVault({ mode: 'stc', carriers, password: 'wf-password-1', vaultBytes: payload });
        expect(err).toBe(null);
        const [back, backErr] = await wf.importVault({ mode: 'stc', carriers: outputs, password: 'wf-password-1' });
        expect(backErr).toBe(null);
        expect(Array.from(back)).toEqual(Array.from(payload));
    }, { timeout: 120000 });

    it('exports and imports in AEGIS mode with profile/maxDim', async () => {
        const wf = new Workflow();
        const payload = deterministicPayload(100);
        const [outputs, err] = await wf.exportVault({ mode: 'aegis', profile: 'fortress', maxDim: 512, carriers: [await makeCarrier('a1.jpg')], password: 'wf-aegis-1', vaultBytes: payload });
        expect(err).toBe(null);
        const [back, backErr] = await wf.importVault({ mode: 'aegis', carriers: outputs, password: 'wf-aegis-1' });
        expect(backErr).toBe(null);
        expect(Array.from(back)).toEqual(Array.from(payload));
    }, { timeout: 120000 });

    it('importVault mode auto recovers both modes', async () => {
        const wf = new Workflow();
        const payload = deterministicPayload(100);
        const [aegisOut] = await wf.exportVault({ mode: 'aegis', profile: 'vault', carriers: [await makeCarrier('a1.jpg')], password: 'wf-auto-1', vaultBytes: payload });
        const [backA, errA] = await wf.importVault({ mode: 'auto', carriers: aegisOut, password: 'wf-auto-1' });
        expect(errA).toBe(null);
        expect(Array.from(backA)).toEqual(Array.from(payload));
        const [stcOut] = await wf.exportVault({ mode: 'stc', carriers: [await makeCarrier('s1.jpg'), await makeCarrier('s2.jpg')], password: 'wf-auto-2', vaultBytes: payload });
        const [backS, errS] = await wf.importVault({ mode: 'auto', carriers: stcOut, password: 'wf-auto-2' });
        expect(errS).toBe(null);
        expect(Array.from(backS)).toEqual(Array.from(payload));
    }, { timeout: 120000 });

    it('rejects aegis profile outside fortress|vault', async () => {
        const wf = new Workflow();
        const [, err] = await wf.exportVault({ mode: 'aegis', profile: 'mystery', carriers: [], password: 'pw', vaultBytes: new Uint8Array(1) });
        expect(err.message).toContain('profile');
    });

    it('verifyBackup and runRecoveryDrill share a non-destructive decode-and-compare path', async () => {
        const wf = new Workflow();
        const payload = deterministicPayload(100);
        const [outputs] = await wf.exportVault({ mode: 'aegis', profile: 'vault', carriers: [await makeCarrier('v1.jpg')], password: 'wf-verify-1', vaultBytes: payload });
        const [ok, err] = await wf.verifyBackup({ carriers: outputs, password: 'wf-verify-1', expectedVaultBytes: payload });
        expect(err).toBe(null);
        expect(ok).toBe(true);
        const [okBad] = await wf.verifyBackup({ carriers: outputs, password: 'wf-verify-1', expectedVaultBytes: deterministicPayload(100, 42) });
        expect(okBad).toBe(false);
        const drills = [];
        wf.hygiene.on('drillCompleted', (p) => drills.push(p));
        const [drillOk, drillErr] = await wf.runRecoveryDrill({ carriers: outputs, password: 'wf-verify-1', expectedVaultBytes: payload });
        expect(drillErr).toBe(null);
        expect(drillOk).toBe(true);
        expect(drills.length).toBe(1);
        expect(drills[0].mode).toBe('aegis');
    }, { timeout: 120000 });

    it('decryptEntry decrypts behind the Layer 2 boundary', async () => {
        const wf = new Workflow();
        const { PasswordVault } = wf.vaultFormat;
        let vault = new PasswordVault([], null, true, 'decrypt-entry-pw');
        [vault] = await vault.addEntry({ title: 'Example', password: 'hunter2' });
        const [decrypted, err] = await wf.decryptEntry(vault, vault.entries[0]);
        expect(err).toBe(null);
        expect(decrypted.password).toBe('hunter2');
        const [, errLocked] = await wf.decryptEntry(new PasswordVault(), vault.entries[0]);
        expect(errLocked.message).toContain('not unlocked');
    }, { timeout: 60000 });

    it('generateTempTotp produces a 20-byte base32 secret + otpauth URI', async () => {
        const wf = new Workflow();
        const [result, err] = await wf.generateTempTotp();
        expect(err).toBe(null);
        expect(result.secret).toMatch(/^[A-Z2-7]{32}$/);
        expect(result.uri).toContain('otpauth://totp/Ollie%20Vault?secret=');
        const [code, codeErr] = await wf.totpCode(result.uri);
        expect(codeErr).toBe(null);
        expect(code).toMatch(/^\d{6}$/);
    });

    it('exposes Layer 1 wrappers: totp, importCsv, decodeQr, scanCapacity, logger', async () => {
        const wf = new Workflow();
        expect(typeof wf.totp.codeFromOtpauthUri).toBe('function');
        expect(typeof wf.importCsv).toBe('function');
        expect(typeof wf.decodeQr).toBe('function');
        expect(typeof wf.scanCapacity).toBe('function');
        expect(typeof wf.logger.debug).toBe('function');
        const [, csvErr] = await wf.importCsv('not,csv\nx,y\n', 'pw');
        expect(csvErr).toBeInstanceOf(Error);
    });
});
