/**
 * AEGIS-DCT Stage 4 encoder (spec §5 Pass A + Pass B) + Stage 5 polish.
 *
 * Embeds a plaintext shard into a BPOA-stabilized flat Float64Array DCT
 * grid (modified in place) using the Stage 3 tuples and Stage 2 costs:
 *   - Pass A: bootstrap header as 512 Polar-coded bits (L=4, mode z=1,
 *     gamma_boot = 2.25) on the reserved bootBlocks, uniform shift.
 *   - Pass B: Turbo-coded payload bits (channel-bit-interleaved via a
 *     Feistel permutation) sequentially over modes z=1..K_max (L=8),
 *     oblique minimum-distortion coordinate shift with capped weights,
 *     and inter-pass quantization-only sync after every pass.
 *   - Stage 5: lookahead polish (see aegis-polish.js), then final
 *     Q_OUT_92 quantization.
 *
 * Stage 0/1 (geometry, BPOA) are caller-side: the input grid must already
 * be BPOA-stabilized. Ephemeral subkeys are zeroized in a finally block.
 *
 * @module information-theory/steganography/aegis-encoder
 */
import { normalizeCappedWeights, roundNearestEven } from '../../utils/aegis-math.js';
import { zeroizeBytes } from '../../utils/zeroize.js';
import {
    AEGIS_PROFILES,
    ZIGZAG_TO_RASTER,
    Q_FLOOR_QF66_RASTER,
    Q_OUT_92_LUMA,
    Q_SIM_60_LUMA,
    Q_SIM_64_LUMA,
    Q_SIM_66_LUMA,
    Q_SIM_68,
    Q_SIM_SOCIAL,
    MIN_BLOCKS,
    BOOT_L,
    BOOT_TUPLES,
    deltaBoot,
    ERR_CARRIER_TOO_SMALL
} from '../../algebraic/discrete-cosine/aegis-constants.js';
import { syncBlockQuantizationOnly } from '../../algebraic/discrete-cosine/aegis-dct-bpoa.js';
import { deriveAegisBootstrapKey, deriveAegisPayloadKeys } from '../cryptography/aegis-key-schedule.js';
import { drbgSigns, drbgDither, drbgSignsAndDither } from '../cryptography/aegis-chacha.js';
import { encodePayloadBits } from './aegis-framing.js';
import { encodePolar } from './aegis-polar.js';
import { createCycleWalkingFeistel } from '../cryptography/feistel-permutation.js';
import { latticeTarget, obliqueShift } from './aegis-lattice.js';
import { computeAegisCosts } from './aegis-juniward-fast.js';
import { buildAegisTuples } from './aegis-tuples.js';
import { applyStage5Polish } from './aegis-polish.js';

/**
 * Embeds a plaintext shard into a flat DCT grid (Stages 4-5).
 *
 * @param {Float64Array} cGrid - Flat unquantized DCT grid, modified in place
 * @param {number} blocksW - Number of blocks per row
 * @param {number} blocksH - Number of block rows
 * @param {Uint8Array} plaintext - Plaintext shard bytes
 * @param {Uint8Array} masterKey - 32-byte master key (spec §3 IKM)
 * @param {number} profileId - 0 (FORTRESS) or 1 (VAULT)
 * @param {Object} [options]
 * @param {Uint8Array} [options.carrierSalt] - 16-byte salt; CSPRNG-generated when omitted
 * @param {number} [options.slotId] - Bootstrap slot 0..15; CSPRNG-drawn when omitted
 * @param {boolean} [options.applyBpoa] - Stage 1 BPOA: true = always, false = never, omitted = auto (>70% saturated)
 * @param {Function} [options.onStage] - Observational hook called with (stageName, {cGrid, costs, tuples}) after stages 2, 3, Pass A, Pass B, and Stage 5. No effect on output.
 * @returns {Promise<[{headerBytes: Uint8Array, ciphertextLen: number, slotId: number}|null, Error|null]>}
 */
