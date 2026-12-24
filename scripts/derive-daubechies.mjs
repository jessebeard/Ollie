#!/usr/bin/env node
/**
 * derive-daubechies.mjs
 *
 * Zero-dependency ES2022+ derivation of canonical extremal-phase Daubechies
 * wavelet analysis filters (dbN, 2N taps, N vanishing moments) via Bezout's
 * identity and Fejer-Riesz spectral factorization.
 *
 * Uses 200-bit BigInt fixed-point arithmetic (~60 decimal digits) with
 * Aberth-Ehrlich root finding, then rounds each tap once with exact IEEE-754
 * ties-to-even rounding so output matches arbitrary-precision references
 * bit-for-bit (0 ULP error) in float64.
 *
 * Usage:
 *   node derive-daubechies.mjs        # defaults to N = 8 (16-tap db8)
 *   node derive-daubechies.mjs 4      # 8-tap db4
 *   node derive-daubechies.mjs 8      # 16-tap db8 (J-UNIWARD canonical)
 *
 * @module scripts/derive-daubechies
 */
import { pathToFileURL } from 'node:url';

/**
 * @typedef {[bigint, bigint]} FpComplex 200-bit fixed-point complex number.
 */

const BITS = 200n;
const BITS_NUM = 200;
const ONE = 1n << BITS;

// ---------------------------------------------------------------------------
// 200-bit signed BigInt fixed-point & complex arithmetic
// ---------------------------------------------------------------------------

/**
 * Converts a small float (|x| < 32) to 200-bit fixed point.
 * Used only for initial Aberth-Ehrlich circle guesses.
 *
 * @param {number} x - Value to convert
 * @returns {bigint} Fixed-point representation
 */
function fpFromFloat(x) {
    return BigInt(Math.round(x * 281474976710656)) << (BITS - 48n);
}

/**
 * Multiplies two fixed-point values.
 *
 * @param {bigint} a - First operand
 * @param {bigint} b - Second operand
 * @returns {bigint} Product at 200-bit fixed-point scale
 */
function fpMul(a, b) {
    return (a * b) >> BITS;
}

/**
 * Divides two fixed-point values.
 *
 * @param {bigint} a - Numerator
 * @param {bigint} b - Denominator
 * @returns {bigint} Quotient at 200-bit fixed-point scale
 */
function fpDiv(a, b) {
    return (a << BITS) / b;
}

/**
 * Integer square root of a non-negative BigInt (Newton iteration).
 *
 * @param {bigint} n - Value under the root
 * @returns {bigint} floor(sqrt(n))
 */
function bigIntSqrt(n) {
    if (n < 0n) throw new RangeError('Square root of negative BigInt');
    if (n < 2n) return n;
    const bitLen = n.toString(2).length;
    let x = 1n << BigInt((bitLen + 1) >> 1);
    while (true) {
        const y = (x + n / x) >> 1n;
        if (y >= x) return x;
        x = y;
    }
}

/**
 * Square root of a fixed-point value.
 *
 * @param {bigint} a - Fixed-point value
 * @returns {bigint} Fixed-point square root
 */
function fpSqrt(a) {
    return bigIntSqrt(a << BITS);
}

/**
 * Converts a fixed-point value to the nearest float64, ties to even.
 *
 * @param {bigint} x - Fixed-point value
 * @returns {number} IEEE-754 float64
 */
function fpToNumber(x) {
    if (x === 0n) return 0;
    const neg = x < 0n;
    const a = neg ? -x : x;
    const bitLen = a.toString(2).length;
    const shift = bitLen - 53;
    let val;
    if (shift > 0) {
        const s = BigInt(shift);
        let q = a >> s;
        const rem = a & ((1n << s) - 1n);
        const half = 1n << (s - 1n);
        if (rem > half || (rem === half && (q & 1n) === 1n)) {
            q += 1n;
        }
        val = Number(q) * Math.pow(2, shift - BITS_NUM);
    } else {
        val = Number(a) * Math.pow(2, -BITS_NUM);
    }
    return neg ? -val : val;
}

