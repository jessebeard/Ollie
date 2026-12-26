/**
 * AEGIS-DCT Stage 3 — bootstrap reservation & 8-octant stratified Feistel
 * tuples (spec §5 Stage 3).
 *
 * Bootstrap: AegisFeistel(N_B, K_boot, tweak = slotId) with slotId in
 * 0..15 (16-slot diversity, Format v5.0); the first 2048 permuted indices
 * are reserved for the bootstrap header and excluded only from payload
 * pass z = 1.
 *
 * Payload: every block belongs to one of 8 macro-octants (4 horizontal bands
 * x 2 vertical halves). For each mode z = 1..K_max, each octant's eligible
 * block list is permuted independently with
 * CycleWalkingFeistel(len, K_feistel, tweak = (z << 4) | oct), and tuple j
 * takes the j-th block from each octant's permuted list. The available
 * tuple count T_z is the minimum octant size for that mode.
 *
 * The builder is deterministic and shared by encoder and decoder: both
 * reconstruct identical tuples from (blocksW, blocksH, profileId, K_boot,
 * K_feistel) alone. A mode with T_z = 0 is returned as-is; capacity
 * enforcement (total bits vs. Σ T_z) belongs to the encoder.
 *
 * @module information-theory/steganography/aegis-tuples
 */
import { createCycleWalkingFeistel } from '../cryptography/feistel-permutation.js';
import { createAegisFeistel } from '../cryptography/aegis-feistel.js';
import { AEGIS_PROFILES, BOOT_BLOCKS } from '../../algebraic/discrete-cosine/aegis-constants.js';

/**
 * Maps a block grid position to its macro-octant (0..7):
 * bandY = min(3, floor((4 * by) / blocksH)), halfX = min(1, floor((2 * bx) / blocksW)),
 * octant = (bandY << 1) | halfX.
 *
 * @param {number} bx - Block column 0..blocksW-1
 * @param {number} by - Block row 0..blocksH-1
 * @param {number} blocksW - Number of blocks per row
 * @param {number} blocksH - Number of block rows
 * @returns {number} Octant index 0..7
 */
export function octantOf(bx, by, blocksW, blocksH) {
    const bandY = Math.min(3, Math.floor((4 * by) / blocksH));
    const halfX = Math.min(1, Math.floor((2 * bx) / blocksW));
    return (bandY << 1) | halfX;
}

function validateKey(key, name) {
    return key instanceof Uint8Array && key.length > 0
        ? null
        : new Error(`aegis-tuples: ${name} must be a non-empty Uint8Array`);
}

/**
 * Bootstrap reservation only: first BOOT_BLOCKS (2048) indices of the
 * AegisFeistel(N_B, KBoot, tweak = slotId) permutation. Exported
 * separately because the decoder needs it before the header (and thus
 * K_feistel) is known.
 *
 * @param {number} numBlocks - Total number of 8x8 blocks
 * @param {Uint8Array} KBoot - 32-byte bootstrap subkey (spec §3)
 * @param {number} [slotId=0] - Bootstrap slot 0..15
 * @returns {[{bootBlocks: Uint32Array, isBootReserved: Uint8Array}|null, Error|null]}
 */
export function buildBootReservation(numBlocks, KBoot, slotId = 0) {
    if (!Number.isInteger(numBlocks) || numBlocks < 1) {
        return [null, new Error(`aegis-tuples: numBlocks must be a positive integer, got ${numBlocks}`)];
    }
    const keyErr = validateKey(KBoot, 'KBoot');
    if (keyErr) return [null, keyErr];
    if (!Number.isInteger(slotId) || slotId < 0 || slotId > 15) {
        return [null, new Error(`aegis-tuples: slotId must be an integer in 0..15, got ${slotId}`)];
    }
    if (numBlocks < BOOT_BLOCKS) {
        return [null, new Error(`aegis-tuples: carrier grid has ${numBlocks} blocks, fewer than the ${BOOT_BLOCKS} bootstrap slots`)];
    }
    const bootFeistel = createAegisFeistel(numBlocks, KBoot, slotId);
    const bootBlocks = new Uint32Array(BOOT_BLOCKS);
    const isBootReserved = new Uint8Array(numBlocks);
    for (let i = 0; i < BOOT_BLOCKS; i++) {
        bootBlocks[i] = bootFeistel.permute(i);
        isBootReserved[bootBlocks[i]] = 1;
    }
    return [{ bootBlocks, isBootReserved }, null];
}

