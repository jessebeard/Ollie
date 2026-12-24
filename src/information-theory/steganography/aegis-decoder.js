/**
 * AEGIS-DCT §6 decoder (zero-IDCT soft-decision extraction).
 *
 * Reads the quantized luma DCT grid directly — never runs IDCT, FDCT, or
 * J-UNIWARD filters. The bootstrap header is recovered with soft LLRs
 * from computeLatticeLlr and Polar CA-SCL8 decoding; payload bits are
 * recovered as LLRs by lattice projections (weight-independent by the
 * oblique-shift identity), channel-de-interleaved, Turbo Log-MAP
 * decoded, and AEAD-verified.
 *
 * @module information-theory/steganography/aegis-decoder
 */
import { zeroizeBytes } from '../../utils/zeroize.js';
import {
    AEGIS_PROFILES,
    ZIGZAG_TO_RASTER,
    Q_FLOOR_QF66_RASTER,
    MIN_BLOCKS,
    BOOT_L,
    BOOT_TUPLES,
    deltaBoot,
    ERR_CARRIER_TOO_SMALL
} from '../../algebraic/discrete-cosine/aegis-constants.js';
import { deriveAegisBootstrapKey, deriveAegisPayloadKeys } from '../cryptography/aegis-key-schedule.js';
import { drbgSigns, drbgDither, drbgSignsAndDither } from '../cryptography/aegis-chacha.js';
import { decodePayload, parseBootstrapHeader } from './aegis-framing.js';
import { decodePolarCA_SCL8 } from './aegis-polar.js';
import { turboCodedLength } from './aegis-turbo.js';
import { computeLatticeLlr } from './aegis-lattice.js';
import { createCycleWalkingFeistel } from '../cryptography/feistel-permutation.js';
import { buildBootReservation, buildAegisTuples } from './aegis-tuples.js';

/**
 * Extracts the plaintext shard from a quantized luma DCT grid.
 *
 * @param {Int32Array} qGrid - Quantized DCT grid, numBlocks*64 (raster)
 * @param {Float64Array|Array<number>} qTable - Received luma DQT table (64 entries, raster)
 * @param {number} blocksW - Number of blocks per row
 * @param {number} blocksH - Number of block rows
 * @param {Uint8Array} masterKey - 32-byte master key (spec §3 IKM)
 * @returns {Promise<[Uint8Array|null, Error|null]>}
 */
export async function decodeAegisGrid(qGrid, qTable, blocksW, blocksH, masterKey) {
    if (!(qGrid instanceof Int32Array) || !Number.isInteger(blocksW) || !Number.isInteger(blocksH) || blocksW < 1 || blocksH < 1 || qGrid.length !== blocksW * blocksH * 64) {
        return [null, new Error(`aegis-decoder: qGrid must be an Int32Array of length blocksW*blocksH*64 (got ${qGrid ? qGrid.length : 'null'}, ${blocksW}x${blocksH})`)];
    }
    if (!qTable || typeof qTable.length !== 'number' || qTable.length !== 64) {
        return [null, new Error('aegis-decoder: qTable must have 64 entries')];
    }
    const numBlocks = blocksW * blocksH;
    if (numBlocks < MIN_BLOCKS) {
        const err = /** @type {Error & {code?: string}} */ (new Error(`aegis-decoder: carrier grid has ${numBlocks} blocks, fewer than the ${MIN_BLOCKS} minimum`));
        err.code = ERR_CARRIER_TOO_SMALL;
        return [null, err];
    }
    if (!(masterKey instanceof Uint8Array) || masterKey.length !== 32) {
        return [null, new Error('aegis-decoder: masterKey must be a 32-byte Uint8Array')];
    }

    // §6.1: unquantize the received grid (no IDCT).
    const cRx = new Float64Array(qGrid.length);
    for (let i = 0; i < qGrid.length; i++) cRx[i] = qGrid[i] * qTable[i % 64];

    const [K_boot, bootErr] = await deriveAegisBootstrapKey(masterKey);
    if (bootErr || !K_boot) return [null, bootErr || new Error('aegis-decoder: bootstrap key derivation failed')];
    try {
        return await decodeWithBootKey(cRx, qTable, blocksW, blocksH, numBlocks, masterKey, K_boot);
    } finally {
        zeroizeBytes(K_boot);
    }
}

