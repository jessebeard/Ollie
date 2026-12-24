/**
 * AEGIS-DCT unchunked 8-state Log-MAP Turbo code (spec §6 soft-decision
 * upgrade). One codeword per payload shard: systematic bits, two punctured
 * parity streams, and 3-step trellis tails for both constituent RSC
 * encoders (G0 = 0o13, G1 = 0o15). Exact integer coded-length formula:
 * FORTRESS rate 31/50, VAULT rate 37/50. Decoding is full Log-MAP BCJR
 * with 8 iterations over Float64 buffers.
 *
 * @module information-theory/steganography/aegis-turbo
 */

const ITERATIONS = 8;
const TAIL_STEPS = 3;
const MASK64 = 0xFFFFFFFFFFFFFFFFn;
const PRNG_MULTIPLIER = 2685821657736338717n;
const PRNG_SEED_BASE = 0x9E3779B97F4A7C15n;

const interleaverCache = new Map();

/**
 * Exact integer coded-length parameters for a K-bit payload.
 *
 * @param {number} K - Information bits (ciphertextLen * 8)
 * @param {number} profileId - 0 = FORTRESS (31/50), 1 = VAULT (37/50)
 * @returns {[{P1: number, P2: number, P_total: number, N_coded: number}, null] | [null, Error]}
 */
export function turboCodedLength(K, profileId) {
    if (!Number.isInteger(K) || K < 128) {
        return [null, new Error(`aegis-turbo: K must be an integer >= 128, got ${K}`)];
    }
    if (profileId !== 0 && profileId !== 1) {
        return [null, new Error(`aegis-turbo: profileId must be 0 or 1, got ${profileId}`)];
    }
    const num = 50;
    const den = profileId === 0 ? 31 : 37;
    const rawTarget = Math.floor((K * num + den - 1) / den);
    const P_total = Math.min(2 * K, Math.max(2, rawTarget - K - 12));
    const P1 = P_total >>> 1;
    const P2 = P_total - P1;
    return [{ P1, P2, P_total, N_coded: K + P1 + P2 + 12 }, null];
}

/**
 * Deterministic u64 xorshift64* PRNG (BigInt, masked to 64 bits).
 *
 * @param {bigint} seed - Initial state
 * @returns {() => bigint} Next-value function
 */
function createXorshift64Star(seed) {
    let state = seed & MASK64;
    if (state === 0n) state = PRNG_SEED_BASE;
    return () => {
        state ^= state >> 12n;
        state ^= (state << 25n) & MASK64;
        state ^= state >> 27n;
        state &= MASK64;
        return (state * PRNG_MULTIPLIER) & MASK64;
    };
}

/**
 * Pruned-QPP interleaver pi[0..K-1] (a bijection for every K >= 16).
 * QPP over M = 1 << max(4, 32 - clz32(K - 1)) with f1 odd,
 * f2 = M >>> 2: y = (f1 * x + ((x & 1) * f2)) & mask, keeping y < K.
 * O(K), zero RNG, zero fallback, trivial 1:1 Rust port.
 *
 * @param {number} K - Information bits
 * @returns {[Uint32Array, null] | [null, Error]}
 */
export function buildTurboInterleaver(K) {
    if (!Number.isInteger(K) || K < 16) {
        return [null, new Error('aegis-turbo: K must be an integer >= 16 for the Pruned-QPP interleaver, got ' + K)];
    }
    const cached = interleaverCache.get(K);
    if (cached) return [cached, null];
    const M = 1 << Math.max(4, 32 - Math.clz32(K - 1));
    const mask = M - 1;
    const f1 = (Math.floor(Math.sqrt(2 * M)) | 1) & mask;
    const f2 = M >>> 2;
    const pi = new Uint32Array(K);
    let count = 0;
    for (let x = 0; x < M; x++) {
        const y = (Math.imul(f1, x) + ((x & 1) * f2)) & mask;
        if (y < K) pi[count++] = y;
    }
    if (count !== K) {
        return [null, new Error('aegis-turbo: Pruned-QPP construction produced ' + count + ' entries for K=' + K)];
    }
    interleaverCache.set(K, pi);
    return [pi, null];
}

/**
 * Staggered puncturing masks (length K): keep1/keep2 have exactly P1/P2
 * ones at distinct positions.
 *
 * @param {number} K - Information bits
 * @param {number} P1 - Kept parity-1 count
 * @param {number} P2 - Kept parity-2 count
 * @returns {{keep1: Uint8Array, keep2: Uint8Array}}
 */
function puncturingMasks(K, P1, P2) {
    const keep1 = new Uint8Array(K);
    const keep2 = new Uint8Array(K);
    for (let j = 0; j < P1; j++) keep1[Math.floor((j * K) / P1)] = 1;
    for (let j = 0; j < P2; j++) keep2[Math.floor((j * K + (K >>> 1)) / P2) % K] = 1;
    return { keep1, keep2 };
}