export async function embedAegisGrid(cGrid, blocksW, blocksH, plaintext, masterKey, profileId, options = {}) {
    if (!(cGrid instanceof Float64Array) || !Number.isInteger(blocksW) || !Number.isInteger(blocksH) || blocksW < 1 || blocksH < 1 || cGrid.length !== blocksW * blocksH * 64) {
        return [null, new Error(`aegis-encoder: cGrid must be a Float64Array of length blocksW*blocksH*64 (got ${cGrid ? cGrid.length : 'null'}, ${blocksW}x${blocksH})`)];
    }
    const numBlocks = blocksW * blocksH;
    if (numBlocks < MIN_BLOCKS) {
        const err = /** @type {Error & {code?: string}} */ (new Error(`aegis-encoder: carrier grid has ${numBlocks} blocks, fewer than the ${MIN_BLOCKS} minimum`));
        err.code = ERR_CARRIER_TOO_SMALL;
        return [null, err];
    }
    const profile = AEGIS_PROFILES[profileId];
    if (!profile) {
        return [null, new Error(`aegis-encoder: unknown profileId ${profileId} (expected 0 or 1)`)];
    }
    if (!(plaintext instanceof Uint8Array)) {
        return [null, new Error('aegis-encoder: plaintext must be a Uint8Array')];
    }
    if (!(masterKey instanceof Uint8Array) || masterKey.length !== 32) {
        return [null, new Error('aegis-encoder: masterKey must be a 32-byte Uint8Array')];
    }
    let carrierSalt = options.carrierSalt;
    if (carrierSalt !== undefined && (!(carrierSalt instanceof Uint8Array) || carrierSalt.length !== 16)) {
        return [null, new Error('aegis-encoder: options.carrierSalt must be a 16-byte Uint8Array')];
    }
    if (carrierSalt === undefined) {
        carrierSalt = new Uint8Array(16);
        crypto.getRandomValues(carrierSalt);
    }
    let slotId = options.slotId;
    if (slotId !== undefined && (!Number.isInteger(slotId) || slotId < 0 || slotId > 15)) {
        return [null, new Error(`aegis-encoder: options.slotId must be an integer in 0..15, got ${slotId}`)];
    }
    if (slotId === undefined) {
        const draw = new Uint8Array(1);
        crypto.getRandomValues(draw);
        slotId = draw[0] & 0x0F;
    }

    const [K_boot, bootErr] = await deriveAegisBootstrapKey(masterKey);
    if (bootErr || !K_boot) return [null, bootErr || new Error('aegis-encoder: bootstrap key derivation failed')];
    const [payloadKeys, payloadErr] = await deriveAegisPayloadKeys(masterKey, carrierSalt);
    if (payloadErr || !payloadKeys) {
        zeroizeBytes(K_boot);
        return [null, payloadErr || new Error('aegis-encoder: payload key derivation failed')];
    }
    try {
        return await embedWithKeys(cGrid, blocksW, blocksH, numBlocks, plaintext, profile, K_boot, payloadKeys, carrierSalt, slotId, options.applyBpoa, options.onStage);
    } finally {
        zeroizeBytes(K_boot);
        zeroizeBytes(payloadKeys.KFeistel);
        zeroizeBytes(payloadKeys.KProj);
        zeroizeBytes(payloadKeys.KDither);
        zeroizeBytes(payloadKeys.KAead);
    }
}

/**
 * Refines a shifted tuple into the quantized domain: snaps each
 * coefficient to a Q_OUT_92 multiple, then greedily steps one coordinate
 * at a time (largest weight first) until the decoder-visible projection
 * is within half a quantization step of pStar. Each step moves the
 * projection by exactly qStep * unitScale toward pStar, so this
 * converges in a few steps and restores near-maximal lattice margins.
 *
 * @param {Float64Array} cGrid - Flat DCT grid, modified in place
 * @param {Uint32Array} blocks - Tuple block indices
 * @param {number} r - Raster mode
 * @param {Float64Array} signs - Bipolar signs
 * @param {number} unitScale - 0.5 (bootstrap) or 1/sqrt(8) (payload)
 * @param {number} pStar - Lattice target projection
 * @param {Float64Array} wTilde - Normalized capped weights
 */
