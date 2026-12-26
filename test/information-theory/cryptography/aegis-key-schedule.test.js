import { describe, it, expect } from '../../utils/test-runner.js';
import { deriveAegisBootstrapKey, deriveAegisPayloadKeys } from '../../../src/information-theory/cryptography/aegis-key-schedule.js';

function bytesEqual(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
}

function bytes(seed, len) {
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) out[i] = (seed + i * 7) & 0xff;
    return out;
}

describe('AEGIS key schedule (spec §3, HKDF-SHA256 via existing kdf-chain)', () => {
    it('bootstrap key: deterministic 32 bytes from masterKey alone', async () => {
        const masterKey = bytes(3, 32);
        const [k1, e1] = await deriveAegisBootstrapKey(masterKey);
        const [k2, e2] = await deriveAegisBootstrapKey(masterKey);
        expect(e1).toBe(null);
        expect(e2).toBe(null);
        expect(k1).toBeInstanceOf(Uint8Array);
        expect(k1.length).toBe(32);
        expect(Array.from(k1)).toEqual(Array.from(k2));
    });

    it('bootstrap key: sensitive to masterKey', async () => {
        const [k1] = await deriveAegisBootstrapKey(bytes(1, 32));
        const [k2] = await deriveAegisBootstrapKey(bytes(2, 32));
        expect(bytesEqual(k1, k2)).toBe(false);
    });

    it('payload keys: four 32-byte subkeys, deterministic, salt-sensitive', async () => {
        const masterKey = bytes(9, 32);
        const saltA = bytes(11, 16);
        const saltB = bytes(12, 16);
        const [keysA, eA] = await deriveAegisPayloadKeys(masterKey, saltA);
        const [keysA2] = await deriveAegisPayloadKeys(masterKey, saltA);
        const [keysB] = await deriveAegisPayloadKeys(masterKey, saltB);
        expect(eA).toBe(null);
        for (const name of ['KFeistel', 'KProj', 'KDither', 'KAead']) {
            expect(keysA[name]).toBeInstanceOf(Uint8Array);
            expect(keysA[name].length).toBe(32);
            expect(Array.from(keysA[name])).toEqual(Array.from(keysA2[name]));
            expect(bytesEqual(keysA[name], keysB[name])).toBe(false);
        }
    });

    it('payload keys: distinct subkeys within one expansion', async () => {
        const [keys] = await deriveAegisPayloadKeys(bytes(5, 32), bytes(6, 16));
        const parts = [keys.KFeistel, keys.KProj, keys.KDither, keys.KAead];
        for (let i = 0; i < parts.length; i++) {
            for (let j = i + 1; j < parts.length; j++) {
                expect(bytesEqual(parts[i], parts[j])).toBe(false);
            }
        }
    });

    it('fail closed on malformed inputs', async () => {
        expect((await deriveAegisBootstrapKey(bytes(1, 31)))[1]).toBeInstanceOf(Error);
        expect((await deriveAegisBootstrapKey(null))[1]).toBeInstanceOf(Error);
        expect((await deriveAegisPayloadKeys(bytes(1, 32), bytes(1, 15)))[1]).toBeInstanceOf(Error);
        expect((await deriveAegisPayloadKeys('not-bytes', bytes(1, 16)))[1]).toBeInstanceOf(Error);
    });
});