/**
 * Runs one 8-state RSC encoder over `inputs` (length K info bits) and
 * returns { parity, tailSys, tailPar }.
 *
 * @param {Uint8Array} inputs - K info bits
 * @returns {{parity: Uint8Array, tailSys: Uint8Array, tailPar: Uint8Array}}
 */
function runRscEncoder(inputs) {
    const K = inputs.length;
    const parity = new Uint8Array(K);
    const tailSys = new Uint8Array(TAIL_STEPS);
    const tailPar = new Uint8Array(TAIL_STEPS);
    let state = 0;
    for (let k = 0; k < K; k++) {
        const s0 = (state >>> 2) & 1;
        const s1 = (state >>> 1) & 1;
        const s2 = state & 1;
        const u = inputs[k] & 1;
        const fb = u ^ s1 ^ s2;
        parity[k] = fb ^ s0 ^ s2;
        state = (fb << 2) | (s0 << 1) | s1;
    }
    for (let t = 0; t < TAIL_STEPS; t++) {
        const s0 = (state >>> 2) & 1;
        const s1 = (state >>> 1) & 1;
        const s2 = state & 1;
        const u = s1 ^ s2; // forces fb = 0
        tailSys[t] = u;
        tailPar[t] = (u ^ s1 ^ s2) ^ s0 ^ s2;
        state = ((u ^ s1 ^ s2) << 2) | (s0 << 1) | s1;
    }
    return { parity, tailSys, tailPar };
}

/**
 * Turbo-encodes K information bits into N_coded stream bits:
 * [u | kept p1 | kept p2 | tail1 (sys/par interleaved) | tail2].
 *
 * @param {Uint8Array|Array<number>} dataBits - K bits (0/1)
 * @param {number} profileId - 0 = FORTRESS, 1 = VAULT
 * @returns {[Uint8Array, null] | [null, Error]} N_coded coded bits
 */
export function encodeTurbo(dataBits, profileId) {
    if (!dataBits || typeof dataBits.length !== 'number') {
        return [null, new Error('aegis-turbo: dataBits must be an array of bits')];
    }
    const K = dataBits.length;
    const [lengths, lenErr] = turboCodedLength(K, profileId);
    if (lenErr || !lengths) return [null, lenErr];
    for (let i = 0; i < K; i++) {
        if (dataBits[i] !== 0 && dataBits[i] !== 1) {
            return [null, new Error(`aegis-turbo: dataBits[${i}] must be 0 or 1, got ${dataBits[i]}`)];
        }
    }
    const bits = Uint8Array.from(dataBits);
    const [pi, piErr] = buildTurboInterleaver(K);
    if (piErr || !pi) return [null, piErr];
    const interleaved = new Uint8Array(K);
    for (let j = 0; j < K; j++) interleaved[j] = bits[pi[j]] & 1;
    const enc1 = runRscEncoder(bits);
    const enc2 = runRscEncoder(interleaved);
    const { keep1, keep2 } = puncturingMasks(K, lengths.P1, lengths.P2);
    const out = new Uint8Array(lengths.N_coded);
    let pos = 0;
    for (let i = 0; i < K; i++) out[pos++] = bits[i] & 1;
    for (let i = 0; i < K; i++) if (keep1[i]) out[pos++] = enc1.parity[i];
    for (let i = 0; i < K; i++) if (keep2[i]) out[pos++] = enc2.parity[i];
    for (let t = 0; t < TAIL_STEPS; t++) { out[pos++] = enc1.tailSys[t]; out[pos++] = enc1.tailPar[t]; }
    for (let t = 0; t < TAIL_STEPS; t++) { out[pos++] = enc2.tailSys[t]; out[pos++] = enc2.tailPar[t]; }
    if (pos !== lengths.N_coded) return [null, new Error(`aegis-turbo: internal length mismatch (${pos} != ${lengths.N_coded})`)];
    return [out, null];
}

/**
 * maxStar(a, b) = max(a, b) + log(1 + exp(-|a-b|)) (0 when |a-b| > 12),
 * -Infinity-aware.
 *
 * @param {number} a - First value
 * @param {number} b - Second value
 * @returns {number} Log-sum-exp of a and b
 */
export function maxStar(a, b) {
    if (a === -Infinity) return b;
    if (b === -Infinity) return a;
    const m = Math.max(a, b);
    const d = Math.abs(a - b);
    return m + (d > 12.0 ? 0.0 : Math.log1p(Math.exp(-d)));
}

/**
 * Transition table for the 8-state RSC: for each state s and input u,
 * [nextState, parity]. Precomputed once.
 */
