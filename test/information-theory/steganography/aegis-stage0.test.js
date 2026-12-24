import { describe, it, expect } from '../../utils/test-runner.js';
import {
    normalizeCarrierGeometry,
    rgbToYcbcr420,
    buildLumaGrid,
    buildChromaGrids,
    emitAegisJpeg,
    extractLumaGridFromCoefficients,
    decodeAegisJpeg
} from '../../../src/information-theory/steganography/aegis-stage0.js';
import { JpegDecoder } from '../../../src/codec/decoder.js';
import { Q_OUT_92_LUMA } from '../../../src/algebraic/discrete-cosine/aegis-constants.js';

describe('AEGIS Stage 0 — resampling ties-to-even (Rust parity)', () => {
    it('downscale interpolation at exact .5 rounds to even, not toward +inf', () => {
        // 1024x1024 -> 512x512 (maxDim 512): sx = 2*dx + 0.5, so fx
        // = 0.5 exactly. Row 0: R = 100, 101, 100, 101, ... -> top =
        // 100.5 -> roundNearestEven gives 100 (Math.round would give 101).
        const data = new Uint8ClampedArray(1024 * 1024 * 4);
        for (let y = 0; y < 1024; y++) for (let x = 0; x < 1024; x++) {
            const i = (y * 1024 + x) * 4;
            const v = x % 2 === 0 ? 100 : 101;
            data[i] = v; data[i + 1] = v; data[i + 2] = v; data[i + 3] = 255;
        }
        const [out, err] = normalizeCarrierGeometry(data, 1024, 1024, { maxDim: 512 });
        expect(err).toBe(null);
        expect(out.width).toBe(512);
        expect(out.data[0]).toBe(100); // 100.5 -> 100 (ties-to-even)
        expect(out.data[4]).toBe(100); // second output pixel: 100.5 -> 100
    });
});

function solidRgba(width, height, r, g, b) {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i++) {
        data[i * 4] = r; data[i * 4 + 1] = g; data[i * 4 + 2] = b; data[i * 4 + 3] = 255;
    }
    return data;
}

function gradientRgba(width, height) {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const idx = (y * width + x) * 4;
            data[idx] = (x * 255) / (width - 1);
            data[idx + 1] = (y * 255) / (height - 1);
            data[idx + 2] = 128;
            data[idx + 3] = 255;
        }
    }
    return data;
}

describe('AEGIS Stage 0 — geometry clamping (spec §5 Stage 0)', () => {
    it('downscales proportionally when max(W,H) > 1600', () => {
        const [out, err] = normalizeCarrierGeometry(solidRgba(3200, 2400, 10, 20, 30), 3200, 2400);
        expect(err).toBe(null);
        expect(out.width).toBe(1600);
        expect(out.height).toBe(1200);
        expect(out.data.length).toBe(1600 * 1200 * 4);
    });

    it('center-crops axes >= 512 and pads axes < 512 (per-axis rule)', () => {
        const [out, err] = normalizeCarrierGeometry(solidRgba(600, 500, 10, 20, 30), 600, 500);
        expect(err).toBe(null);
        expect(out.width).toBe(592); // floor(600/16)*16 (crop)
        expect(out.height).toBe(512); // ceil(500/16)*16 (pad)
    });

    it('edge-replicate pads to multiples of 16 when dim < 512', () => {
        const [out, err] = normalizeCarrierGeometry(solidRgba(500, 500, 10, 20, 30), 500, 500);
        expect(err).toBe(null);
        expect(out.width).toBe(512); // ceil(500/16)*16
        expect(out.height).toBe(512);
    });

    it('rejects grids below MIN_BLOCKS with ERR_CARRIER_TOO_SMALL (no upscale)', () => {
        const [out, err] = normalizeCarrierGeometry(solidRgba(200, 200, 10, 20, 30), 200, 200);
        expect(out).toBe(null);
        expect(err).toBeInstanceOf(Error);
        expect(err.code).toBe('ERR_CARRIER_TOO_SMALL');
    });

    it('rejects malformed inputs', () => {
        expect(normalizeCarrierGeometry(new Uint8ClampedArray(10), 2, 2)[1]).toBeInstanceOf(Error);
        expect(normalizeCarrierGeometry(solidRgba(16, 16, 0, 0, 0), 0, 16)[1]).toBeInstanceOf(Error);
    });

    it('maxDim is a ceiling only: native dims preserved when below maxDim', () => {
        const [out, err] = normalizeCarrierGeometry(solidRgba(2048, 1024, 10, 20, 30), 2048, 1024, { maxDim: 4000 });
        expect(err).toBe(null);
        expect(out.width).toBe(2048);
        expect(out.height).toBe(1024);
    });

    it('downscales only when max(W, H) exceeds maxDim', () => {
        const [out, err] = normalizeCarrierGeometry(solidRgba(2048, 1024, 10, 20, 30), 2048, 1024, { maxDim: 1600 });
        expect(err).toBe(null);
        expect(out.width).toBe(1600);
        expect(out.height).toBe(800);
    });
});