/**
 * Adds two fixed-point complex numbers.
 *
 * @param {FpComplex} a - First operand
 * @param {FpComplex} b - Second operand
 * @returns {FpComplex} Sum
 */
const cAdd = (a, b) => [a[0] + b[0], a[1] + b[1]];

/**
 * Subtracts two fixed-point complex numbers.
 *
 * @param {FpComplex} a - Minuend
 * @param {FpComplex} b - Subtrahend
 * @returns {FpComplex} Difference
 */
const cSub = (a, b) => [a[0] - b[0], a[1] - b[1]];

/**
 * Multiplies two fixed-point complex numbers.
 *
 * @param {FpComplex} a - First operand
 * @param {FpComplex} b - Second operand
 * @returns {FpComplex} Product
 */
const cMul = (a, b) => [
    fpMul(a[0], b[0]) - fpMul(a[1], b[1]),
    fpMul(a[0], b[1]) + fpMul(a[1], b[0])
];

/**
 * Squared magnitude of a fixed-point complex number.
 *
 * @param {FpComplex} a - Value
 * @returns {bigint} |a|^2 at fixed-point scale
 */
const cAbs2 = (a) => fpMul(a[0], a[0]) + fpMul(a[1], a[1]);

/**
 * Divides two fixed-point complex numbers.
 *
 * @param {FpComplex} a - Numerator
 * @param {FpComplex} b - Denominator
 * @returns {FpComplex} Quotient
 */
const cDiv = (a, b) => {
    const d = cAbs2(b);
    return [
        fpDiv(fpMul(a[0], b[0]) + fpMul(a[1], b[1]), d),
        fpDiv(fpMul(a[1], b[0]) - fpMul(a[0], b[1]), d)
    ];
};

// ---------------------------------------------------------------------------
// Exact integer polynomial construction: R(z) = 4^(N-1) z^(N-1) P(y(z))
// ---------------------------------------------------------------------------

/**
 * Exact binomial coefficient C(n, k) as BigInt.
 *
 * @param {number} n - Upper index
 * @param {number} k - Lower index
 * @returns {bigint} Binomial coefficient (0 when out of range)
 */
function binomialBigInt(n, k) {
    if (k < 0 || k > n) return 0n;
    let kk = k > n - k ? n - k : k;
    let res = 1n;
    for (let i = 1; i <= kk; i++) {
        res = (res * BigInt(n - kk + i)) / BigInt(i);
    }
    return res;
}

/**
 * Multiplies two integer polynomials (coefficients in ascending powers).
 *
 * @param {bigint[]} a - First polynomial
 * @param {bigint[]} b - Second polynomial
 * @returns {bigint[]} Product polynomial
 */
function polyMulBigInt(a, b) {
    /** @type {bigint[]} */
    const res = new Array(a.length + b.length - 1).fill(0n);
    for (let i = 0; i < a.length; i++) {
        for (let j = 0; j < b.length; j++) {
            res[i + j] += a[i] * b[j];
        }
    }
    return res;
}

/**
 * Adds two integer polynomials, right-aligning coefficients.
 *
 * @param {bigint[]} a - First polynomial
 * @param {bigint[]} b - Second polynomial
 * @returns {bigint[]} Sum polynomial
 */
function polyAddBigInt(a, b) {
    const n = Math.max(a.length, b.length);
    /** @type {bigint[]} */
    const res = new Array(n).fill(0n);
    const offA = n - a.length;
    const offB = n - b.length;
    for (let i = 0; i < a.length; i++) res[offA + i] += a[i];
    for (let i = 0; i < b.length; i++) res[offB + i] += b[i];
    return res;
}

/**
 * Builds the exact reciprocal integer polynomial R(z) of degree 2N - 2:
 *   P(y) = sum_{k=0}^{N-1} C(N - 1 + k, k) * y^k,  y = -1/4 * (z - 2 + z^-1)
 *   R(z) = 4^(N-1) * z^(N-1) * P(y)
 *
 * @param {number} N - Number of vanishing moments
 * @returns {bigint[]} Polynomial coefficients
 */
