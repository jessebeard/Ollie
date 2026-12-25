import { describe, it, expect } from '../utils/test-runner.js';
import { buildBootstrapHeader, parseBootstrapHeader, encodePayloadBits, decodePayload } from '../../src/information-theory/steganography/aegis-framing.js';
import { encodeTurbo, decodeTurbo, turboCodedLength } from '../../src/information-theory/steganography/aegis-turbo.js';
import { encodePolar, decodePolarCA_SCL8 } from '../../src/information-theory/steganography/aegis-polar.js';
import { decodeAegisGrid } from '../../src/information-theory/steganography/aegis-decoder.js';
import { embedAegisGrid } from '../../src/information-theory/steganography/aegis-encoder.js';
import { Q_OUT_92_LUMA } from '../../src/algebraic/discrete-cosine/aegis-constants.js';

const MASTER_KEY = new Uint8Array(32).fill(9);
const SALT = new Uint8Array(16).fill(3);

describe('AEGIS fuzz — hostile inputs fail closed, never throw', () => {
    it('parseBootstrapHeader rejects truncated and bit-flipped headers', () => {
        const [good] = buildBootstrapHeader(SALT, 0, 32);
        expect(good.length).toBe(21);
        for (const len of [0, 1, 10, 18, 20]) {
            const [parsed, err] = parseBootstrapHeader(good.subarray(0, len));
            expect(parsed).toBe(null);
            expect(err).toBeInstanceOf(Error);
        }
        for (let pos = 0; pos < 21; pos++) {
            const flipped = new Uint8Array(good);
            flipped[pos] ^= 0x01;
            const [parsed, err] = parseBootstrapHeader(flipped);
            expect(parsed).toBe(null);
            expect(err).toBeInstanceOf(Error);
        }
    });

    it('decodePayload rejects truncated and tag-corrupted payloads', async () => {
        const K_aead = new Uint8Array(32).fill(11);
        const [encoded, err] = await encodePayloadBits(new Uint8Array([1, 2, 3, 4]), K_aead, SALT, 0);
        expect(err).toBe(null);
        const llrs = new Float64Array(Array.from(encoded.bits, (v) => (v ? -12 : 12)));
        const [plain, decErr] = await decodePayload(llrs, encoded.headerBytes, K_aead);
        expect(decErr).toBe(null);
        expect(Array.from(plain)).toEqual([1, 2, 3, 4]);
        // Wrong-length LLR stream fails closed.
        const [badLen, badLenErr] = await decodePayload(llrs.slice(0, 10), encoded.headerBytes, K_aead);
        expect(badLen).toBe(null);
        expect(badLenErr).toBeInstanceOf(Error);
        // Wrong AEAD key fails the tag check.
        const [bad, badErr] = await decodePayload(llrs, encoded.headerBytes, new Uint8Array(32).fill(12));
        expect(bad).toBe(null);
        expect(badErr).toBeInstanceOf(Error);
        // Corrupted header fails closed at parse.
        const flippedHeader = new Uint8Array(encoded.headerBytes);
        flippedHeader[18] ^= 0xFF;
        const [badHdr, badHdrErr] = await decodePayload(llrs, flippedHeader, K_aead);
        expect(badHdr).toBe(null);
        expect(badHdrErr).toBeInstanceOf(Error);
    });

    it('decodeTurbo fails closed on wrong-length and non-finite LLRs', () => {
        const [decoded, err] = decodeTurbo([12, -12, 12], 128, 0);
        expect(decoded).toBe(null);
        expect(err).toBeInstanceOf(Error);
        const nanLlrs = new Float64Array(512).fill(NaN);
        const [decoded2, err2] = decodeTurbo(nanLlrs, 128, 0);
        expect(decoded2).toBe(null);
        expect(err2).toBeInstanceOf(Error);
    });

    it('decodePolarCA_SCL8 fails closed on wrong-length LLRs', () => {
        const [decoded, err] = decodePolarCA_SCL8(new Float64Array(100));
        expect(decoded).toBe(null);
        expect(err).toBeInstanceOf(Error);
    });

    it('decodeAegisGrid fails closed on malformed grids', async () => {
        const [dec, err] = await decodeAegisGrid(new Float64Array(10), Q_OUT_92_LUMA, 1, 1, MASTER_KEY);
        expect(dec).toBe(null);
        expect(err).toBeInstanceOf(Error);
    });

    it('embedAegisGrid fails closed on hostile arguments', async () => {
        const grid = new Float64Array(4096 * 64);
        const [info, err] = await embedAegisGrid(grid, 64, 64, new Uint8Array([1]), MASTER_KEY, 7, {});
        expect(info).toBe(null);
        expect(err).toBeInstanceOf(Error);
        const [info2, err2] = await embedAegisGrid(null, 64, 64, new Uint8Array([1]), MASTER_KEY, 0, {});
        expect(info2).toBe(null);
        expect(err2).toBeInstanceOf(Error);
    });
});
