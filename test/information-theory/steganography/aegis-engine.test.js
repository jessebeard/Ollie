import { describe, it, expect } from '../../utils/test-runner.js';
import { AegisEngine } from '../../../src/information-theory/steganography/aegis-engine.js';
import { deriveAegisMasterKey } from '../../../src/information-theory/cryptography/aegis-key-schedule.js';
import { JpegDecoder } from '../../../src/codec/decoder.js';
import { idct8x8 } from '../../../src/algebraic/discrete-cosine/aegis-dct-bpoa.js';

function masterKey(seed) {
    const out = new Uint8Array(32);
    for (let i = 0; i < 32; i++) out[i] = (seed * 17 + i * 5 + 3) & 0xff;
    return out;
}

function gradientRgba(width, height) {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const idx = (y * width + x) * 4;
            data[idx] = (x * 255) / (width - 1);
            data[idx + 1] = (y * 255) / (height - 1);
            data[idx + 2] = (x + y) % 256;
            data[idx + 3] = 255;
        }
    }
    return data;
}

describe('AegisEngine (Format v5.0, masterKey-keyed)', () => {
    it('roundtrips plaintext through RGBA -> JPEG -> decode (FORTRESS)', async () => {
        const plain = new TextEncoder().encode('AegisEngine end-to-end roundtrip');
        const [jpeg, err] = await AegisEngine.encode(gradientRgba(512, 512), 512, 512, plain, masterKey(1), 0);
        expect(err).toBe(null);
        expect(jpeg[0]).toBe(0xFF);
        expect(jpeg[1]).toBe(0xD8);
        const [dec, decErr] = await AegisEngine.decode(jpeg, masterKey(1));
        expect(decErr).toBe(null);
        expect(Array.from(dec)).toEqual(Array.from(plain));
    });

    it('wrong masterKey fails closed', async () => {
        const [jpeg] = await AegisEngine.encode(gradientRgba(512, 512), 512, 512, new TextEncoder().encode('secret'), masterKey(1), 0);
        const [dec, err] = await AegisEngine.decode(jpeg, masterKey(99));
        expect(dec).toBe(null);
        expect(err).toBeInstanceOf(Error);
    });

    it('natural histogram preservation: true 0 and 255 pixels survive without BPOA', async () => {
        // Half pure black, half pure white carrier.
        const data = new Uint8ClampedArray(512 * 512 * 4);
        for (let i = 0; i < 512 * 512; i++) {
            const v = i < 512 * 256 ? 0 : 255;
            data[i * 4] = v; data[i * 4 + 1] = v; data[i * 4 + 2] = v; data[i * 4 + 3] = 255;
        }
        const plain = new TextEncoder().encode('histogram preservation');
        const [jpeg, err] = await AegisEngine.encode(data, 512, 512, plain, masterKey(1), 0, { applyBpoa: false });
        expect(err).toBe(null);
        const { extractLumaGridFromCoefficients } = await import('../../../src/information-theory/steganography/aegis-stage0.js');
        const [dec, decErr] = await new JpegDecoder().decode(jpeg, { coefficientsOnly: true, skipExtraction: true });
        expect(decErr).toBe(null);
        const [ext, extErr] = extractLumaGridFromCoefficients(dec.coefficients, dec.quantizationTables, dec.width, dec.height);
        expect(extErr).toBe(null);
        // Reconstruct luma spatial extrema from the dequantized raster grid.
        let minY = Infinity;
        let maxY = -Infinity;
        for (let b = 0; b < ext.blocksW * ext.blocksH; b++) {
            const block = new Float64Array(64);
            for (let r = 0; r < 64; r++) block[r] = ext.qGrid[(b << 6) | r] * ext.qTable[r];
            const [spatial] = idct8x8(block);
            for (const v of spatial) { minY = Math.min(minY, v + 128); maxY = Math.max(maxY, v + 128); }
        }
        expect(minY).toBeLessThanOrEqual(1);
        expect(maxY).toBeGreaterThanOrEqual(254);
        const [plaintext, plainErr] = await AegisEngine.decode(jpeg, masterKey(1));
        expect(plainErr).toBe(null);
        expect(Array.from(plaintext)).toEqual(Array.from(plain));
    });

    it('oversized payload fails closed', async () => {
        const [jpeg, err] = await AegisEngine.encode(gradientRgba(512, 512), 512, 512, new Uint8Array(20000).fill(1), masterKey(1), 0);
        expect(jpeg).toBe(null);
        expect(err).toBeInstanceOf(Error);
    });
});

describe('deriveAegisMasterKey (Argon2id boundary, deterministic salt)', () => {
    it('is deterministic for same password + pepper and returns 32 bytes', async () => {
        const [k1, e1] = await deriveAegisMasterKey('correct horse battery staple');
        const [k2, e2] = await deriveAegisMasterKey('correct horse battery staple');
        expect(e1).toBe(null);
        expect(e2).toBe(null);
        expect(k1.length).toBe(32);
        expect(Array.from(k1)).toEqual(Array.from(k2));
    });

    it('is pepper-sensitive', async () => {
        const [k1] = await deriveAegisMasterKey('password', { pepper: 'vault-a' });
        const [k2] = await deriveAegisMasterKey('password', { pepper: 'vault-b' });
        expect(k1.some((v, i) => v !== k2[i])).toBe(true);
    });

    it('rejects empty passwords (fail closed)', async () => {
        expect((await deriveAegisMasterKey(''))[1]).toBeInstanceOf(Error);
        expect((await deriveAegisMasterKey(null))[1]).toBeInstanceOf(Error);
    });
});
