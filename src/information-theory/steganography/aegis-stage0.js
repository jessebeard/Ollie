/**
 * AEGIS-DCT Stage 0 — geometry clamping, YCbCr 4:2:0 conversion, DCT
 * grids, and JPEG I/O (spec §5 Stage 0 / Stage 5 step 4).
 *
 * Zero DOM/Canvas dependencies: pure typed-array transforms shared by Node
 * tests and Web Workers. Emit goes through codec/encoder.js
 * `encodeCoefficients` with Q_OUT_92 tables and standard Annex K Huffman
 * tables (the encoder has no optimized-Huffman path — see final report).
 * Decode uses the decoder's `coefficientsOnly` fast path: quantized luma
 * blocks and the attached DQT are read without IDCT/FDCT/J-UNIWARD.
 *
 * @module information-theory/steganography/aegis-stage0
 */
import { roundNearestEven } from '../../utils/aegis-math.js';
import { rgbToYcbcr } from '../../algebraic/colorspace/rgb-to-ycbcr.js';
import { fdct8x8, quantizeBlockNearestEven } from '../../algebraic/discrete-cosine/aegis-dct-bpoa.js';
import { Q_OUT_92_LUMA, Q_OUT_92_CHROMA, MIN_BLOCKS, ERR_CARRIER_TOO_SMALL } from '../../algebraic/discrete-cosine/aegis-constants.js';
import { ZIGZAG_ORDER } from '../../algebraic/mappings/forward-zigzag.js';
import { inverseZigZag } from '../../algebraic/mappings/inverse-zigzag.js';
import { JpegEncoder } from '../../codec/encoder.js';
import { JpegDecoder } from '../../codec/decoder.js';
import { decodeAegisGrid } from './aegis-decoder.js';

const MAX_DIM = 1600;
const ALIGN = 16;

function clampInt(v, lo, hi) {
    return Math.min(hi, Math.max(lo, v));
}

/**
 * Deterministic bilinear rescale of an RGBA buffer.
 *
 * @param {Uint8ClampedArray} src - Source RGBA pixels
 * @param {number} srcW - Source width
 * @param {number} srcH - Source height
 * @param {number} dstW - Destination width
 * @param {number} dstH - Destination height
 * @returns {Uint8ClampedArray} Rescaled RGBA pixels
 */
function rescaleBilinear(src, srcW, srcH, dstW, dstH) {
    const out = new Uint8ClampedArray(dstW * dstH * 4);
    for (let dy = 0; dy < dstH; dy++) {
        const sy = (dy + 0.5) * (srcH / dstH) - 0.5;
        const y0 = clampInt(Math.floor(sy), 0, srcH - 1);
        const y1 = Math.min(srcH - 1, y0 + 1);
        const fy = clampInt(sy - y0, 0, 1);
        for (let dx = 0; dx < dstW; dx++) {
            const sx = (dx + 0.5) * (srcW / dstW) - 0.5;
            const x0 = clampInt(Math.floor(sx), 0, srcW - 1);
            const x1 = Math.min(srcW - 1, x0 + 1);
            const fx = clampInt(sx - x0, 0, 1);
            const o = (dy * dstW + dx) * 4;
            for (let c = 0; c < 4; c++) {
                const top = src[(y0 * srcW + x0) * 4 + c] * (1 - fx) + src[(y0 * srcW + x1) * 4 + c] * fx;
                const bottom = src[(y1 * srcW + x0) * 4 + c] * (1 - fx) + src[(y1 * srcW + x1) * 4 + c] * fx;
                out[o + c] = roundNearestEven(top * (1 - fy) + bottom * fy);
            }
        }
    }
    return out;
}

/**
 * Resamples one axis to a multiple of 16: center-crop when dim >= 512,
 * edge-replicate pad when dim < 512.
 *
 * @param {Uint8ClampedArray} src - RGBA pixels
 * @param {number} width - Source width
 * @param {number} height - Source height
 * @param {number} target - Target dimension for the axis being aligned
 * @param {'x'|'y'} axis - Axis to align
 * @returns {Uint8ClampedArray} Resampled pixels
 */