const TRANSITIONS = (() => {
    /** @type {Array<[number, number]>} */
    const table = new Array(8 * 2);
    for (let s = 0; s < 8; s++) {
        const s0 = (s >>> 2) & 1;
        const s1 = (s >>> 1) & 1;
        const s2 = s & 1;
        for (let u = 0; u < 2; u++) {
            const fb = u ^ s1 ^ s2;
            table[s * 2 + u] = [(fb << 2) | (s0 << 1) | s1, fb ^ s0 ^ s2];
        }
    }
    return table;
})();

/**
 * One Log-MAP BCJR pass over a constituent encoder. `sysLlrs`/`parLlrs`
 * have length K + TAIL_STEPS (tail steps included); `apriori` has length K
 * (info bits only). Returns extrinsic LLRs for the K info bits.
 *
 * @param {Float64Array} sysLlrs - Systematic LLRs (info + tail)
 * @param {Float64Array} parLlrs - Parity LLRs (info + tail; punctured = 0)
 * @param {Float64Array} apriori - A priori LLRs for info bits
 * @param {number} K - Information bits
 * @param {Float64Array} alpha - Reusable (K+TAIL_STEPS+1) x 8 buffer
 * @param {Float64Array} beta - Reusable (K+TAIL_STEPS+1) x 8 buffer
 * @returns {Float64Array<ArrayBuffer>} Extrinsic LLRs (length K)
 */
function bcjrPass(sysLlrs, parLlrs, apriori, K, alpha, beta) {
    const steps = K + TAIL_STEPS;
    // Forward recursion.
    alpha.fill(-Infinity);
    alpha[0] = 0;
    for (let k = 0; k < steps; k++) {
        const isTail = k >= K;
        let maxAlpha = -Infinity;
        for (let s = 0; s < 8; s++) {
            for (let u = 0; u < 2; u++) {
                if (isTail && u !== (((s >>> 1) & 1) ^ (s & 1))) continue; // forced tail input
                const [nextState, parity] = TRANSITIONS[s * 2 + u];
                const branch = 0.5 * ((1 - 2 * u) * sysLlrs[k] + (1 - 2 * parity) * parLlrs[k])
                    + (isTail ? 0 : 0.5 * (1 - 2 * u) * apriori[k]);
                const value = alpha[k * 8 + s] + branch;
                alpha[(k + 1) * 8 + nextState] = maxStar(alpha[(k + 1) * 8 + nextState], value);
                if (value > maxAlpha) maxAlpha = value;
            }
        }
        for (let s = 0; s < 8; s++) alpha[(k + 1) * 8 + s] -= maxAlpha;
    }
    // Backward recursion.
    beta.fill(-Infinity);
    beta[steps * 8 + 0] = 0;
    for (let k = steps - 1; k >= 0; k--) {
        const isTail = k >= K;
        let maxBeta = -Infinity;
        for (let s = 0; s < 8; s++) {
            let acc = -Infinity;
            for (let u = 0; u < 2; u++) {
                if (isTail && u !== (((s >>> 1) & 1) ^ (s & 1))) continue;
                const [nextState, parity] = TRANSITIONS[s * 2 + u];
                const branch = 0.5 * ((1 - 2 * u) * sysLlrs[k] + (1 - 2 * parity) * parLlrs[k])
                    + (isTail ? 0 : 0.5 * (1 - 2 * u) * apriori[k]);
                acc = maxStar(acc, branch + beta[(k + 1) * 8 + nextState]);
            }
            beta[k * 8 + s] = acc;
            if (acc > maxBeta) maxBeta = acc;
        }
        for (let s = 0; s < 8; s++) beta[k * 8 + s] -= maxBeta;
    }
    // Extrinsic LLRs: sum over transitions grouped by u, excluding the
    // systematic term (and a priori is included via branch minus sys).
    /** @type {Float64Array<ArrayBuffer>} */
    const extrinsic = new Float64Array(K);
    for (let k = 0; k < K; k++) {
        let sum0 = -Infinity;
        let sum1 = -Infinity;
        for (let s = 0; s < 8; s++) {
            for (let u = 0; u < 2; u++) {
                const [nextState, parity] = TRANSITIONS[s * 2 + u];
                const branch = 0.5 * ((1 - 2 * parity) * parLlrs[k]) + 0.5 * (1 - 2 * u) * apriori[k];
                const value = alpha[k * 8 + s] + branch + beta[(k + 1) * 8 + nextState];
                if (u === 0) sum0 = maxStar(sum0, value); else sum1 = maxStar(sum1, value);
            }
        }
        extrinsic[k] = sum0 - sum1;
    }
    return extrinsic;
}