function buildReciprocalPoly(N) {
    const base = [-1n, 2n, -1n]; // -z^2 + 2z - 1 = 4 * z * y
    /** @type {bigint[]} */
    let R = [0n];
    /** @type {bigint[]} */
    let pPow = [1n];

    for (let k = 0; k < N; k++) {
        const scale = binomialBigInt(N - 1 + k, k) << BigInt(2 * (N - 1 - k));
        /** @type {bigint[]} */
        const term = new Array(pPow.length + (N - 1 - k)).fill(0n);
        for (let i = 0; i < pPow.length; i++) {
            term[i] = pPow[i] * scale;
        }
        R = polyAddBigInt(R, term);
        pPow = polyMulBigInt(pPow, base);
    }
    return R;
}

// ---------------------------------------------------------------------------
// Aberth-Ehrlich simultaneous root finder (cubic convergence)
// ---------------------------------------------------------------------------

/**
 * Finds all roots of a monic polynomial via the Aberth-Ehrlich method.
 *
 * @param {bigint[]} monicCoeffs - Monic polynomial coefficients (ascending powers)
 * @param {number} [maxIter=250] - Maximum iterations
 * @returns {{roots: FpComplex[], iterations: number}} Roots and iterations used
 */
function findRootsAberthEhrlich(monicCoeffs, maxIter = 250) {
    const d = monicCoeffs.length - 1;
    if (d === 0) return { roots: [], iterations: 0 };

    /** @type {bigint[]} */
    const deriv = new Array(d);
    for (let i = 0; i < d; i++) {
        deriv[i] = monicCoeffs[i] * BigInt(d - i);
    }

    // Asymmetric initial circle avoids root-pair symmetry traps
    /** @type {FpComplex[]} */
    const roots = new Array(d);
    for (let j = 0; j < d; j++) {
        const angle = (2 * Math.PI * j) / d + 0.1234567;
        const radius = 1.3 + 0.1 * ((j % 3) - 1);
        roots[j] = [
            fpFromFloat(radius * Math.cos(angle)),
            fpFromFloat(radius * Math.sin(angle))
        ];
    }

    const tol = 1n << 15n; // 2^-185 (~55 decimal digits)

    for (let iter = 1; iter <= maxIter; iter++) {
        let maxStep = 0n;
        for (let j = 0; j < d; j++) {
            const z = roots[j];

            // Horner evaluation for f(z) and f'(z)
            /** @type {FpComplex} */
            let fz = [monicCoeffs[0], 0n];
            /** @type {FpComplex} */
            let dfz = [deriv[0], 0n];
            for (let i = 1; i < d; i++) {
                fz = cAdd(cMul(fz, z), [monicCoeffs[i], 0n]);
                dfz = cAdd(cMul(dfz, z), [deriv[i], 0n]);
            }
            fz = cAdd(cMul(fz, z), [monicCoeffs[d], 0n]);

            const w = cDiv(fz, dfz);
            /** @type {FpComplex} */
            let sum = [0n, 0n];
            for (let k = 0; k < d; k++) {
                if (k === j) continue;
                sum = cAdd(sum, cDiv([ONE, 0n], cSub(z, roots[k])));
            }

            const denom = cSub([ONE, 0n], cMul(w, sum));
            const step = cDiv(w, denom);
            roots[j] = cSub(z, step);

            const stepRe = step[0] < 0n ? -step[0] : step[0];
            const stepIm = step[1] < 0n ? -step[1] : step[1];
            const m = stepRe > stepIm ? stepRe : stepIm;
            if (m > maxStep) maxStep = m;
        }

        if (maxStep < tol) {
            return { roots, iterations: iter };
        }
    }

    throw new Error(`Aberth-Ehrlich did not converge within ${maxIter} iterations`);
}

// ---------------------------------------------------------------------------
// Public derivation API
// ---------------------------------------------------------------------------