function refineToLattice(cGrid, blocks, r, signs, unitScale, pStar, wTilde, ensemble) {
    const qStep = Q_OUT_92_LUMA[r];
    for (let i = 0; i < blocks.length; i++) {
        const idx = (blocks[i] << 6) | r;
        cGrid[idx] = roundNearestEven(cGrid[idx] / qStep) * qStep;
    }
    const projection = () => {
        let p = 0;
        for (let i = 0; i < blocks.length; i++) p += cGrid[(blocks[i] << 6) | r] * signs[i] * unitScale;
        return p;
    };
    for (let iter = 0; iter < 4; iter++) {
        const residual = pStar - projection();
        if (Math.abs(residual) <= 0.5 * qStep * unitScale) break;
        let iStar = 0;
        for (let i = 1; i < blocks.length; i++) if (wTilde[i] > wTilde[iStar]) iStar = i;
        cGrid[(blocks[iStar] << 6) | r] += Math.sign(residual * signs[iStar]) * qStep;
    }
    // Ensemble hardening (initial embed): for steep simulation tables
    // whose step exceeds the Q_OUT_92 snap resolution, the decoder-visible
    // projection can sit on the wrong side of a quantization bin even
    // when the unquantized projection is on-lattice. Step the
    // largest-weight coordinate (in Q_OUT_92 increments, as above) until
    // every ensemble table's simulated projection is within δ/4 of the
    // intended lattice point, or the iteration budget runs out.
    if (ensemble && ensemble.length > 0) {
        const delta = 2.25 * Q_FLOOR_QF66_RASTER[r];
        const simProjection = (table) => {
            let p = 0;
            for (let i = 0; i < blocks.length; i++) p += roundNearestEven(cGrid[(blocks[i] << 6) | r] / table[r]) * table[r] * signs[i] * unitScale;
            return p;
        };
        for (let iter = 0; iter < 8; iter++) {
            let worstTable = null;
            let worstResidual = 0;
            for (const table of ensemble) {
                const residual = pStar - simProjection(table);
                if (Math.abs(residual) > Math.abs(worstResidual)) { worstResidual = residual; worstTable = table; }
            }
            if (!worstTable || Math.abs(worstResidual) <= delta * 0.25) break;
            let iStar = 0;
            for (let i = 1; i < blocks.length; i++) if (wTilde[i] > wTilde[iStar]) iStar = i;
            cGrid[(blocks[iStar] << 6) | r] += Math.sign(worstResidual * signs[iStar]) * qStep;
        }
    }
}

/**
 * Worst-case requantization hardening for one embedded tuple: simulate
 * the active-mode coefficients through each given quantization table; if
 * any simulated projection decodes to the wrong bit, step coordinates
 * by one Q_OUT_92 step (at most one step per coordinate) until every
 * simulation AND the Q_OUT_92 domain decode to the intended bit. On
 * smooth blocks requantization erases shifts below Q/2; this keeps the
 * embedded signal above that threshold at the worst-case quality.
 *
 * @param {Float64Array} cGrid - Flat DCT grid, modified in place
 * @param {Uint32Array} blocks - Tuple block indices
 * @param {number} r - Raster mode
 * @param {Float64Array} signs - Bipolar signs
 * @param {number} unitScale - 0.5 (bootstrap) or 1/sqrt(8) (payload)
 * @param {number} dither - Tuple dither
 * @param {number} bit - Embedded bit
 * @param {number} delta - Lattice step size
 * @param {Array<Float64Array>} tables - Worst-case tables to simulate (e.g. Q_SIM_60_LUMA, Q_SIM_68)
 */
/**
 * Multi-table ensemble refiner: evaluates every single-coordinate
 * ±Q_OUT_92[r] step on the tuple and applies the one maximizing the
 * worst-case signed margin across the simulation ensemble (plus the
 * Q_OUT_92 emission table). Margin is δ/2 minus the distance of the
 * simulated projection to the intended lattice point, so a positive
 * margin on every table means the tuple decodes to the intended bit
 * under every simulated recompression. The |Δc| budget is one
 * Q_OUT_92[r] step per coordinate, preserving the stego-vs-baseline
 * PSNR budget; no step is applied unless it strictly improves the
 * worst-case margin.
 */
