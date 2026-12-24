/**
 * AEGIS-DCT Stage 2 — unquantized J-UNIWARD cost map with quadratic weights.
 *
 * Spec §5 Stage 2, decisions locked 2026-12-22: canonical 16-tap
 * extremal-phase db8 (Holub & Fridrich J-UNIWARD), 23x23 wavelet footprint,
 * LH/HL/HH subbands, sigma = 2^-6. Operates on the BPOA-stabilized flat
 * Float64Array cGrid (raster index r = v*8 + u, block b at grid[(b << 6) | r]).
 *
 * Pipeline: reconstruct the spatial luma plane via IDCT, convolve the whole
 * plane separably with the db8 high-pass bank over half-sample symmetric
 * mirror padding (pad = FILTER_LEN - 1 = 15), then project spatial
 * predictability back to DCT modes with the exact derivative-weighted
 * J-UNIWARD sensitivity:
 *
 *   rho(b, r) = Σ_{k in LH,HL,HH} Σ_{y,x} |dW_k / dc_r| / (|W_k| + σ)
 *   w(b, z)   = 1 / (rho² + 1e-6)
 *
 * The 2D derivative is rank-1 separable: dW_k/dc_r = V_v(dy) * U_u(dx) with
 * 1D contractions of the IDCT basis against the vertical/horizontal filters.
 * computeAegisCosts uses that separable form (zero allocations inside block
 * loops); buildWaveletFootprint() provides the naive 2D 23x23 reference used
 * to prove equivalence in tests. Only active modes z = 1..K_max are filled;
 * DC and inactive modes stay 0.
 *
 * Approximation: the derivative counts direct influence only. At the image
 * border, symmetric mirror padding also routes reflected copies of block
 * pixels into some windows; those duplicate contributions are ignored, so
 * rho near the border is a lower bound (weights slightly higher).
 *
 * @module information-theory/steganography/aegis-juniward-fast
 */
import { idct8x8, applyBpoa } from '../../algebraic/discrete-cosine/aegis-dct-bpoa.js';
import { AEGIS_PROFILES, ZIGZAG_TO_RASTER, Q_OUT_92_LUMA } from '../../algebraic/discrete-cosine/aegis-constants.js';

/** Canonical 16-tap extremal-phase db8 high-pass filter (hardcoded float64). */
export const DB8_HPDF = new Float64Array([
    -0.054415842243104008, 0.31287159091429995, -0.67563073629728976, 0.58535468365420673,
    0.015829105256349306, -0.28401554296154691, -0.00047248457391328279, 0.12874742662047847,
    0.017369301001807547, -0.044088253930794755, -0.013981027917398282, 0.0087460940474057766,
    0.0048703529934515741, -0.00039174037337694705, -0.00067544940645056933, -0.00011747678412476953
]);

/** Canonical 16-tap extremal-phase db8 low-pass filter (hardcoded float64). */
export const DB8_LPDF = new Float64Array([
    -0.00011747678412476953, 0.00067544940645056933, -0.00039174037337694705, -0.0048703529934515741,
    0.0087460940474057766, 0.013981027917398282, -0.044088253930794755, -0.017369301001807547,
    0.12874742662047847, 0.00047248457391328279, -0.28401554296154691, -0.015829105256349306,
    0.58535468365420673, 0.67563073629728976, 0.31287159091429995, 0.054415842243104008
]);

/** J-UNIWARD stabilization constant σ = 2^-6 (spec §5 Stage 2). */
export const AEGIS_SIGMA = 0.015625;

/** Filter length (16 taps) and footprint extent per axis (8 block + 15 span). */
export const FILTER_LEN = 16;
export const FOOTPRINT_EXTENT = 23;

/** Filter indices into FILTERS: 0 = LPDF, 1 = HPDF. */
const FILTERS = [DB8_LPDF, DB8_HPDF];

/**
 * Subband filter pairs by filter index: LH (HPDF horizontal, LPDF vertical),
 * HL (LPDF horizontal, HPDF vertical), HH (HPDF, HPDF).
 */
const SUBBANDS = [
    { fh: 1, fv: 0 },
    { fh: 0, fv: 1 },
    { fh: 1, fv: 1 }
];