function alignAxis(src, width, height, target, axis) {
    if (axis === 'x') {
        if (target === width) return src;
        const out = new Uint8ClampedArray(target * height * 4);
        const srcOffset = Math.max(0, Math.floor((width - target) / 2));
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < target; x++) {
                const sx = clampInt(srcOffset + x, 0, width - 1);
                out.set(src.subarray((y * width + sx) * 4, (y * width + sx) * 4 + 4), (y * target + x) * 4);
            }
        }
        return out;
    }
    if (target === height) return src;
    const out = new Uint8ClampedArray(width * target * 4);
    const srcOffset = Math.max(0, Math.floor((height - target) / 2));
    for (let y = 0; y < target; y++) {
        const sy = clampInt(srcOffset + y, 0, height - 1);
        out.set(src.subarray(sy * width * 4, (sy + 1) * width * 4), y * width * 4);
    }
    return out;
}

/**
 * Stage 0 geometry clamping: downscale only when max(W, H) > maxDim
 * (default 1600 — an upper ceiling, not a target), then align each axis
 * to a multiple of 16 (center-crop if dim >= 512, edge-replicate pad if
 * dim < 512). Enforces N_B >= 4096 (no upscale).
 *
 * @param {Uint8ClampedArray} pixels - RGBA pixels
 * @param {number} width - Source width
 * @param {number} height - Source height
 * @param {Object} [options]
 * @param {number} [options.maxDim=1600] - Downscale ceiling
 * @returns {[{data: Uint8ClampedArray, width: number, height: number}|null, Error|null]}
 */
export function normalizeCarrierGeometry(pixels, width, height, options = {}) {
    if (!(pixels instanceof Uint8ClampedArray) || !Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || pixels.length !== width * height * 4) {
        return [null, new Error(`aegis-stage0: expected RGBA pixels of length width*height*4 (got ${pixels ? pixels.length : 'null'}, ${width}x${height})`)];
    }
    const maxDim = options.maxDim === undefined ? MAX_DIM : options.maxDim;
    if (!Number.isInteger(maxDim) || maxDim < 16) {
        return [null, new Error(`aegis-stage0: options.maxDim must be an integer >= 16, got ${maxDim}`)];
    }
    let data = pixels;
    let w = width;
    let h = height;
    const longest = Math.max(w, h);
    if (longest > maxDim) {
        const scale = maxDim / longest;
        const newW = Math.max(1, Math.floor(w * scale));
        const newH = Math.max(1, Math.floor(h * scale));
        data = rescaleBilinear(data, w, h, newW, newH);
        w = newW;
        h = newH;
    }
    const targetW = w >= 512 ? Math.floor(w / ALIGN) * ALIGN : Math.ceil(w / ALIGN) * ALIGN;
    const targetH = h >= 512 ? Math.floor(h / ALIGN) * ALIGN : Math.ceil(h / ALIGN) * ALIGN;
    data = alignAxis(data, w, h, targetW, 'x');
    data = alignAxis(data, targetW, h, targetH, 'y');
    w = targetW;
    h = targetH;
    const numBlocks = (w / 8) * (h / 8);
    if (numBlocks < MIN_BLOCKS) {
        const err = /** @type {Error & {code?: string}} */ (new Error(`aegis-stage0: carrier grid has ${numBlocks} blocks, fewer than the ${MIN_BLOCKS} minimum`));
        err.code = ERR_CARRIER_TOO_SMALL;
        return [null, err];
    }
    return [{ data, width: w, height: h }, null];
}

/**
 * Converts RGBA pixels to full-range ITU-R BT.601 YCbCr 4:2:0 planes:
 * Y at W x H, Cb/Cr box-averaged 2x2 to W/2 x H/2.
 *
 * @param {Uint8ClampedArray} pixels - RGBA pixels
 * @param {number} width - Width (multiple of 2)
 * @param {number} height - Height (multiple of 2)
 * @returns {[{Y: Uint8Array, Cb: Uint8Array, Cr: Uint8Array}|null, Error|null]}
 */