/**
 * Builds the bootstrap reservation and all payload octant tuples for a
 * carrier grid.
 *
 * @param {number} blocksW - Number of blocks per row
 * @param {number} blocksH - Number of block rows
 * @param {number} profileId - 0 (FORTRESS) or 1 (VAULT)
 * @param {Uint8Array} KBoot - 32-byte bootstrap subkey (spec §3)
 * @param {Uint8Array} KFeistel - 32-byte Feistel subkey (spec §3)
 * @param {number} [slotId=0] - Bootstrap slot 0..15 (z = 1 exclusion mask)
 * @returns {[{bootBlocks: Uint32Array, isBootReserved: Uint8Array, tupleCounts: Uint32Array, tuplesByZ: Uint32Array[]}|null, Error|null]}
 *   bootBlocks: first BOOT_BLOCKS (2048) permuted indices (permuted order).
 *   isBootReserved: Uint8Array(numBlocks), 1 for reserved blocks.
 *   tupleCounts: indexed by z (0 unused); tupleCounts[z] = T_z.
 *   tuplesByZ: indexed by z (0 unused); tuplesByZ[z] has length T_z*8,
 *   tuple j at offset j*8, entries in octant order 0..7.
 */
export function buildAegisTuples(blocksW, blocksH, profileId, KBoot, KFeistel, slotId = 0) {
    if (!Number.isInteger(blocksW) || !Number.isInteger(blocksH) || blocksW < 1 || blocksH < 1) {
        return [null, new Error(`aegis-tuples: blocksW and blocksH must be positive integers (got ${blocksW}x${blocksH})`)];
    }
    const profile = AEGIS_PROFILES[profileId];
    if (!profile) {
        return [null, new Error(`aegis-tuples: unknown profileId ${profileId} (expected 0 or 1)`)];
    }
    const keyErr = validateKey(KBoot, 'KBoot') || validateKey(KFeistel, 'KFeistel');
    if (keyErr) return [null, keyErr];

    const numBlocks = blocksW * blocksH;
    const [reservation, reservationErr] = buildBootReservation(numBlocks, KBoot, slotId);
    if (reservationErr || !reservation) return [null, reservationErr || new Error('aegis-tuples: bootstrap reservation failed')];
    const { bootBlocks, isBootReserved } = reservation;

    const tupleCounts = new Uint32Array(profile.kMax + 1);
    const tuplesByZ = new Array(profile.kMax + 1).fill(null);
    const octantLists = new Array(8); // scratch, reused per mode
    for (let z = 1; z <= profile.kMax; z++) {
        for (let oct = 0; oct < 8; oct++) octantLists[oct] = [];
        for (let b = 0; b < numBlocks; b++) {
            if (z === 1 && isBootReserved[b]) continue;
            octantLists[octantOf(b % blocksW, Math.floor(b / blocksW), blocksW, blocksH)].push(b);
        }
        const T = Math.min(...octantLists.map(list => list.length));
        tupleCounts[z] = T;
        const arr = new Uint32Array(T * 8);
        const permuted = new Array(8);
        for (let oct = 0; oct < 8; oct++) {
            const list = octantLists[oct];
            const feistel = createCycleWalkingFeistel(list.length, KFeistel, (z << 4) | oct);
            permuted[oct] = new Uint32Array(list.length);
            for (let j = 0; j < list.length; j++) permuted[oct][j] = list[feistel.permute(j)];
        }
        for (let j = 0; j < T; j++) {
            for (let oct = 0; oct < 8; oct++) arr[j * 8 + oct] = permuted[oct][j];
        }
        tuplesByZ[z] = arr;
    }
    return [{ bootBlocks, isBootReserved, tupleCounts, tuplesByZ }, null];
}