/**
 * Symmetric mirror reflection of index i into [0, n) without repeating the
 * edge pixel: ... 2 1 0 1 2 ... (n-1) (n-2) ... (half-sample symmetric).
 *
 * @param {number} i - Possibly out-of-range index
 * @param {number} n - Axis length
 * @returns {number} Reflected index in 0..n-1
 */
function reflect(i, n) {
    const period = 2 * n;
    const p = ((i % period) + period) % period;
    return p < n ? p : period - 1 - p;
}

/**
 * IDCT basis function φ_r(y, x) for raster mode r = v*8 + u at local block
 * coordinates (y, x): the spatial contribution of a unit coefficient.
 *
 * @param {number} r - Raster mode 0..63
 * @param {number} y - Local row 0..7
 * @param {number} x - Local column 0..7
 * @returns {number}
 */
function idctBasis(r, y, x) {
    const v = r >>> 3;
    const u = r & 7;
    const cu = u === 0 ? 1 / Math.sqrt(2) : 1;
    const cv = v === 0 ? 1 / Math.sqrt(2) : 1;
    return cu * cv * 0.25 * Math.cos(((2 * x + 1) * u * Math.PI) / 16) * Math.cos(((2 * y + 1) * v * Math.PI) / 16);
}

/**
 * 1D derivative contraction for one filter/frequency/offset:
 * Σ_{k: ly = offset-15+k in [0,8)} filter[k] * C[f] * 0.5 * cos((2*ly+1)*f*π/16),
 * stored as an absolute value (rho uses |dW/dc_r|).
 *
 * @param {Float64Array} filter - 16-tap filter
 * @param {number} f - Frequency 0..7
 * @param {number} offset - Footprint offset index 0..22 (offset-15 relative to block origin)
 * @returns {number} Non-negative 1D derivative magnitude
 */
function derivative1D(filter, f, offset) {
    const cf = f === 0 ? 1 / Math.sqrt(2) : 1;
    let acc = 0;
    for (let k = 0; k < FILTER_LEN; k++) {
        const ly = offset - 15 + k;
        if (ly < 0 || ly >= 8) continue;
        acc += filter[k] * cf * 0.5 * Math.cos(((2 * ly + 1) * f * Math.PI) / 16);
    }
    return Math.abs(acc);
}

let cachedDerivatives = null;

/**
 * Precomputes absolute 1D derivative tables once: D[((filt*8 + f)*23 + offset)]
 * for filt ∈ {0: LPDF, 1: HPDF}, f ∈ 0..7, offset ∈ 0..22.
 *
 * @returns {Float64Array} 2 x 8 x 23 derivative magnitudes
 */
export function buildDerivativeTables() {
    if (cachedDerivatives) return cachedDerivatives;
    const D = new Float64Array(2 * 8 * FOOTPRINT_EXTENT);
    for (let filt = 0; filt < 2; filt++) {
        for (let f = 0; f < 8; f++) {
            for (let offset = 0; offset < FOOTPRINT_EXTENT; offset++) {
                D[((filt * 8) + f) * FOOTPRINT_EXTENT + offset] = derivative1D(FILTERS[filt], f, offset);
            }
        }
    }
    cachedDerivatives = D;
    return D;
}

let cachedFootprint = null;

/**
 * Precomputes the naive 2D 23x23 wavelet footprint table once (reference
 * implementation for equivalence testing): entry ((subband*64 + r)*23 + dyIdx)*23 + dxIdx
 * is ∂W/∂c_r at output position (blockY + dyIdx, blockX + dxIdx), where
 * dyIdx/dxIdx ∈ 0..22 correspond to offsets -15..7 from the block origin.
 * computeAegisCosts does NOT use this table (it uses the separable
 * derivative tables); it exists so tests can prove the two agree.
 *
 * @returns {Float64Array} Footprint, 3 x 64 x 23 x 23
 */
