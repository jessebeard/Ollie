import { describe, it, expect } from '../../utils/test-runner.js';
import { AegisEngine } from '../../../src/information-theory/steganography/aegis-engine.js';
import { JpegDecoder } from '../../../src/codec/decoder.js';
import { JpegEncoder } from '../../../src/codec/encoder.js';

/**
 * Spec §8 mandatory acceptance tests 4 & 5 (recompression torture and
 * high-key saturation). These are heavy (1600x1200 encodes + recompressions)
 * and live in LONG_FILES. Thresholds are the spec's, unweakened:
 *   - FORTRESS (2.2 KB): authenticated recovery down to QF 60
 *   - VAULT (4.4 KB): authenticated recovery down to QF 66
 *   - near-white (2.0 KB FORTRESS): recovery after QF 68 recompression
 */

function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
        a |= 0; a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function clamp255(v) {
    return Math.max(0, Math.min(255, v));
}

function synthesizeHalfSkyTexture(width, height) {
    const data = new Uint8ClampedArray(width * height * 4);
    const rnd = mulberry32(20260823);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const idx = (y * width + x) * 4;
            if (x < width / 2) {
                const g = Math.floor((y / height) * 60 + 180);
                data[idx] = clamp255(g + Math.floor((rnd() - 0.5) * 6));
                data[idx + 1] = clamp255(g + 10 + Math.floor((rnd() - 0.5) * 6));
                data[idx + 2] = clamp255(g + 20);
            } else {
                const tx = ((Math.floor(x / 8) + Math.floor(y / 8)) % 2 === 0) ? 60 : 200;
                data[idx] = tx;
                data[idx + 1] = (tx * 2) % 256;
                data[idx + 2] = 255 - tx;
            }
            data[idx + 3] = 255;
        }
    }
    return data;
}

function synthesizeNearWhite(width, height) {
    const data = new Uint8ClampedArray(width * height * 4);
    const rnd = mulberry32(20260824);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const idx = (y * width + x) * 4;
            const white = ((x * 7 + y * 13) % 100) < 85;
            const v = white ? 245 + Math.floor(rnd() * 11) : 40 + Math.floor(rnd() * 60);
            data[idx] = v; data[idx + 1] = v; data[idx + 2] = v; data[idx + 3] = 255;
        }
    }
    return data;
}

const MASTER_KEY = new Uint8Array(32);
for (let i = 0; i < 32; i++) MASTER_KEY[i] = (i * 9 + 1) & 0xff;

function patternedPlaintext(length, seed) {
    const plain = new Uint8Array(length);
    for (let i = 0; i < length; i++) plain[i] = (i * seed + 7) & 0xff;
    return plain;
}

async function recompress(jpegBytes, quality) {
    const [dec, err] = await new JpegDecoder().decode(jpegBytes, { skipExtraction: true });
    if (err) throw err;
    return new JpegEncoder(quality, { subsampling: '4:2:0' }).encode({ width: dec.width, height: dec.height, data: dec.data });
}

async function expectRecovery(jpegBytes, plain, label) {
    const [dec, err] = await AegisEngine.decode(jpegBytes, MASTER_KEY);
    expect(err).toBe(null);
    expect(Array.from(dec)).toEqual(Array.from(plain));
    return label;
}

describe('AEGIS acceptance test 4 — recompression torture (spec §8.4)', () => {
    it('FORTRESS 2.2 KB recovers authenticated after QF 80, 72, 66, and 60 recompression', async () => {
        const plain = patternedPlaintext(2200, 31);
        const [jpeg, err] = await AegisEngine.encode(synthesizeHalfSkyTexture(1600, 1200), 1600, 1200, plain, MASTER_KEY, 0);
        expect(err).toBe(null);
        for (const quality of [80, 72, 66, 60]) {
            await expectRecovery(await recompress(jpeg, quality), plain, `FORTRESS QF${quality}`);
        }
    });

    it('VAULT 4.4 KB recovers authenticated after QF 80, 72, and 66 recompression', async () => {
        const plain = patternedPlaintext(4400, 29);
        const [jpeg, err] = await AegisEngine.encode(synthesizeHalfSkyTexture(1600, 1200), 1600, 1200, plain, MASTER_KEY, 1);
        expect(err).toBe(null);
        for (const quality of [80, 72, 66]) {
            await expectRecovery(await recompress(jpeg, quality), plain, `VAULT QF${quality}`);
        }
    });
});

describe('AEGIS acceptance test 5 — high-key saturation (spec §8.5)', () => {
    it('2.0 KB FORTRESS recovers after QF 68 recompression on an 85% near-white carrier', async () => {
        const plain = patternedPlaintext(2000, 13);
        const [jpeg, err] = await AegisEngine.encode(synthesizeNearWhite(1600, 1200), 1600, 1200, plain, MASTER_KEY, 0);
        expect(err).toBe(null);
        await expectRecovery(await recompress(jpeg, 68), plain, 'near-white QF68');
    });
});