export function rgbToYcbcr420(pixels, width, height) {
    if (!(pixels instanceof Uint8ClampedArray) || !Number.isInteger(width) || !Number.isInteger(height) || width < 2 || height < 2 || width % 2 !== 0 || height % 2 !== 0 || pixels.length !== width * height * 4) {
        return [null, new Error(`aegis-stage0: expected RGBA pixels of even width/height (got ${pixels ? pixels.length : 'null'}, ${width}x${height})`)];
    }
    const Y = new Uint8Array(width * height);
    const Cb = new Uint8Array((width / 2) * (height / 2));
    const Cr = new Uint8Array((width / 2) * (height / 2));
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const idx = (y * width + x) * 4;
            const [ycbcr] = rgbToYcbcr(pixels[idx], pixels[idx + 1], pixels[idx + 2]);
            Y[y * width + x] = ycbcr.y;
            if (x % 2 === 0 && y % 2 === 0) {
                let sumCb = 0, sumCr = 0;
                for (let dy = 0; dy < 2; dy++) {
                    for (let dx = 0; dx < 2; dx++) {
                        const i2 = ((y + dy) * width + (x + dx)) * 4;
                        const [c] = rgbToYcbcr(pixels[i2], pixels[i2 + 1], pixels[i2 + 2]);
                        sumCb += c.cb;
                        sumCr += c.cr;
                    }
                }
                const outIdx = ((y / 2) * (width / 2)) + (x / 2);
                Cb[outIdx] = clampInt(roundNearestEven(sumCb / 4), 0, 255);
                Cr[outIdx] = clampInt(roundNearestEven(sumCr / 4), 0, 255);
            }
        }
    }
    return [{ Y, Cb, Cr }, null];
}

/**
 * Level-shifts (Y - 128) and FDCTs into a flat row-major Float64Array grid.
 *
 * @param {Uint8Array} Y - Luma plane, width*height
 * @param {number} width - Width (multiple of 8)
 * @param {number} height - Height (multiple of 8)
 * @returns {Float64Array} Flat DCT grid, numBlocks*64
 */
export function buildLumaGrid(Y, width, height) {
    if (!(Y instanceof Uint8Array) || !Number.isInteger(width) || !Number.isInteger(height) || width < 8 || height < 8 || width % 8 !== 0 || height % 8 !== 0 || Y.length !== width * height) {
        throw new RangeError(`aegis-stage0: buildLumaGrid expects a Uint8Array plane of even 8-aligned dimensions (got ${Y ? Y.length : 'null'}, ${width}x${height})`);
    }
    const grid = new Float64Array((width / 8) * (height / 8) * 64);
    const block = new Float64Array(64);
    let b = 0;
    for (let by = 0; by < height; by += 8) {
        for (let bx = 0; bx < width; bx += 8) {
            for (let y = 0; y < 8; y++) {
                for (let x = 0; x < 8; x++) block[y * 8 + x] = Y[(by + y) * width + (bx + x)] - 128;
            }
            const [coeff, err] = fdct8x8(block);
            if (err) throw err;
            grid.set(coeff, b * 64);
            b++;
        }
    }
    return grid;
}

/**
 * Level-shifts chroma planes and FDCTs + quantizes them once with the
 * Q_OUT_92 chroma table (ties-to-even). Chroma grids are kept untouched
 * through Stages 1-5.
 *
 * @param {Uint8Array} Cb - Cb plane, width*height (width/height multiples of 8)
 * @param {Uint8Array} Cr - Cr plane, same dimensions
 * @param {number} width - Plane width (multiple of 8)
 * @param {number} height - Plane height (multiple of 8)
 * @returns {[{cb: Int32Array, cr: Int32Array}|null, Error|null]}
 */
export function buildChromaGrids(Cb, Cr, width, height) {
    for (const [name, plane] of [['Cb', Cb], ['Cr', Cr]]) {
        if (!(plane instanceof Uint8Array) || !Number.isInteger(width) || !Number.isInteger(height) || width < 8 || height < 8 || width % 8 !== 0 || height % 8 !== 0 || plane.length !== width * height) {
            return [null, new Error(`aegis-stage0: ${name} must be a Uint8Array plane of 8-aligned dimensions (got ${plane ? plane.length : 'null'}, ${width}x${height})`)];
        }
    }
    /**
     * @param {Uint8Array} plane - Chroma plane
     * @returns {[Int32Array|null, Error|null]}
     */
    const buildOne = (plane) => {
        const out = new Int32Array((width / 8) * (height / 8) * 64);
        const block = new Float64Array(64);
        let b = 0;
        for (let by = 0; by < height; by += 8) {
            for (let bx = 0; bx < width; bx += 8) {
                for (let y = 0; y < 8; y++) {
                    for (let x = 0; x < 8; x++) block[y * 8 + x] = plane[(by + y) * width + (bx + x)] - 128;
                }
                const [coeff, err] = fdct8x8(block);
                if (err) return [null, err];
                const q = quantizeBlockNearestEven(coeff, Q_OUT_92_CHROMA);
                out.set(q, b * 64);
                b++;
            }
        }
        return [out, null];
    };
    const [cb, cbErr] = buildOne(Cb);
    if (cbErr) return [null, cbErr];
    const [cr, crErr] = buildOne(Cr);
    if (crErr) return [null, crErr];
    return [{ cb, cr }, null];
}