describe('AEGIS Stage 0 — YCbCr 4:2:0 conversion', () => {
    it('solid red: Y=76, Cb=85, Cr=255 (full-range BT.601)', () => {
        const [planes, err] = rgbToYcbcr420(solidRgba(16, 16, 255, 0, 0), 16, 16);
        expect(err).toBe(null);
        expect(planes.Y[0]).toBe(76);
        expect(planes.Cb[0]).toBe(85);
        expect(planes.Cr[0]).toBe(255);
        expect(planes.Y.length).toBe(256);
        expect(planes.Cb.length).toBe(64);
        expect(planes.Cr.length).toBe(64);
    });

    it('white and black map chroma to 128', () => {
        const [white] = rgbToYcbcr420(solidRgba(16, 16, 255, 255, 255), 16, 16);
        const [black] = rgbToYcbcr420(solidRgba(16, 16, 0, 0, 0), 16, 16);
        expect(white.Y[0]).toBe(255);
        expect(white.Cb[0]).toBe(128);
        expect(white.Cr[0]).toBe(128);
        expect(black.Y[0]).toBe(0);
        expect(black.Cb[0]).toBe(128);
        expect(black.Cr[0]).toBe(128);
    });
});

describe('AEGIS Stage 0 — DCT grids', () => {
    it('constant Y=128 plane gives an all-zero luma grid', () => {
        const grid = buildLumaGrid(new Uint8Array(256).fill(128), 16, 16);
        expect(grid.length).toBe(4 * 64);
        for (const v of grid) expect(v).toBeCloseTo(0, 9);
    });

    it('constant Y=255 plane gives DC=1016, AC=0', () => {
        const grid = buildLumaGrid(new Uint8Array(256).fill(255), 16, 16);
        expect(grid[0]).toBeCloseTo(8 * 127, 9);
        for (let r = 1; r < 64; r++) expect(Math.abs(grid[r])).toBeLessThan(1e-9);
    });

    it('constant chroma 128 gives all-zero quantized chroma grids', () => {
        const [grids, err] = buildChromaGrids(new Uint8Array(64).fill(128), new Uint8Array(64).fill(128), 8, 8);
        expect(err).toBe(null);
        for (const v of grids.cb) expect(v).toBe(0);
        for (const v of grids.cr) expect(v).toBe(0);
    });
});

describe('AEGIS Stage 0 — JPEG emit / coefficients-only extraction', () => {
    it('emitAegisJpeg -> coefficientsOnly decode -> extractLumaGrid roundtrips', async () => {
        const width = 512, height = 512;
        const lumaGrid = new Float64Array((width / 8) * (height / 8) * 64);
        const cbGrid = new Int32Array((width / 16) * (height / 16) * 64);
        const crGrid = new Int32Array((width / 16) * (height / 16) * 64);
        const [jpeg, err] = await emitAegisJpeg(lumaGrid, cbGrid, crGrid, width, height);
        expect(err).toBe(null);
        expect(jpeg[0]).toBe(0xFF);
        expect(jpeg[1]).toBe(0xD8);
        const [decoded, decErr] = await new JpegDecoder().decode(jpeg, { coefficientsOnly: true, skipExtraction: true });
        expect(decErr).toBe(null);
        const [extracted, extErr] = extractLumaGridFromCoefficients(decoded.coefficients, decoded.quantizationTables, width, height);
        expect(extErr).toBe(null);
        expect(extracted.blocksW).toBe(64);
        expect(extracted.blocksH).toBe(64);
        for (const v of extracted.qGrid) expect(v).toBe(0);
        for (let r = 0; r < 64; r++) expect(extracted.qTable[r]).toBe(Q_OUT_92_LUMA[r]);
    });

    it('decodeAegisJpeg rejects truncated / malformed bytes cleanly', async () => {
        expect((await decodeAegisJpeg(new Uint8Array([0xFF, 0xD8, 0xFF]), new Uint8Array(32)))[1]).toBeInstanceOf(Error);
        expect((await decodeAegisJpeg(new Uint8Array([1, 2, 3]), new Uint8Array(32)))[1]).toBeInstanceOf(Error);
        expect((await decodeAegisJpeg(new Uint8Array(0), new Uint8Array(32)))[1]).toBeInstanceOf(Error);
    });
});