export function buildWaveletFootprint() {
    if (cachedFootprint) return cachedFootprint;
    const fp = new Float64Array(3 * 64 * FOOTPRINT_EXTENT * FOOTPRINT_EXTENT);
    const phi = new Float64Array(64 * 64);
    for (let r = 0; r < 64; r++) {
        for (let y = 0; y < 8; y++) {
            for (let x = 0; x < 8; x++) phi[r * 64 + y * 8 + x] = idctBasis(r, y, x);
        }
    }
    for (let sub = 0; sub < 3; sub++) {
        const fh = FILTERS[SUBBANDS[sub].fh];
        const fv = FILTERS[SUBBANDS[sub].fv];
        for (let r = 0; r < 64; r++) {
            for (let dyIdx = 0; dyIdx < FOOTPRINT_EXTENT; dyIdx++) {
                for (let dxIdx = 0; dxIdx < FOOTPRINT_EXTENT; dxIdx++) {
                    const dy = dyIdx - 15;
                    const dx = dxIdx - 15;
                    let acc = 0;
                    for (let ky = 0; ky < FILTER_LEN; ky++) {
                        const ly = dy + ky;
                        if (ly < 0 || ly >= 8) continue;
                        for (let kx = 0; kx < FILTER_LEN; kx++) {
                            const lx = dx + kx;
                            if (lx < 0 || lx >= 8) continue;
                            acc += fv[ky] * fh[kx] * phi[r * 64 + ly * 8 + lx];
                        }
                    }
                    fp[((sub * 64 + r) * FOOTPRINT_EXTENT + dyIdx) * FOOTPRINT_EXTENT + dxIdx] = acc;
                }
            }
        }
    }
    cachedFootprint = fp;
    return fp;
}

/**
 * Computes the three high-pass wavelet planes of a spatial luma plane by
 * separable convolution over half-sample symmetric mirror padding
 * (pad = FILTER_LEN - 1 = 15). Output positions y ∈ [-15, height-1],
 * x ∈ [-15, width-1] are stored in planes of size (height+15) x (width+15)
 * (output index = position + 15).
 *
 * @param {Float64Array} plane - width*height spatial values (0..255 range)
 * @param {number} width - Plane width in pixels
 * @param {number} height - Plane height in pixels
 * @returns {{LH: Float64Array, HL: Float64Array, HH: Float64Array}}
 */
export function computeWaveletPlanes(plane, width, height) {
    if (!(plane instanceof Float64Array) || !Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || plane.length !== width * height) {
        throw new RangeError(`aegis-juniward-fast: plane must be a Float64Array of length width*height (got ${plane ? plane.length : 'null'}, ${width}x${height})`);
    }
    const padW = width + 30;
    const padded = new Float64Array((height + 30) * padW);
    for (let py = 0; py < height + 30; py++) {
        const sy = reflect(py - 15, height);
        for (let px = 0; px < padW; px++) {
            padded[py * padW + px] = plane[sy * width + reflect(px - 15, width)];
        }
    }
    const outW = width + 15;
    const outH = height + 15;
    const planes = { LH: new Float64Array(outH * outW), HL: new Float64Array(outH * outW), HH: new Float64Array(outH * outW) };
    const temp = new Float64Array((height + 30) * outW);
    for (let sub = 0; sub < 3; sub++) {
        const fh = FILTERS[SUBBANDS[sub].fh];
        const fv = FILTERS[SUBBANDS[sub].fv];
        for (let y = 0; y < height + 30; y++) {
            const row = y * padW;
            const tRow = y * outW;
            for (let x = 0; x < outW; x++) {
                let acc = 0;
                for (let kx = 0; kx < FILTER_LEN; kx++) acc += fh[kx] * padded[row + x + kx];
                temp[tRow + x] = acc;
            }
        }
        const out = planes[sub === 0 ? 'LH' : sub === 1 ? 'HL' : 'HH'];
        for (let y = 0; y < outH; y++) {
            const oRow = y * outW;
            for (let x = 0; x < outW; x++) {
                let acc = 0;
                for (let ky = 0; ky < FILTER_LEN; ky++) acc += fv[ky] * temp[(y + ky) * outW + x];
                out[oRow + x] = acc;
            }
        }
    }
    return planes;
}

/**
 * Stage 2: unquantized J-UNIWARD costs and quadratic weights for the active
 * modes of a profile, from the BPOA-stabilized flat DCT grid. Uses the
 * rank-1 separable derivative contraction; zero allocations inside block
 * loops (the T scratch is allocated once here).
 *
 * @param {Float64Array} cGrid - Flat unquantized DCT grid, numBlocks*64
 * @param {number} blocksW - Number of blocks per row
 * @param {number} blocksH - Number of block rows
 * @param {number} [profileId=1] - 0 (FORTRESS) or 1 (VAULT)
 * @returns {[{rho: Float64Array, weights: Float64Array, headroom: Float64Array, extremal: Uint8Array}|null, Error|null]}
 *   rho and weights as Float64Array(numBlocks*64) indexed by raster r;
 *   DC and inactive modes are 0. headroom is Float64Array(numBlocks*2)
 *   ([low, high] spatial headroom per block); extremal is
 *   Uint8Array(numBlocks*2) with (y<<3)|x of the min/max pixel.
 */