function rasterToZigzag(block) {
    const out = new Int32Array(64);
    for (let z = 0; z < 64; z++) out[z] = block[ZIGZAG_ORDER[z]];
    return out;
}

function zigzagTable(table) {
    const out = new Int32Array(64);
    for (let z = 0; z < 64; z++) out[z] = table[ZIGZAG_ORDER[z]];
    return out;
}

/**
 * Emits a baseline YCbCr 4:2:0 JPEG from quantized grids via
 * `JpegEncoder.encodeCoefficients` (Q_OUT_92 DQT, standard Annex K
 * Huffman tables). The luma grid is quantized here with roundNearestEven;
 * chroma grids are already quantized and passed through untouched.
 *
 * @param {Float64Array} lumaGrid - Flat unquantized luma DCT grid, numBlocks*64
 * @param {Int32Array} cbGrid - Quantized raster chroma blocks (W/16 * H/16 blocks)
 * @param {Int32Array} crGrid - Quantized raster chroma blocks
 * @param {number} width - Image width (multiple of 16)
 * @param {number} height - Image height (multiple of 16)
 * @returns {Promise<[Uint8Array|null, Error|null]>}
 */
export async function emitAegisJpeg(lumaGrid, cbGrid, crGrid, width, height) {
    if (!(lumaGrid instanceof Float64Array) || !Number.isInteger(width) || !Number.isInteger(height) || width % 16 !== 0 || height % 16 !== 0 || lumaGrid.length !== (width / 8) * (height / 8) * 64) {
        return [null, new Error(`aegis-stage0: lumaGrid must be a Float64Array for ${width}x${height} (got ${lumaGrid ? lumaGrid.length : 'null'})`)];
    }
    const chromaBlocks = (width / 16) * (height / 16) * 64;
    if (!(cbGrid instanceof Int32Array) || !(crGrid instanceof Int32Array) || cbGrid.length !== chromaBlocks || crGrid.length !== chromaBlocks) {
        return [null, new Error('aegis-stage0: chroma grids must be Int32Array of chroma block count * 64')];
    }
    const toComponents = (grid, blocksH, blocksV) => {
        const blocks = [];
        for (let b = 0; b < blocksH * blocksV; b++) {
            const raster = new Int32Array(64);
            for (let r = 0; r < 64; r++) raster[r] = quantizeBlockNearestEven(lumaGrid.subarray(b * 64, (b + 1) * 64), Q_OUT_92_LUMA)[r];
            blocks.push(rasterToZigzag(raster));
        }
        return { blocks, blocksH, blocksV };
    };
    const toChromaComponents = (grid, blocksH, blocksV) => {
        const blocks = [];
        for (let b = 0; b < blocksH * blocksV; b++) {
            blocks.push(rasterToZigzag(grid.subarray(b * 64, (b + 1) * 64)));
        }
        return { blocks, blocksH, blocksV };
    };
    const coefficients = {
        1: toComponents(lumaGrid, width / 8, height / 8),
        2: toChromaComponents(cbGrid, width / 16, height / 16),
        3: toChromaComponents(crGrid, width / 16, height / 16)
    };
    const quantizationTables = new Map([
        [0, zigzagTable(Q_OUT_92_LUMA)],
        [1, zigzagTable(Q_OUT_92_CHROMA)]
    ]);
    try {
        const jpeg = await new JpegEncoder(92).encodeCoefficients(coefficients, quantizationTables, { width, height });
        return [jpeg, null];
    } catch (e) {
        return [null, e instanceof Error ? e : new Error(String(e))];
    }
}