/**
 * Core extraction once K_boot is derived. Payload subkeys are owned by
 * this function and zeroized in a finally block.
 *
 * @param {Float64Array} cRx - Unquantized received grid
 * @param {Float64Array|Array<number>} qTable - Received luma DQT table (raster)
 * @param {number} blocksW - Blocks per row
 * @param {number} blocksH - Block rows
 * @param {number} numBlocks - blocksW * blocksH
 * @param {Uint8Array} masterKey - 32-byte master key
 * @param {Uint8Array} K_boot - Bootstrap subkey (zeroized by caller)
 * @returns {Promise<[Uint8Array|null, Error|null]>}
 */
async function decodeWithBootKey(cRx, qTable, blocksW, blocksH, numBlocks, masterKey, K_boot) {
    // §6.2: probe bootstrap slots 0..15 in order (zero extra header bits).
    // Collect every slot whose Polar CA-SCL8 decode passes CRC-16 +
    // header sanity: a wrong slot can pass CRC by chance (~2^-16), so
    // the payload AEAD check is the authority, not the first CRC pass.
    const delta = deltaBoot();
    const candidates = [];
    const headerLlrs = new Float64Array(BOOT_TUPLES); // reused across slots
    for (let candidate = 0; candidate < 16; candidate++) {
        const [reservation, resErr] = buildBootReservation(numBlocks, K_boot, candidate);
        if (resErr || !reservation) return [null, resErr || new Error('aegis-decoder: bootstrap reservation failed')];
        for (let t = 0; t < BOOT_TUPLES; t++) {
            const { signs, dither } = drbgSignsAndDither(K_boot, candidate, 1, t, BOOT_L, delta);
            let pHat = 0;
            for (let i = 0; i < BOOT_L; i++) pHat += cRx[(reservation.bootBlocks[BOOT_L * t + i] << 6) | 1] * (0.5 * signs[i]);
            headerLlrs[t] = computeLatticeLlr(pHat, dither, delta, qTable[1]);
        }
        const [candidateBytes, polarErr] = decodePolarCA_SCL8(headerLlrs);
        if (polarErr || !candidateBytes) continue;
        const [candidateParsed, headerErr] = parseBootstrapHeader(candidateBytes);
        if (headerErr || !candidateParsed) continue;
        candidates.push({ slotId: candidate, headerBytes: candidateBytes, parsed: candidateParsed });
    }
    if (candidates.length === 0) {
        const err = /** @type {Error & {code?: string}} */ (new Error('aegis-decoder: no bootstrap slot passed header authentication'));
        err.code = 'ERR_HEADER_AUTH_FAILED';
        return [null, err];
    }

    // §6.3: try each CRC-passing candidate in slot order; the AEAD tag
    // decides. A false-positive slot fails AEAD (wrong carrierSalt ->
    // wrong K_aead) and the probe falls through to the true slot.
    let lastErr = null;
    for (const { slotId, headerBytes, parsed } of candidates) {
        const [payloadKeys, payloadErr] = await deriveAegisPayloadKeys(masterKey, parsed.carrierSalt);
        if (payloadErr || !payloadKeys) {
            lastErr = payloadErr || new Error('aegis-decoder: payload key derivation failed');
            continue;
        }
        try {
            const [dec, decErr] = await decodePayloadProjections(cRx, qTable, blocksW, blocksH, parsed, headerBytes, K_boot, payloadKeys, slotId);
            if (!decErr && dec) return [dec, null];
            lastErr = decErr;
        } finally {
            zeroizeBytes(payloadKeys.KFeistel);
            zeroizeBytes(payloadKeys.KProj);
            zeroizeBytes(payloadKeys.KDither);
            zeroizeBytes(payloadKeys.KAead);
        }
    }
    if (lastErr) return [null, lastErr];
    const err = /** @type {Error & {code?: string}} */ (new Error('aegis-decoder: no bootstrap slot passed header authentication'));
    err.code = 'ERR_HEADER_AUTH_FAILED';
    return [null, err];
}