function refineAgainstSimulated(cGrid, blocks, r, signs, unitScale, dither, bit, delta, tables) {
    const d_m = dither + bit * (0.5 * delta);
    const allTables = [...tables, Q_OUT_92_LUMA];
    const L = blocks.length;
    // Incremental evaluation: contrib[t][i] is coordinate i's quantized
    // contribution under table t; proj[t] is their sum. Trying a step on
    // one coordinate updates only that coordinate's contribution, so a
    // candidate costs O(numTables) instead of O(numTables * L).
    const contrib = allTables.map((table) => {
        const row = new Float64Array(L);
        for (let i = 0; i < L; i++) row[i] = roundNearestEven(cGrid[(blocks[i] << 6) | r] / table[r]) * table[r] * signs[i] * unitScale;
        return row;
    });
    const proj = contrib.map((row) => row.reduce((a, v) => a + v, 0));
    const signedMargin = (p) => delta * 0.25 - Math.abs((p - d_m) - delta * roundNearestEven((p - d_m) / delta));
    const worstMarginOf = (projs) => {
        let worst = Infinity;
        for (let t = 0; t < projs.length; t++) worst = Math.min(worst, signedMargin(projs[t]));
        return worst;
    };
    const refresh = (i) => {
        const value = cGrid[(blocks[i] << 6) | r];
        for (let t = 0; t < allTables.length; t++) {
            const next = roundNearestEven(value / allTables[t][r]) * allTables[t][r] * signs[i] * unitScale;
            proj[t] += next - contrib[t][i];
            contrib[t][i] = next;
        }
    };
    // Do not stop at margin > 0: libjpeg's integer DCT and the spatial
    // round-trip perturb projections by ~2-4 DCT units beyond exact
    // requantization, so keep stepping while any single step strictly
    // improves the worst-case margin (up to L attempts).
    for (let attempt = 0; attempt < L; attempt++) {
        const current = worstMarginOf(proj);
        let best = { margin: current, i: -1, direction: 0 };
        for (let i = 0; i < L; i++) {
            const idx = (blocks[i] << 6) | r;
            const before = cGrid[idx];
            for (const direction of [1, -1]) {
                cGrid[idx] = before + direction * Q_OUT_92_LUMA[r];
                refresh(i);
                const margin = worstMarginOf(proj);
                if (margin > best.margin) best = { margin, i, direction };
            }
            cGrid[idx] = before;
            refresh(i); // restore contribution for the pre-step value
        }
        if (best.i < 0) return; // no single step improves the worst case
        cGrid[(blocks[best.i] << 6) | r] += best.direction * Q_OUT_92_LUMA[r];
        refresh(best.i);
    }
}

/**
 * Core embedding once subkeys are derived. Ephemeral keys are owned by the
 * caller (embedAegisGrid) and zeroized there.
 *
 * @param {Float64Array} cGrid - Flat DCT grid, modified in place
 * @param {number} blocksW - Blocks per row
 * @param {number} blocksH - Block rows
 * @param {number} numBlocks - blocksW * blocksH
 * @param {Uint8Array} plaintext - Plaintext shard bytes
 * @param {Object} profile - AEGIS_PROFILES entry
 * @param {Uint8Array} K_boot - Bootstrap subkey
 * @param {Object} payloadKeys - {KFeistel, KProj, KDither, KAead}
 * @param {Uint8Array} carrierSalt - 16-byte carrier salt
 * @param {number} slotId - Bootstrap slot 0..15 (DRBG domain for Pass A)
 * @returns {Promise<[{headerBytes: Uint8Array, ciphertextLen: number, slotId: number}|null, Error|null]>}
 */