export function computeAegisCosts(cGrid, blocksW, blocksH, profileId = 1, options = {}) {
    if (!(cGrid instanceof Float64Array) || !Number.isInteger(blocksW) || !Number.isInteger(blocksH) || blocksW < 1 || blocksH < 1 || cGrid.length !== blocksW * blocksH * 64) {
        return [null, new Error(`aegis-juniward-fast: cGrid must be a Float64Array of length blocksW*blocksH*64 (got ${cGrid ? cGrid.length : 'null'}, ${blocksW}x${blocksH})`)];
    }
    const profile = AEGIS_PROFILES[profileId];
    if (!profile) {
        return [null, new Error(`aegis-juniward-fast: unknown profileId ${profileId} (expected 0 or 1)`)];
    }
    const numBlocks = blocksW * blocksH;
    const width = blocksW * 8;
    const height = blocksH * 8;
    const headroom = new Float64Array(numBlocks * 2); // [low, high] per block
    const extremal = new Uint8Array(numBlocks * 2); // (y<<3)|x of min / max pixel

    // Stage 2.1: reconstruct the spatial luma plane (+128 level shift).
    // Factored so the Stage 1 BPOA decision below can reuse the same
    // reconstruction (one IDCT pass on the common no-BPOA path).
    /** @returns {[Float64Array, null] | [null, Error]} */
    const reconstructPlane = () => {
        const planeOut = new Float64Array(width * height);
        for (let b = 0; b < numBlocks; b++) {
            const block = new Float64Array(64);
            for (let r = 0; r < 64; r++) block[r] = cGrid[(b << 6) | r];
            const [spatial, idctErr] = idct8x8(block);
            if (idctErr) return [null, idctErr];
            const bx = (b % blocksW) * 8;
            const by = Math.floor(b / blocksW) * 8;
            for (let y = 0; y < 8; y++) {
                for (let x = 0; x < 8; x++) planeOut[(by + y) * width + (bx + x)] = spatial[y * 8 + x] + 128;
            }
        }
        return [planeOut, null];
    };
    let plane = /** @type {Float64Array | null} */ (null);
    let planeErr = /** @type {Error | null} */ (null);
    [plane, planeErr] = reconstructPlane();
    if (planeErr || !plane) return [null, planeErr || new Error('aegis-juniward-fast: plane reconstruction failed')];
    // Stage 1 BPOA decision from the already-reconstructed plane (no
    // second IDCT pass unless BPOA actually modifies the grid). Default
    // for direct callers is no BPOA; the encoder passes 'auto'
    // (undefined in its own options) or an explicit boolean.
    if (options.applyBpoa === 'auto' || options.applyBpoa === true) {
        let saturated = 0;
        for (let b = 0; b < numBlocks; b++) {
            const bx = (b % blocksW) * 8;
            const by = Math.floor(b / blocksW) * 8;
            let xMin = Infinity; let xMax = -Infinity;
            for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
                const v = plane[(by + y) * width + (bx + x)];
                if (v < xMin) xMin = v;
                if (v > xMax) xMax = v;
            }
            if (xMin < 6.0 || xMax > 249.0) saturated++;
        }
        const shouldApply = options.applyBpoa === true || (options.applyBpoa === 'auto' && saturated / numBlocks > 0.70);
        if (shouldApply) {
            const [bpoaOk, bpoaErr] = applyBpoa(cGrid, numBlocks, Q_OUT_92_LUMA);
            if (bpoaErr || !bpoaOk) return [null, bpoaErr || new Error('aegis-juniward-fast: BPOA failed')];
            [plane, planeErr] = reconstructPlane();
            if (planeErr || !plane) return [null, planeErr || new Error('aegis-juniward-fast: plane reconstruction failed')];
        }
    }

    // Stage 2.2-2.3: wavelet planes -> spatial predictability xi = 1/(|W| + sigma).
    const planes = computeWaveletPlanes(plane, width, height);
    const xi = [planes.LH, planes.HL, planes.HH].map(w => {
        const out = new Float64Array(w.length);
        for (let i = 0; i < w.length; i++) out[i] = 1 / (Math.abs(w[i]) + AEGIS_SIGMA);
        return out;
    });

    // Stage 2.4: rank-1 separable projection. For each subband, contract the
    // horizontal 1D derivatives against xi rows into T[u][dy], then contract
    // the vertical 1D derivatives against T for each active mode.
    const D = buildDerivativeTables();
    const outW = width + 15;
    const rho = new Float64Array(numBlocks * 64);
    const weights = new Float64Array(numBlocks * 64);
    const T = new Float64Array(8 * FOOTPRINT_EXTENT); // scratch: [u * 23 + dy]
    for (let b = 0; b < numBlocks; b++) {
        const by = Math.floor(b / blocksW) * 8;
        const bx = (b % blocksW) * 8;
        const xiBase = by * outW + bx;
        const rhoBase = b << 6;
        for (let sub = 0; sub < 3; sub++) {
            const { fh, fv } = SUBBANDS[sub];
            const xiPlane = xi[sub];
            const fhBase = fh * 8 * FOOTPRINT_EXTENT;
            for (let u = 0; u < 8; u++) {
                const uBase = fhBase + u * FOOTPRINT_EXTENT;
                const tBase = u * FOOTPRINT_EXTENT;
                for (let dy = 0; dy < FOOTPRINT_EXTENT; dy++) {
                    const xiRow = xiBase + dy * outW;
                    let acc = 0;
                    for (let dx = 0; dx < FOOTPRINT_EXTENT; dx++) {
                        acc += D[uBase + dx] * xiPlane[xiRow + dx];
                    }
                    T[tBase + dy] = acc;
                }
            }
            const fvBase = fv * 8 * FOOTPRINT_EXTENT;
            for (let z = 1; z <= profile.kMax; z++) {
                const r = ZIGZAG_TO_RASTER[z];
                const vBase = fvBase + (r >>> 3) * FOOTPRINT_EXTENT;
                const tBase = (r & 7) * FOOTPRINT_EXTENT;
                let acc = 0;
                for (let dy = 0; dy < FOOTPRINT_EXTENT; dy++) {
                    acc += D[vBase + dy] * T[tBase + dy];
                }
                rho[rhoBase | r] += acc;
            }
        }
        for (let z = 1; z <= profile.kMax; z++) {
            const idx = rhoBase | ZIGZAG_TO_RASTER[z];
            weights[idx] = 1 / (rho[idx] * rho[idx] + 1e-6);
        }
        // Rail-aware costs (deniability): record per-block spatial
        // headroom (low = xMin, high = 255 - xMax) and the extremal
        // pixel positions so Pass B can guard shifts that would push a
        // tight block out of gamut. The symmetric hard rho floor is
        // replaced by a smooth inverse-headroom penalty: rho is scaled
        // by up to 10x as min headroom goes 12 -> 0, keeping most
        // bright/dark blocks usable instead of zeroing their weights.
        let xMin = Infinity;
        let xMax = -Infinity;
        let minPos = 0;
        let maxPos = 0;
        for (let y = 0; y < 8; y++) {
            for (let x = 0; x < 8; x++) {
                const v = plane[(by + y) * width + (bx + x)];
                if (v < xMin) { xMin = v; minPos = (y << 3) | x; }
                if (v > xMax) { xMax = v; maxPos = (y << 3) | x; }
            }
        }
        headroom[b * 2] = xMin;
        headroom[b * 2 + 1] = 255 - xMax;
        extremal[b * 2] = minPos;
        extremal[b * 2 + 1] = maxPos;
        const minHeadroom = Math.min(xMin, 255 - xMax);
        if (minHeadroom < 12.0) {
            const penalty = 1 + 9 * (1 - Math.max(0, minHeadroom) / 12.0);
            for (let z = 1; z <= profile.kMax; z++) {
                const idx = (b << 6) | ZIGZAG_TO_RASTER[z];
                rho[idx] *= penalty;
                weights[idx] = 1 / (rho[idx] * rho[idx] + 1e-6);
            }
        }
    }
    return [{ rho, weights, headroom, extremal }, null];
}