/**
 * Extracts the quantized luma grid and raster DQT from a decoder
 * `coefficientsOnly` result (Zero-IDCT fast path). Luma is identified by
 * 2x2 sampling; DQT id 0 is the luma table.
 *
 * @param {Object} coefficients - Decoder components (keyed by component id)
 * @param {Map<number, Int32Array>} quantizationTables - DQT tables (zigzag order)
 * @param {number} width - Image width
 * @param {number} height - Image height
 * @returns {[{qGrid: Int32Array, qTable: Float64Array, blocksW: number, blocksH: number}|null, Error|null]}
 */
export function extractLumaGridFromCoefficients(coefficients, quantizationTables, width, height) {
    if (!coefficients || typeof coefficients !== 'object' || !(quantizationTables instanceof Map) || !Number.isInteger(width) || !Number.isInteger(height) || width % 8 !== 0 || height % 8 !== 0) {
        return [null, new Error('aegis-stage0: invalid coefficients or dimensions for luma extraction')];
    }
    const blocksW = width / 8;
    const blocksH = height / 8;
    if (blocksW * blocksH < MIN_BLOCKS) {
        const err = /** @type {Error & {code?: string}} */ (new Error(`aegis-stage0: carrier grid has ${blocksW * blocksH} blocks, fewer than the ${MIN_BLOCKS} minimum`));
        err.code = ERR_CARRIER_TOO_SMALL;
        return [null, err];
    }
    let luma = null;
    for (const comp of Object.values(coefficients)) {
        if (comp && comp.hSampling === 2 && comp.vSampling === 2 && comp.blocks && comp.blocks.length === blocksW * blocksH) {
            luma = comp;
            break;
        }
    }
    if (!luma) {
        // Fallback: the component with the most blocks.
        for (const comp of Object.values(coefficients)) {
            if (comp && comp.blocks && (!luma || comp.blocks.length > luma.blocks.length)) luma = comp;
        }
    }
    if (!luma || !luma.blocks || luma.blocks.length !== blocksW * blocksH) {
        return [null, new Error('aegis-stage0: luma component not found in coefficients')];
    }
    const zigzagTableValues = quantizationTables.get(0);
    if (!zigzagTableValues || zigzagTableValues.length !== 64) {
        return [null, new Error('aegis-stage0: luma quantization table (id 0) missing')];
    }
    const qTable = new Float64Array(64);
    for (let z = 0; z < 64; z++) qTable[ZIGZAG_ORDER[z]] = zigzagTableValues[z];
    const qGrid = new Int32Array(blocksW * blocksH * 64);
    for (let b = 0; b < blocksW * blocksH; b++) {
        const [raster, err] = inverseZigZag(luma.blocks[b]);
        if (err || !raster) return [null, err || new Error('aegis-stage0: inverse zig-zag failed')];
        qGrid.set(raster, b * 64);
    }
    return [{ qGrid, qTable, blocksW, blocksH }, null];
}

/**
 * Decodes an AEGIS JPEG file to its plaintext shard via the Zero-IDCT
 * fast path (coefficientsOnly). Fails closed on malformed input.
 *
 * @param {Uint8Array} jpegBytes - JPEG file bytes
 * @param {Uint8Array} masterKey - 32-byte master key (spec §3 IKM)
 * @returns {Promise<[Uint8Array|null, Error|null]>}
 */
export async function decodeAegisJpeg(jpegBytes, masterKey) {
    if (!(jpegBytes instanceof Uint8Array)) {
        return [null, new Error('aegis-stage0: jpegBytes must be a Uint8Array')];
    }
    const [decoded, decErr] = await new JpegDecoder().decode(jpegBytes, { coefficientsOnly: true, skipExtraction: true });
    if (decErr || !decoded) return [null, decErr || new Error('aegis-stage0: JPEG decode failed')];
    const [extracted, extErr] = extractLumaGridFromCoefficients(decoded.coefficients, decoded.quantizationTables, decoded.width, decoded.height);
    if (extErr || !extracted) return [null, extErr || new Error('aegis-stage0: luma grid extraction failed')];
    return decodeAegisGrid(extracted.qGrid, extracted.qTable, extracted.blocksW, extracted.blocksH, masterKey);
}