/**
 * Decodes one Turbo codeword from channel LLRs in stream order
 * [sys | kept p1 | kept p2 | tail1 | tail2].
 *
 * @param {Float64Array|Array<number>} codedLlrs - N_coded channel LLRs (positive favors bit 0)
 * @param {number} K - Information bits
 * @param {number} profileId - 0 = FORTRESS, 1 = VAULT
 * @returns {[Uint8Array, null] | [null, Error]} Decoded K bits
 */
export function decodeTurbo(codedLlrs, K, profileId, options = {}) {
    const [lengths, lenErr] = turboCodedLength(K, profileId);
    if (lenErr || !lengths) return [null, lenErr];
    if (!codedLlrs || typeof codedLlrs.length !== 'number' || codedLlrs.length !== lengths.N_coded) {
        return [null, new Error(`aegis-turbo: codedLlrs must have length ${lengths.N_coded} for K=${K}`)];
    }
    const llrs = new Float64Array(lengths.N_coded);
    for (let i = 0; i < lengths.N_coded; i++) {
        if (typeof codedLlrs[i] !== 'number' || !Number.isFinite(codedLlrs[i])) {
            return [null, new Error(`aegis-turbo: codedLlrs[${i}] must be a finite number`)];
        }
        llrs[i] = codedLlrs[i];
    }
    const [pi, piErr] = buildTurboInterleaver(K);
    if (piErr || !pi) return [null, piErr];
    const piInverse = new Uint32Array(K);
    for (let j = 0; j < K; j++) piInverse[pi[j]] = j;
    const { keep1, keep2 } = puncturingMasks(K, lengths.P1, lengths.P2);
    const tailOffset = K + lengths.P1 + lengths.P2;
    const sys1 = new Float64Array(K + TAIL_STEPS);
    const par1 = new Float64Array(K + TAIL_STEPS);
    const sys2 = new Float64Array(K + TAIL_STEPS);
    const par2 = new Float64Array(K + TAIL_STEPS);
    sys1.set(llrs.subarray(0, K));
    sys2.set(llrs.subarray(0, K));
    // Rebuild encoder-2 systematic LLRs from the interleaved order.
    for (let j = 0; j < K; j++) sys2[j] = sys1[pi[j]];
    let pos = K;
    for (let i = 0; i < K; i++) if (keep1[i]) par1[i] = llrs[pos++];
    // p2 stream bits are in ascending interleaved-position order (encoder layout).
    for (let i = 0; i < K; i++) if (keep2[i]) par2[i] = llrs[pos++];
    for (let t = 0; t < TAIL_STEPS; t++) {
        sys1[K + t] = llrs[tailOffset + 2 * t];
        par1[K + t] = llrs[tailOffset + 2 * t + 1];
        sys2[K + t] = llrs[tailOffset + 6 + 2 * t];
        par2[K + t] = llrs[tailOffset + 6 + 2 * t + 1];
    }
    const steps = K + TAIL_STEPS;
    const alpha = new Float64Array((steps + 1) * 8);
    const beta = new Float64Array((steps + 1) * 8);
    const la1 = new Float64Array(K);
    const la2 = new Float64Array(K);
    let le1 = new Float64Array(K);
    // Early exit: after iteration 3, stop when the posterior hard
    // decisions are identical to the previous iteration and every
    // posterior magnitude is >= 4.0 (clean convergence). Harsh
    // channels (QF 58-60) typically run all ITERATIONS.
    let prevHard = null;
    for (let iter = 0; iter < ITERATIONS; iter++) {
        le1 = bcjrPass(sys1, par1, la1, K, alpha, beta);
        for (let j = 0; j < K; j++) la2[j] = le1[pi[j]];
        const le2 = bcjrPass(sys2, par2, la2, K, alpha, beta);
        for (let i = 0; i < K; i++) la1[i] = le2[piInverse[i]];
        if (options.earlyExit !== false && iter >= 3) {
            let minAbs = Infinity;
            let same = true;
            for (let i = 0; i < K; i++) {
                const post = sys1[i] + la1[i] + le1[i];
                const hard = post < 0 ? 1 : 0;
                if (Math.abs(post) < minAbs) minAbs = Math.abs(post);
                if (prevHard && prevHard[i] !== hard) same = false;
            }
            if (prevHard && same && minAbs >= 4.0) break;
            prevHard = new Uint8Array(K);
            for (let i = 0; i < K; i++) prevHard[i] = sys1[i] + la1[i] + le1[i] < 0 ? 1 : 0;
        }
    }
    const out = new Uint8Array(K);
    for (let i = 0; i < K; i++) {
        const posterior = sys1[i] + la1[i] + le1[i];
        out[i] = posterior < 0 ? 1 : 0;
    }
    return [out, null];
}

export { ITERATIONS as TURBO_ITERATIONS, TAIL_STEPS as TURBO_TAIL_STEPS };