/**
 * Derives canonical extremal-phase Daubechies dbN filters (2N taps).
 *
 * Conventions match MATLAB / PyWavelets / Holub & Fridrich J-UNIWARD:
 *   - scaling: minimum-phase synthesis low-pass filter h[0..2N-1]
 *   - lpdf:    analysis low-pass filter,  lpdf[n] = h[2N - 1 - n]
 *   - hpdf:    analysis high-pass filter, hpdf[n] = (-1)^(n + 1) * h[n]
 *              (QMF identity: lpdf[n] = (-1)^n * hpdf[2N - 1 - n])
 *
 * @param {number} [N=8] - Number of vanishing moments (filter length 2N)
 * @returns {{N: number, taps: number, scaling: Float64Array, lpdf: Float64Array, hpdf: Float64Array, iterations: number, maxImag: number, checks: ReturnType<typeof verifyInvariants>}}
 */
export function deriveDaubechies(N = 8) {
    if (!Number.isInteger(N) || N < 1) {
        throw new RangeError(`N must be a positive integer, got ${N}`);
    }

    const R = buildReciprocalPoly(N);
    const lead = R[0];
    /** @type {bigint[]} */
    const monic = R.map((c) => (c << BITS) / lead);

    const { roots, iterations } = findRootsAberthEhrlich(monic);

    // Extremal-phase factorization: select all N - 1 roots strictly inside |z| < 1
    const innerRoots = roots.filter((r) => cAbs2(r) < ONE);
    if (innerRoots.length !== N - 1) {
        throw new Error(
            `Expected ${N - 1} roots inside unit circle, found ${innerRoots.length}`
        );
    }

    // Expand H(z) = (z + 1)^N * prod_{|r| < 1} (z - r)
    /** @type {FpComplex[]} */
    let poly = [[ONE, 0n]];
    for (let i = 0; i < N; i++) {
        /** @type {FpComplex[]} */
        const next = Array.from({ length: poly.length + 1 }, () => [0n, 0n]);
        for (let j = 0; j < poly.length; j++) {
            next[j] = cAdd(next[j], poly[j]);
            next[j + 1] = cAdd(next[j + 1], poly[j]);
        }
        poly = next;
    }
    for (const r of innerRoots) {
        /** @type {FpComplex[]} */
        const next = Array.from({ length: poly.length + 1 }, () => [0n, 0n]);
        for (let j = 0; j < poly.length; j++) {
            next[j] = cAdd(next[j], poly[j]);
            next[j + 1] = cSub(next[j + 1], cMul(poly[j], r));
        }
        poly = next;
    }

    let maxImagFp = 0n;
    for (const c of poly) {
        const im = c[1] < 0n ? -c[1] : c[1];
        if (im > maxImagFp) maxImagFp = im;
    }

    /** @type {bigint[]} */
    const hRaw = poly.map((c) => c[0]);
    let norm2 = 0n;
    for (const x of hRaw) norm2 += fpMul(x, x);
    const norm = fpSqrt(norm2);

    let h = hRaw.map((x) => fpDiv(x, norm));
    let hSum = 0n;
    for (const x of h) hSum += x;
    if (hSum < 0n) h = h.map((x) => -x);

    const taps = 2 * N;
    const scaling = new Float64Array(taps);
    const lpdf = new Float64Array(taps);
    const hpdf = new Float64Array(taps);

    for (let n = 0; n < taps; n++) {
        scaling[n] = fpToNumber(h[n]);
        lpdf[n] = fpToNumber(h[taps - 1 - n]);
        hpdf[n] = fpToNumber((n & 1) === 0 ? -h[n] : h[n]);
    }

    const checks = verifyInvariants(lpdf, hpdf, N);

    return {
        N,
        taps,
        scaling,
        lpdf,
        hpdf,
        iterations,
        maxImag: fpToNumber(maxImagFp),
        checks
    };
}

/**
 * Verifies the filter invariants in float64: DC gain, unit energies,
 * even-shift orthogonality, QMF relation, and vanishing moments.
 *
 * @param {Float64Array} lpdf - Analysis low-pass filter
 * @param {Float64Array} hpdf - Analysis high-pass filter
 * @param {number} N - Number of vanishing moments
 * @returns {{dcGainErr: number, lpdfEnergyErr: number, hpdfEnergyErr: number, maxOrthoErr: number, maxQmfErr: number, maxVanishingMomentErr: number}}
 */
