/**
 * AEGIS-DCT lattice projection helpers (spec §5 Stage 4).
 *
 * The nearest-lattice target and the oblique minimum-distortion coordinate
 * shift. The shift's identity guarantee is what makes extraction
 * weight-independent: sum_i (delta_i * u_i) = dp * sum(wTilde_i) = dp,
 * so the receiver needs zero knowledge of wTilde.
 *
 * @module information-theory/steganography/aegis-lattice
 */
import { roundNearestEven } from '../../utils/aegis-math.js';

/**
 * Nearest lattice target for projection p given offset d_m and step delta:
 * delta * roundNearestEven((p - d_m) / delta) + d_m.
 *
 * @param {number} p - Current projection
 * @param {number} d_m - Bit offset (dither + m * delta/2)
 * @param {number} delta - Step size
 * @returns {number} Lattice point pStar
 */
export function latticeTarget(p, d_m, delta) {
    return delta * roundNearestEven((p - d_m) / delta) + d_m;
}

/**
 * Numerically stable log-sum-exp over exactly three terms.
 *
 * @param {number} a - First term
 * @param {number} b - Second term
 * @param {number} c - Third term
 * @returns {number} log(exp(a) + exp(b) + exp(c))
 */
export function logSumExp(a, b, c) {
    const m = Math.max(a, b, c);
    if (!Number.isFinite(m)) return m;
    return m + Math.log(Math.exp(a - m) + Math.exp(b - m) + Math.exp(c - m));
}

/**
 * Soft log-likelihood ratio for one lattice bit (spec §6 soft-decision
 * upgrade): positive favors bit 0, negative favors bit 1.
 *
 * Channel noise sigma is estimated from the received JPEG DQT entry:
 * sigma = sqrt(qRx^2 / 12 + 0.35^2). The residual is wrapped into
 * [-delta/2, +delta/2] and both hypotheses are evaluated as wrapped
 * Gaussians in the log domain (3-term logSumExp over k in {-1, 0, +1}),
 * so high-QF / noiseless JPEGs (small qRx) never underflow to NaN.
 *
 * @param {number} pHat - Received projection
 * @param {number} d0 - Bit-0 lattice offset (dither)
 * @param {number} delta - Lattice step size
 * @param {number} qRx - Received JPEG quantization step for this mode
 * @returns {number} LLR clamped to [-30, +30]
 */
export function computeLatticeLlr(pHat, d0, delta, qRx) {
    if (typeof pHat !== 'number' || !Number.isFinite(pHat) || typeof d0 !== 'number' || !Number.isFinite(d0)) {
        throw new RangeError(`computeLatticeLlr: pHat and d0 must be finite numbers (got ${pHat}, ${d0})`);
    }
    if (typeof delta !== 'number' || !Number.isFinite(delta) || delta <= 0) {
        throw new RangeError(`computeLatticeLlr: delta must be a positive finite number, got ${delta}`);
    }
    if (typeof qRx !== 'number' || !Number.isFinite(qRx) || qRx <= 0) {
        throw new RangeError(`computeLatticeLlr: qRx must be a positive finite number, got ${qRx}`);
    }
    const sigma = Math.sqrt((qRx * qRx) / 12.0 + 0.35 * 0.35);
    const y = (pHat - d0) - delta * roundNearestEven((pHat - d0) / delta);
    const lp0 = logSumExp(
        -0.5 * ((y + delta) / sigma) ** 2,
        -0.5 * (y / sigma) ** 2,
        -0.5 * ((y - delta) / sigma) ** 2
    );
    const lp1 = logSumExp(
        -0.5 * ((y - -0.5 * delta) / sigma) ** 2,
        -0.5 * ((y - 0.5 * delta) / sigma) ** 2,
        -0.5 * ((y - 1.5 * delta) / sigma) ** 2
    );
    return Math.max(-30.0, Math.min(30.0, lp0 - lp1));
}

/**
 * Oblique minimum-distortion coordinate shift for an 8-tuple:
 * delta_i = dp * sqrt(8) * s_i * wTilde_i.
 *
 * @param {number} dp - Required projection shift (pStar - p)
 * @param {Float64Array|number[]} signs - 8 bipolar signs in {-1, +1}
 * @param {Float64Array|number[]} wTilde - 8 normalized, capped weights (sum 1)
 * @returns {Float64Array} 8 coordinate shifts
 */
export function obliqueShift(dp, signs, wTilde) {
    if (!signs || signs.length !== 8 || !wTilde || wTilde.length !== 8) {
        throw new RangeError('obliqueShift: signs and wTilde must both have length 8');
    }
    if (typeof dp !== 'number' || !Number.isFinite(dp)) {
        throw new RangeError(`obliqueShift: dp must be a finite number, got ${dp}`);
    }
    const sqrt8 = Math.sqrt(8.0);
    const out = new Float64Array(8);
    for (let i = 0; i < 8; i++) {
        if (signs[i] !== 1.0 && signs[i] !== -1.0) {
            throw new RangeError(`obliqueShift: signs[${i}] must be +1.0 or -1.0, got ${signs[i]}`);
        }
        if (typeof wTilde[i] !== 'number' || !Number.isFinite(wTilde[i]) || wTilde[i] < 0) {
            throw new RangeError(`obliqueShift: wTilde[${i}] must be a finite non-negative number`);
        }
        out[i] = dp * sqrt8 * signs[i] * wTilde[i];
    }
    return out;
}