/**
 * Payload projection LLRs + channel de-interleave + Turbo decode + AEAD.
 *
 * @param {Float64Array} cRx - Unquantized received grid
 * @param {Float64Array|Array<number>} qTable - Received luma DQT table (raster)
 * @param {number} blocksW - Blocks per row
 * @param {number} blocksH - Block rows
 * @param {Object} parsed - Parsed bootstrap header
 * @param {Uint8Array} headerBytes - Authenticated 21-byte bootstrap header
 * @param {Uint8Array} K_boot - Bootstrap subkey (for tuple construction)
 * @param {Object} payloadKeys - {KFeistel, KProj, KDither, KAead}
 * @param {number} slotId - Probed bootstrap slot (z = 1 exclusion mask)
 * @returns {Promise<[Uint8Array|null, Error|null]>}
 */
async function decodePayloadProjections(cRx, qTable, blocksW, blocksH, parsed, headerBytes, K_boot, payloadKeys, slotId) {
    const profile = AEGIS_PROFILES[parsed.profileId];
    if (!profile) return [null, new Error(`aegis-decoder: unknown profileId ${parsed.profileId}`)];
    const [lengths, lenErr] = turboCodedLength(parsed.ciphertextLen * 8, parsed.profileId);
    if (lenErr || !lengths) return [null, lenErr || new Error('aegis-decoder: Turbo length computation failed')];
    const [tuples, tuplesErr] = buildAegisTuples(blocksW, blocksH, parsed.profileId, K_boot, payloadKeys.KFeistel, slotId);
    if (tuplesErr || !tuples) return [null, tuplesErr || new Error('aegis-decoder: tuple construction failed')];

    let capacityBits = 0;
    for (let z = 1; z <= profile.kMax; z++) capacityBits += tuples.tupleCounts[z];
    if (capacityBits < lengths.N_coded) {
        return [null, new Error(`aegis-decoder: carrier capacity ${capacityBits} bits < payload ${lengths.N_coded} bits`)];
    }
    const interleavedLlrs = new Float64Array(lengths.N_coded);
    const invSqrt8 = 1.0 / Math.sqrt(8.0);
    let bitIdx = 0;
    for (let z = 1; z <= profile.kMax && bitIdx < lengths.N_coded; z++) {
        const r = ZIGZAG_TO_RASTER[z];
        const deltaZ = profile.gamma * Q_FLOOR_QF66_RASTER[r];
        const arr = tuples.tuplesByZ[z];
        for (let j = 0; j < tuples.tupleCounts[z] && bitIdx < lengths.N_coded; j++) {
            const signs = drbgSigns(payloadKeys.KProj, 16, z, j, 8);
            const dither = drbgDither(payloadKeys.KDither, 17, z, j, 8, deltaZ);
            let pHat = 0;
            for (let i = 0; i < 8; i++) pHat += cRx[(arr[j * 8 + i] << 6) | r] * signs[i] * invSqrt8;
            interleavedLlrs[bitIdx] = computeLatticeLlr(pHat, dither, deltaZ, qTable[r]);
            bitIdx++;
        }
    }
    // Invert the encoder's channel bit interleaver (Feistel, tweak 0xFF).
    const channelFeistel = createCycleWalkingFeistel(lengths.N_coded, payloadKeys.KFeistel, 0xFF);
    const codedLlrs = new Float64Array(lengths.N_coded);
    for (let i = 0; i < lengths.N_coded; i++) codedLlrs[channelFeistel.permute(i)] = interleavedLlrs[i];
    return decodePayload(codedLlrs, headerBytes, payloadKeys.KAead);
}