export function verifyInvariants(lpdf, hpdf, N) {
    const taps = 2 * N;
    let sumL = 0;
    let energyL = 0;
    let energyH = 0;
    let maxQmfErr = 0;

    for (let n = 0; n < taps; n++) {
        sumL += lpdf[n];
        energyL += lpdf[n] * lpdf[n];
        energyH += hpdf[n] * hpdf[n];
        const qmf = (n & 1 ? -1 : 1) * hpdf[taps - 1 - n];
        maxQmfErr = Math.max(maxQmfErr, Math.abs(lpdf[n] - qmf));
    }

    let maxOrthoErr = 0;
    for (let m = 1; m < N; m++) {
        let dot = 0;
        for (let n = 0; n < taps - 2 * m; n++) {
            dot += lpdf[n] * lpdf[n + 2 * m];
        }
        maxOrthoErr = Math.max(maxOrthoErr, Math.abs(dot));
    }

    let maxVanishingMomentErr = 0;
    for (let k = 0; k < N; k++) {
        let moment = 0;
        for (let n = 0; n < taps; n++) {
            moment += hpdf[n] * Math.pow(n, k);
        }
        maxVanishingMomentErr = Math.max(maxVanishingMomentErr, Math.abs(moment));
    }

    return {
        dcGainErr: Math.abs(sumL - Math.SQRT2),
        lpdfEnergyErr: Math.abs(energyL - 1),
        hpdfEnergyErr: Math.abs(energyH - 1),
        maxOrthoErr,
        maxQmfErr,
        maxVanishingMomentErr
    };
}

// ---------------------------------------------------------------------------
// CLI output
// ---------------------------------------------------------------------------

/**
 * Formats a float64 array as indented, 4-per-row literal lines.
 *
 * @param {Float64Array} arr - Values to format
 * @param {number} [cols=4] - Values per line
 * @returns {string} Formatted lines
 */
function formatArray(arr, cols = 4) {
    const lines = [];
    for (let i = 0; i < arr.length; i += cols) {
        const slice = Array.from(arr.slice(i, i + cols), (v) => String(v));
        lines.push('  ' + slice.join(', ') + ',');
    }
    return lines.join('\n');
}

/**
 * CLI entry point: derives dbN for argv[2] (default 8) and prints
 * JS and Rust constant tables to stdout.
 */
function main() {
    const arg = process.argv[2];
    const N = arg ? Number.parseInt(arg, 10) : 8;
    const res = deriveDaubechies(N);

    console.log(
        `// Daubechies db${res.N} (${res.taps}-tap, extremal phase) — converged in ${res.iterations} iterations`
    );
    console.log(`// max |Im(H)| before projection : ${res.maxImag.toExponential(3)}`);
    console.log(`// |sum(lpdf) - sqrt(2)|         : ${res.checks.dcGainErr.toExponential(3)}`);
    console.log(`// |sum(lpdf^2) - 1|             : ${res.checks.lpdfEnergyErr.toExponential(3)}`);
    console.log(`// max even-shift ortho error    : ${res.checks.maxOrthoErr.toExponential(3)}`);
    console.log(`// max QMF relation error        : ${res.checks.maxQmfErr.toExponential(3)}`);
    console.log(
        `// max vanishing moment (0..${res.N - 1})   : ${res.checks.maxVanishingMomentErr.toExponential(3)}`
    );
    console.log('');
    console.log(`export const DB${res.N}_HPDF = new Float64Array([`);
    console.log(formatArray(res.hpdf));
    console.log(']);\n');
    console.log(`export const DB${res.N}_LPDF = new Float64Array([`);
    console.log(formatArray(res.lpdf));
    console.log(']);\n');
    console.log(`// Rust equivalent:`);
    console.log(`// pub const DB${res.N}_HPDF: [f64; ${res.taps}] = [`);
    for (const line of formatArray(res.hpdf).split('\n')) console.log(`// ${line}`);
    console.log(`// ];`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main();
}