async function embedWithKeys(cGrid, blocksW, blocksH, numBlocks, plaintext, profile, K_boot, payloadKeys, carrierSalt, slotId, applyBpoaOption, onStage) {
    const [encoded, encodeErr] = await encodePayloadBits(plaintext, payloadKeys.KAead, carrierSalt, profile.id);
    if (encodeErr || !encoded) return [null, encodeErr || new Error('aegis-encoder: payload framing failed')];
    const { bits, ciphertextLen, headerBytes } = encoded;
    // Channel bit interleaver: permute the N_coded Turbo bits so systematic,
    // parity, and tail bits spread uniformly across modes and octants.
    const channelFeistel = createCycleWalkingFeistel(bits.length, payloadKeys.KFeistel, 0xFF);
    const interleavedBits = new Uint8Array(bits.length);
    for (let i = 0; i < bits.length; i++) interleavedBits[i] = bits[channelFeistel.permute(i)];

    const [tuples, tuplesErr] = buildAegisTuples(blocksW, blocksH, profile.id, K_boot, payloadKeys.KFeistel, slotId);
    if (tuplesErr || !tuples) return [null, tuplesErr || new Error('aegis-encoder: tuple construction failed')];
    if (typeof onStage === 'function') onStage('stage3', { tuples });

    let capacityBits = 0;
    for (let z = 1; z <= profile.kMax; z++) capacityBits += tuples.tupleCounts[z];
    if (capacityBits < bits.length) {
        return [null, new Error(`aegis-encoder: carrier capacity ${capacityBits} bits < payload ${bits.length} bits`)];
    }

    const [costs, costsErr] = computeAegisCosts(cGrid, blocksW, blocksH, profile.id, { applyBpoa: applyBpoaOption === undefined ? 'auto' : applyBpoaOption });
    if (costsErr || !costs) return [null, costsErr || new Error('aegis-encoder: Stage 2 cost computation failed')];
    if (typeof onStage === 'function') onStage('stage2', { cGrid, costs });
    const { weights, headroom, extremal } = costs;
    // Ensemble refiner tables (anti-overfit): Pass A hardens the header
    // against the full ensemble for both profiles; Pass B uses the
    // profile-specific ensemble.
    const passAEnsemble = [Q_SIM_60_LUMA, Q_SIM_64_LUMA, Q_SIM_68, Q_SIM_SOCIAL];
    const passBEnsemble = profile.id === 0
        ? [Q_SIM_60_LUMA, Q_SIM_64_LUMA, Q_SIM_68, Q_SIM_SOCIAL]
        : [Q_SIM_66_LUMA, Q_SIM_68, Q_SIM_SOCIAL];

    const polishTuples = [];
    const modified = new Uint8Array(numBlocks);
    const markModified = (b) => { modified[b] = 1; };
    const syncModified = () => {
        for (let b = 0; b < numBlocks; b++) {
            if (!modified[b]) continue;
            modified[b] = 0;
            // Quantization-only inter-pass sync (see syncBlockQuantizationOnly):
            // representability without spatial-rounding perturbation of
            // already-embedded coefficients.
            const [ok, syncErr] = syncBlockQuantizationOnly(cGrid, b, Q_OUT_92_LUMA);
            if (syncErr || !ok) return syncErr || new Error('aegis-encoder: inter-pass spatial sync failed');
        }
        return null;
    };

    // Pass A — bootstrap embedding on mode z = 1 (raster index 1), L = 4.
    // 21-byte header (168 bits) -> 512 Polar-coded bits.
    const delta = deltaBoot();
    const headerBits = new Uint8Array(168);
    for (let i = 0; i < 168; i++) headerBits[i] = (headerBytes[Math.floor(i / 8)] >>> (7 - (i % 8))) & 1;
    const [codedBits, polarErr] = encodePolar(headerBits);
    if (polarErr || !codedBits) return [null, polarErr || new Error('aegis-encoder: Polar header encode failed')];
    for (let t = 0; t < BOOT_TUPLES; t++) {
        const { signs, dither } = drbgSignsAndDither(K_boot, slotId, 1, t, BOOT_L, delta);
        let p = 0;
        for (let i = 0; i < BOOT_L; i++) p += cGrid[(tuples.bootBlocks[BOOT_L * t + i] << 6) | 1] * (0.5 * signs[i]);
        const d_m = dither + codedBits[t] * (0.5 * delta);
        const pStar = latticeTarget(p, d_m, delta);
        for (let i = 0; i < BOOT_L; i++) {
            const b = tuples.bootBlocks[BOOT_L * t + i];
            cGrid[(b << 6) | 1] += (pStar - p) * 2.0 * signs[i] * 0.25;
            markModified(b);
        }
        refineToLattice(cGrid, tuples.bootBlocks.slice(BOOT_L * t, BOOT_L * t + BOOT_L), 1, signs, 0.5, pStar, new Float64Array(BOOT_L).fill(0.25), passAEnsemble);
        refineAgainstSimulated(cGrid, tuples.bootBlocks.slice(BOOT_L * t, BOOT_L * t + BOOT_L), 1, signs, 0.5, dither, codedBits[t], delta, passAEnsemble);
        polishTuples.push({
            blocks: tuples.bootBlocks.slice(BOOT_L * t, BOOT_L * t + BOOT_L),
            r: 1,
            delta,
            signs,
            dither,
            bit: codedBits[t],
            wTilde: new Float64Array(BOOT_L).fill(0.25),
            unitScale: 0.5
        });
    }
    const syncErrA = syncModified();
    if (syncErrA) return [null, syncErrA];
    if (typeof onStage === 'function') onStage('passA', { cGrid, tuples });

    // Pass B — payload embedding across modes z = 1..K_max, L = 8.
    const invSqrt8 = 1.0 / Math.sqrt(8.0);
    const rawWeights = new Float64Array(8);
    let bitIdx = 0;
    for (let z = 1; z <= profile.kMax && bitIdx < interleavedBits.length; z++) {
        const r = ZIGZAG_TO_RASTER[z];
        const deltaZ = profile.gamma * Q_FLOOR_QF66_RASTER[r];
        const tupleCount = tuples.tupleCounts[z];
        const arr = tuples.tuplesByZ[z];
        for (let j = 0; j < tupleCount && bitIdx < interleavedBits.length; j++) {
            for (let i = 0; i < 8; i++) rawWeights[i] = weights[(arr[j * 8 + i] << 6) | r];
            const wTilde = normalizeCappedWeights(rawWeights, profile.wCap);
            const signs = drbgSigns(payloadKeys.KProj, 16, z, j, 8);
            const dither = drbgDither(payloadKeys.KDither, 17, z, j, 8, deltaZ);
            let p = 0;
            for (let i = 0; i < 8; i++) {
                p += cGrid[(arr[j * 8 + i] << 6) | r] * signs[i] * invSqrt8;
            }
            const d_m = dither + interleavedBits[bitIdx] * (0.5 * deltaZ);
            const pStar = latticeTarget(p, d_m, deltaZ);
            const dp = pStar - p;
            const deltas = obliqueShift(dp, signs, wTilde);
            // Asymmetric rail guard: a coefficient shift moves pixel
            // (y, x) by at most 0.25 * |delta| (IDCT basis bound). Suppress
            // a coordinate's shift when it would push the block's
            // extremal pixel past a rail; the lattice projection may
            // miss for that coordinate, but Turbo tolerates the erasure
            // and blacks/whites stay natural.
            const v = r >>> 3;
            const u = r & 7;
            for (let i = 0; i < 8; i++) {
                const b = arr[j * 8 + i];
                let d = deltas[i];
                if (d !== 0 && Math.min(headroom[b * 2], headroom[b * 2 + 1]) < 0.25 * Math.abs(d)) {
                    const basisAt = (pos) => Math.cos(((2 * (pos >>> 3) + 1) * v * Math.PI) / 16) * Math.cos(((2 * (pos & 7) + 1) * u * Math.PI) / 16);
                    if (headroom[b * 2] < 0.25 * Math.abs(d) && d * basisAt(extremal[b * 2]) < 0) d = 0;
                    if (headroom[b * 2 + 1] < 0.25 * Math.abs(d) && d * basisAt(extremal[b * 2 + 1]) > 0) d = 0;
                }
                cGrid[(b << 6) | r] += d;
                markModified(b);
            }
            refineToLattice(cGrid, arr.slice(j * 8, j * 8 + 8), r, signs, invSqrt8, pStar, wTilde, passBEnsemble);
            refineAgainstSimulated(cGrid, arr.slice(j * 8, j * 8 + 8), r, signs, invSqrt8, dither, interleavedBits[bitIdx], deltaZ, passBEnsemble);
            polishTuples.push({
                blocks: arr.slice(j * 8, j * 8 + 8),
                r,
                delta: deltaZ,
                signs,
                dither,
                bit: interleavedBits[bitIdx],
                wTilde,
                unitScale: invSqrt8
            });
            bitIdx++;
        }
        const syncErr = syncModified();
        if (syncErr) return [null, syncErr];
    }
    if (bitIdx < interleavedBits.length) {
        return [null, new Error('aegis-encoder: payload bits remained after all passes (capacity check missed)')];
    }
    if (typeof onStage === 'function') onStage('passB', { cGrid, tuples });
    const [polishResult, polishErr] = applyStage5Polish(cGrid, blocksW, blocksH, polishTuples);
    if (polishErr || !polishResult) return [null, polishErr || new Error('aegis-encoder: Stage 5 polish failed')];
    if (typeof onStage === 'function') onStage('stage5', { cGrid, tuples, costs });
    return [{ headerBytes, ciphertextLen, slotId }, null];
}
