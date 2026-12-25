import { describe, it, expect } from '../../utils/test-runner.js';
import {
    buildBootstrapHeader,
    parseBootstrapHeader,
    encodePayloadBits,
    decodePayload
} from '../../../src/information-theory/steganography/aegis-framing.js';
import { crc16Sdlc } from '../../../src/utils/aegis-math.js';
import { turboCodedLength } from '../../../src/information-theory/steganography/aegis-turbo.js';

function salt(seed) {
    const out = new Uint8Array(16);
    for (let i = 0; i < 16; i++) out[i] = (seed * 7 + i * 3) & 0xff;
    return out;
}

function hardLlrs(bits, magnitude = 12) {
    const llrs = new Float64Array(bits.length);
    for (let i = 0; i < bits.length; i++) llrs[i] = bits[i] === 0 ? magnitude : -magnitude;
    return llrs;
}

describe('AEGIS bootstrap header (21 bytes)', () => {
    it('builds 21 bytes: salt, version/profile byte, ciphertextLen u16_le, CRC LE', () => {
        const [header, headerErr] = buildBootstrapHeader(salt(1), 1, 3000);
        expect(headerErr).toBe(null);
        expect(header.length).toBe(21);
        expect(Array.from(header.slice(0, 16))).toEqual(Array.from(salt(1)));
        expect(header[16]).toBe((5 << 4) | 1);
        expect(header[17] | (header[18] << 8)).toBe(3000);
        const expectedCrc = crc16Sdlc(header.slice(0, 19));
        expect(header[19] | (header[20] << 8)).toBe(expectedCrc);
    });

    it('parseBootstrapHeader roundtrips and validates version/profile/ciphertextLen', () => {
        const [header] = buildBootstrapHeader(salt(2), 0, 65535);
        const [parsed, err] = parseBootstrapHeader(header);
        expect(err).toBe(null);
        expect(parsed.version).toBe(5);
        expect(parsed.profileId).toBe(0);
        expect(parsed.ciphertextLen).toBe(65535);
        expect(Array.from(parsed.carrierSalt)).toEqual(Array.from(salt(2)));
    });

    it('parseBootstrapHeader fails closed on CRC tamper, bad version, bad profile', () => {
        const [header] = buildBootstrapHeader(salt(3), 1, 256);
        const tamperedCrc = header.slice(); tamperedCrc[0] ^= 1;
        expect(parseBootstrapHeader(tamperedCrc)[1]).toBeInstanceOf(Error);
        const badVersion = header.slice(); badVersion[16] = (4 << 4) | 1;
        const [bv, bvErr] = parseBootstrapHeader(badVersion);
        expect(bv).toBe(null);
        expect(bvErr).toBeInstanceOf(Error);
        const badProfile = header.slice(); badProfile[16] = (5 << 4) | 2;
        expect(parseBootstrapHeader(badProfile)[1]).toBeInstanceOf(Error);
        expect(parseBootstrapHeader(new Uint8Array(20))[1]).toBeInstanceOf(Error);
    });

    it('buildBootstrapHeader rejects malformed inputs', () => {
        expect(buildBootstrapHeader(new Uint8Array(15), 1, 16)[1]).toBeInstanceOf(Error);
        expect(buildBootstrapHeader(salt(1), 2, 16)[1]).toBeInstanceOf(Error);
        expect(buildBootstrapHeader(salt(1), 1, 15)[1]).toBeInstanceOf(Error);
        expect(buildBootstrapHeader(salt(1), 1, 65536)[1]).toBeInstanceOf(Error);
    });
});

describe('AEGIS payload framing (Turbo, zero padding)', () => {
    it('encodePayloadBits: ciphertextLen = plain + 16, Turbo N_coded bits', async () => {
        const K = new Uint8Array(32).fill(0x5a);
        const plain = new TextEncoder().encode('hello aegis framing');
        const [out, err] = await encodePayloadBits(plain, K, salt(4), 1);
        expect(err).toBe(null);
        expect(out.ciphertextLen).toBe(plain.length + 16);
        const [lengths] = turboCodedLength(out.ciphertextLen * 8, 1);
        expect(out.bits.length).toBe(lengths.N_coded);
        expect(out.headerBytes[17] | (out.headerBytes[18] << 8)).toBe(out.ciphertextLen);
        for (const b of out.bits) expect(b === 0 || b === 1).toBe(true);
    });

    it('encode -> decode roundtrips with perfect LLRs (empty plaintext included)', async () => {
        const K = new Uint8Array(32).fill(0x5a);
        for (const plain of [new Uint8Array(0), new Uint8Array([1, 2, 3]), new Uint8Array(300).fill(0x42)]) {
            const [enc] = await encodePayloadBits(plain, K, salt(5), 0);
            const [dec, err] = await decodePayload(hardLlrs(enc.bits), enc.headerBytes, K);
            expect(err).toBe(null);
            expect(Array.from(dec)).toEqual(Array.from(plain));
        }
    });

    it('decodePayload fails closed on wrong key and on tampered header', async () => {
        const K = new Uint8Array(32).fill(0x5a);
        const [enc] = await encodePayloadBits(new TextEncoder().encode('secret'), K, salt(6), 1);
        const llrs = hardLlrs(enc.bits);
        expect((await decodePayload(llrs, enc.headerBytes, new Uint8Array(32).fill(0x5b)))[1]).toBeInstanceOf(Error);
        const badHeader = enc.headerBytes.slice(); badHeader[17] ^= 1; // ciphertextLen mismatch vs bit count
        expect((await decodePayload(llrs, badHeader, K))[1]).toBeInstanceOf(Error);
    });

    it('decodePayload rejects malformed inputs', async () => {
        const K = new Uint8Array(32).fill(1);
        const [enc] = await encodePayloadBits(new Uint8Array([1, 2, 3]), K, salt(7), 1);
        expect((await decodePayload(new Float64Array(100), enc.headerBytes, K))[1]).toBeInstanceOf(Error);
        expect((await decodePayload('not-llrs', enc.headerBytes, K))[1]).toBeInstanceOf(Error);
    });
});
