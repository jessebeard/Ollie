import { describe, it, expect } from '../../utils/test-runner.js';
import { Encryption } from '../../../src/information-theory/cryptography/aes-gcm.js';
import { hkdfExpand } from '../../../src/information-theory/cryptography/kdf-chain.js';
import { sealOpaque, unsealOpaque } from '../../../src/information-theory/steganography/opaque-container.js';
import { sealPayload, openEnvelope } from '../../../src/information-theory/secret-sharing/css-envelope.js';

const keyA = new Uint8Array(32).fill(0x11);
const keyB = new Uint8Array(32).fill(0x22);

describe('F-22: AES-GCM key commitment', () => {
    it('Encryption.encrypt returns a 32-byte commitment tag', async () => {
        const [enc, err] = await Encryption.encrypt(new TextEncoder().encode('hello'), keyA);
        expect(err).toBe(null);
        expect(enc.commitment instanceof Uint8Array).toBe(true);
        expect(enc.commitment.length).toBe(32);
    });

    it('decrypt succeeds with the correct commitment', async () => {
        const [enc, err] = await Encryption.encrypt(new TextEncoder().encode('hello'), keyA);
        expect(err).toBe(null);
        const [pt, decErr] = await Encryption.decrypt(enc.ciphertext, keyA, enc.iv, { commitment: enc.commitment });
        expect(decErr).toBe(null);
        expect(new TextDecoder().decode(pt)).toBe('hello');
    });

    it('decrypt fails closed when commitment is missing', async () => {
        const [enc] = await Encryption.encrypt(new TextEncoder().encode('hello'), keyA);
        const [pt, decErr] = await Encryption.decrypt(enc.ciphertext, keyA, enc.iv);
        expect(pt).toBe(null);
        expect(decErr instanceof Error).toBe(true);
    });

    it('decrypt fails when the commitment was derived from a different key', async () => {
        const [enc] = await Encryption.encrypt(new TextEncoder().encode('hello'), keyA);
        const [foreignCommitment] = await hkdfExpand(keyB, 'ollie/v4.1/commitment', 32);
        const [pt, decErr] = await Encryption.decrypt(enc.ciphertext, keyB, enc.iv, { commitment: foreignCommitment });
        expect(pt).toBe(null);
        expect(decErr instanceof Error).toBe(true);
    });

    it('decrypt fails when the commitment is tampered', async () => {
        const [enc] = await Encryption.encrypt(new TextEncoder().encode('hello'), keyA);
        const tampered = Uint8Array.from(enc.commitment);
        tampered[0] ^= 0x01;
        const [pt, decErr] = await Encryption.decrypt(enc.ciphertext, keyA, enc.iv, { commitment: tampered });
        expect(pt).toBe(null);
        expect(decErr instanceof Error).toBe(true);
    });

    it('sealOpaque/unsealOpaque roundtrip carries the commitment tag', async () => {
        const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
        const [wire, sealErr] = await sealOpaque(payload, 'pw', { carrierSalt: new Uint8Array(32).fill(0x5A) });
        expect(sealErr).toBe(null);
        const [recovered, unsealErr] = await unsealOpaque(wire, 'pw', { carrierSalt: new Uint8Array(32).fill(0x5A) });
        expect(unsealErr).toBe(null);
        expect(Array.from(recovered)).toEqual(Array.from(payload));
    });

    it('unsealOpaque rejects a wire whose commitment tag was tampered', async () => {
        const [wire] = await sealOpaque(new Uint8Array([9, 9, 9]), 'pw', { carrierSalt: new Uint8Array(32).fill(0x5A) });
        const tampered = Uint8Array.from(wire);
        tampered[tampered.length - 1] ^= 0x01; // last byte is inside the commitment tag
        const [recovered, err] = await unsealOpaque(tampered, 'pw', { carrierSalt: new Uint8Array(32).fill(0x5A) });
        expect(recovered).toBe(null);
        expect(err instanceof Error).toBe(true);
    });

    it('sealPayload/openEnvelope roundtrip carries the commitment tag', async () => {
        const [sealed, sealErr] = await sealPayload(new Uint8Array([10, 20, 30]), { threshold: 2, total: 3 });
        expect(sealErr).toBe(null);
        expect(sealed.envelope.commitment instanceof Uint8Array).toBe(true);
        expect(sealed.envelope.commitment.length).toBe(32);
        const [out, openErr] = await openEnvelope(sealed.envelope, sealed.shares.slice(0, 2), { threshold: 2, total: 3 });
        expect(openErr).toBe(null);
        expect(Array.from(out)).toEqual([10, 20, 30]);
    });

    it('openEnvelope rejects a tampered commitment tag', async () => {
        const [sealed] = await sealPayload(new Uint8Array([10, 20, 30]), { threshold: 2, total: 3 });
        const tamperedEnvelope = {
            ...sealed.envelope,
            commitment: Uint8Array.from(sealed.envelope.commitment).map((b, i) => (i === 0 ? b ^ 0x01 : b))
        };
        const [out, err] = await openEnvelope(tamperedEnvelope, sealed.shares.slice(0, 2), { threshold: 2, total: 3 });
        expect(out).toBe(null);
        expect(err instanceof Error).toBe(true);
    });
});
