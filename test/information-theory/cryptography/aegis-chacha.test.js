import { describe, it, expect } from '../../utils/test-runner.js';
import {
    ensureSodiumReady,
    chacha20Poly1305Encrypt,
    chacha20Poly1305Decrypt,
    chacha20Keystream,
    chacha20Block,
    packDrbgNonce,
    drbgSigns,
    drbgDither
} from '../../../src/information-theory/cryptography/aegis-chacha.js';

function arraysDiffer(a, b) {
    if (a.length !== b.length) return true;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return true;
    return false;
}

const RFC_KEY = new Uint8Array(32);
for (let i = 0; i < 32; i++) RFC_KEY[i] = i;
const RFC_NONCE = new Uint8Array([0, 0, 0, 9, 0, 0, 0, 0x4a, 0, 0, 0, 0]);
const LADIES = 'Ladies and Gentlemen of the class of \'99: If I could offer you only one tip for the future, sunscreen would be it.';

describe('AEGIS ChaCha20 core (RFC 8439, pure-JS block function)', () => {
    it('chacha20Keystream matches RFC 8439 Appendix A.1 (initial counter 1)', () => {
        const ks = chacha20Keystream(RFC_KEY, RFC_NONCE, 64, 1);
        const plain = new TextEncoder().encode(LADIES);
        const ct = plain.slice(0, 16).map((b, i) => b ^ ks[i]);
        // Cross-validated against vendored libsodium AEAD (same key/nonce,
        // encrypts from counter 1): ct[i] = pt[i] XOR keystream[i].
        expect(Array.from(ct, (b) => b.toString(16).padStart(2, '0')).join(''))
            .toBe('5c90838db44879743e6bfd58c64e05a8');
    });

    it('keystream with initial counter c is the tail of the counter-0 stream', () => {
        const fromZero = chacha20Keystream(RFC_KEY, RFC_NONCE, 192, 0);
        const fromOne = chacha20Keystream(RFC_KEY, RFC_NONCE, 128, 1);
        const fromTwo = chacha20Keystream(RFC_KEY, RFC_NONCE, 64, 2);
        expect(Array.from(fromOne)).toEqual(Array.from(fromZero.slice(64)));
        expect(Array.from(fromTwo)).toEqual(Array.from(fromZero.slice(128)));
    });

    it('chacha20Block returns a 64-byte block and rejects malformed inputs', () => {
        expect(chacha20Block(RFC_KEY, 1, RFC_NONCE).length).toBe(64);
        expect(() => chacha20Block(new Uint8Array(31), 1, RFC_NONCE)).toThrow();
        expect(() => chacha20Block(RFC_KEY, 1, new Uint8Array(11))).toThrow();
        expect(() => chacha20Block(RFC_KEY, -1, RFC_NONCE)).toThrow();
    });

    it('keystream is deterministic and key/nonce-sensitive', () => {
        const a = chacha20Keystream(RFC_KEY, RFC_NONCE, 32, 0);
        const b = chacha20Keystream(RFC_KEY, RFC_NONCE, 32, 0);
        const otherKey = new Uint8Array(RFC_KEY); otherKey[0] ^= 1;
        const otherNonce = new Uint8Array(RFC_NONCE); otherNonce[11] ^= 1;
        expect(Array.from(a)).toEqual(Array.from(b));
        expect(arraysDiffer(a, chacha20Keystream(otherKey, RFC_NONCE, 32, 0))).toBe(true);
        expect(arraysDiffer(a, chacha20Keystream(RFC_KEY, otherNonce, 32, 0))).toBe(true);
    });
});

