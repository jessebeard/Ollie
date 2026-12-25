/**
 * AEGIS-DCT standalone engine (Format v5.0).
 *
 * Keyed strictly by a 32-byte masterKey (spec §3) — Argon2id/password
 * handling lives in `deriveAegisMasterKey` (aegis-key-schedule.js) and is
 * never coupled into the carrier codec. Encode runs Stage 0 (geometry +
 * YCbCr 4:2:0 + FDCT grids), Stage 1 (BPOA), Stages 2-5 (costs, tuples,
 * lattice embedding, polish), then JPEG emit. Decode uses the Zero-IDCT
 * coefficients-only fast path. Both directions return Result tuples.
 *
 * @module information-theory/steganography/aegis-engine
 */
import { Q_OUT_92_LUMA } from '../../algebraic/discrete-cosine/aegis-constants.js';

import {
    normalizeCarrierGeometry,
    rgbToYcbcr420,
    buildLumaGrid,
    buildChromaGrids,
    emitAegisJpeg,
    decodeAegisJpeg
} from './aegis-stage0.js';
import { embedAegisGrid } from './aegis-encoder.js';

export class AegisEngine {
    /**
     * Embeds a plaintext shard into an RGBA image and returns JPEG bytes.
     *
     * @param {Uint8ClampedArray} pixels - RGBA pixels (stride 4)
     * @param {number} width - Source width
     * @param {number} height - Source height
     * @param {Uint8Array} plaintext - Plaintext shard bytes
     * @param {Uint8Array} masterKey - 32-byte master key (spec §3 IKM)
     * @param {number} [profileId=1] - 0 (FORTRESS) or 1 (VAULT)
     * @param {Object} [options]
     * @param {Uint8Array} [options.carrierSalt] - 16-byte salt; CSPRNG-generated when omitted
     * @param {number} [options.maxDim] - Stage 0 downscale ceiling (default 1600)
     * @param {number} [options.slotId] - Bootstrap slot 0..15; CSPRNG-drawn when omitted
     * @param {boolean} [options.applyBpoa] - Stage 1 BPOA: true = always, false = never,
     *   omitted = auto (only when >70% of blocks are saturated; Stage 2 saturation
     *   avoidance handles normal photos instead)
     * @returns {Promise<[Uint8Array|null, Error|null]>} JPEG file bytes
     */
    static async encode(pixels, width, height, plaintext, masterKey, profileId = 1, options = {}) {
        const [geometry, geomErr] = normalizeCarrierGeometry(pixels, width, height, options);
        if (geomErr || !geometry) return [null, geomErr || new Error('aegis-engine: geometry normalization failed')];
        const { data, width: w, height: h } = geometry;

        const [planes, planeErr] = rgbToYcbcr420(data, w, h);
        if (planeErr || !planes) return [null, planeErr || new Error('aegis-engine: YCbCr conversion failed')];

        const lumaGrid = buildLumaGrid(planes.Y, w, h);
        // Stage 1 BPOA is decided inside computeAegisCosts from its
        // already-reconstructed plane (single IDCT pass on the common
        // no-BPOA path); options.applyBpoa is forwarded unchanged.
        const [embedInfo, embedErr] = await embedAegisGrid(lumaGrid, w / 8, h / 8, plaintext, masterKey, profileId, options);
        if (embedErr || !embedInfo) return [null, embedErr || new Error('aegis-engine: embedding failed')];

        const [chroma, chromaErr] = buildChromaGrids(planes.Cb, planes.Cr, w / 2, h / 2);
        if (chromaErr || !chroma) return [null, chromaErr || new Error('aegis-engine: chroma grid build failed')];

        return emitAegisJpeg(lumaGrid, chroma.cb, chroma.cr, w, h);
    }

    /**
     * Extracts a plaintext shard from an AEGIS JPEG via the Zero-IDCT
     * coefficients-only fast path.
     *
     * @param {Uint8Array} jpegBytes - JPEG file bytes
     * @param {Uint8Array} masterKey - 32-byte master key (spec §3 IKM)
     * @returns {Promise<[Uint8Array|null, Error|null]>}
     */
    static async decode(jpegBytes, masterKey) {
        return decodeAegisJpeg(jpegBytes, masterKey);
    }
}