describe('AEGIS ChaCha20-Poly1305 AEAD via vendored libsodium', () => {
    it('ensureSodiumReady resolves and is a singleton', async () => {
        const p1 = ensureSodiumReady();
        const p2 = ensureSodiumReady();
        expect(p1).toBe(p2);
        await p1;
    });

    it('encrypt/decrypt roundtrip with AAD', async () => {
        const key = new Uint8Array(32).fill(0x42);
        const nonce = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
        const aad = new Uint8Array([0x50, 0x51, 0x52]);
        const plain = new TextEncoder().encode('aegis payload');
        const [ct, err] = await chacha20Poly1305Encrypt(key, nonce, aad, plain);
        expect(err).toBe(null);
        expect(ct.length).toBe(plain.length + 16);
        const [dec, decErr] = await chacha20Poly1305Decrypt(key, nonce, aad, ct);
        expect(decErr).toBe(null);
        expect(Array.from(dec)).toEqual(Array.from(plain));
    });

    it('empty plaintext encrypts to a bare 16-byte tag and roundtrips', async () => {
        const key = new Uint8Array(32).fill(7);
        const nonce = new Uint8Array(12);
        const [ct] = await chacha20Poly1305Encrypt(key, nonce, new Uint8Array(0), new Uint8Array(0));
        expect(ct.length).toBe(16);
        const [dec, err] = await chacha20Poly1305Decrypt(key, nonce, new Uint8Array(0), ct);
        expect(err).toBe(null);
        expect(dec.length).toBe(0);
    });

    it('wrong AAD, tampered ciphertext, or wrong key fail closed', async () => {
        const key = new Uint8Array(32).fill(0x42);
        const nonce = new Uint8Array(12).fill(1);
        const aad = new Uint8Array([1, 2, 3]);
        const [ct] = await chacha20Poly1305Encrypt(key, nonce, aad, new Uint8Array([9, 9, 9]));
        expect((await chacha20Poly1305Decrypt(key, nonce, new Uint8Array([1, 2, 4]), ct))[1]).toBeInstanceOf(Error);
        const tampered = ct.slice(); tampered[0] ^= 1;
        expect((await chacha20Poly1305Decrypt(key, nonce, aad, tampered))[1]).toBeInstanceOf(Error);
        const otherKey = new Uint8Array(32).fill(0x43);
        expect((await chacha20Poly1305Decrypt(otherKey, nonce, aad, ct))[1]).toBeInstanceOf(Error);
    });

    it('rejects malformed inputs (fail closed)', async () => {
        const key = new Uint8Array(32);
        const nonce = new Uint8Array(12);
        expect((await chacha20Poly1305Encrypt(new Uint8Array(31), nonce, new Uint8Array(0), new Uint8Array(1)))[1]).toBeInstanceOf(Error);
        expect((await chacha20Poly1305Encrypt(key, new Uint8Array(11), new Uint8Array(0), new Uint8Array(1)))[1]).toBeInstanceOf(Error);
        expect((await chacha20Poly1305Decrypt(key, nonce, new Uint8Array(0), new Uint8Array(15)))[1]).toBeInstanceOf(Error);
    });
});

describe('AEGIS ChaCha20 DRBG (spec §3.3)', () => {
    it('packDrbgNonce packs (domainTag, modeZ, tupleIndex) as little-endian u32s', () => {
        expect(Array.from(packDrbgNonce(0, 1, 480)))
            .toEqual([0, 0, 0, 0, 1, 0, 0, 0, 224, 1, 0, 0]);
        expect(Array.from(packDrbgNonce(2, 14, 0x01020304)))
            .toEqual([2, 0, 0, 0, 14, 0, 0, 0, 4, 3, 2, 1]);
    });

    it('drbgSigns: byte-aligned MSB-first bits, +1.0 for bit 1, -1.0 for bit 0', () => {
        const key = new Uint8Array(32).fill(0x11);
        const ks = chacha20Keystream(key, packDrbgNonce(1, 3, 7), 2, 0);
        const signs = drbgSigns(key, 1, 3, 7, 8);
        expect(signs.length).toBe(8);
        for (let i = 0; i < 8; i++) {
            const bit = (ks[0] >>> (7 - i)) & 1;
            expect(signs[i]).toBe(bit === 1 ? 1.0 : -1.0);
        }
        const signs4 = drbgSigns(key, 1, 3, 7, 4);
        expect(Array.from(signs4)).toEqual(Array.from(signs.slice(0, 4)));
    });

    it('drbgDither: LE u32 after the sign bytes, unit = u32/2^32 - 0.5, times delta', () => {
        const key = new Uint8Array(32).fill(0x22);
        const ks = chacha20Keystream(key, packDrbgNonce(2, 5, 9), 8, 0);
        const dither = drbgDither(key, 2, 5, 9, 8, 22.4);
        const u32 = (ks[1] | (ks[2] << 8) | (ks[3] << 16) | (ks[4] << 24)) >>> 0;
        const expected = ((u32 / 4294967296.0) - 0.5) * 22.4;
        expect(Math.abs(dither - expected)).toBeLessThan(1e-12);
        expect(Math.abs(dither)).toBeLessThan(11.2); // |unit| < 0.5
    });

    it('signs and dither are domain/z/index sensitive and deterministic', () => {
        const key = new Uint8Array(32).fill(0x33);
        const a = drbgSigns(key, 0, 1, 0, 8);
        const b = drbgSigns(key, 0, 1, 0, 8);
        const c = drbgSigns(key, 0, 1, 1, 8);
        const d = drbgSigns(key, 1, 1, 0, 8);
        expect(Array.from(a)).toEqual(Array.from(b));
        expect(arraysDiffer(a, c)).toBe(true);
        expect(arraysDiffer(a, d)).toBe(true);
        expect(drbgDither(key, 0, 1, 0, 8, 22.4)).toBe(drbgDither(key, 0, 1, 0, 8, 22.4));
    });

    it('rejects malformed inputs (fail closed)', () => {
        const key = new Uint8Array(32);
        expect(() => drbgSigns(new Uint8Array(31), 0, 1, 0, 8)).toThrow();
        expect(() => drbgSigns(key, 0, 1, 0, 0)).toThrow();
        expect(() => drbgSigns(key, -1, 1, 0, 8)).toThrow();
        expect(() => drbgDither(key, 0, 1, 0, 8, 0)).toThrow();
        expect(() => drbgDither(key, 0, 1, 0, 8, -1)).toThrow();
    });
});
