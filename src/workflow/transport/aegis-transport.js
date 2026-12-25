'use strict';
/**
 * Layer 2 — Aegis (Format v5.0) transport (format-pluggable).
 *
 * Wraps the Layer 1 `AegisEngine` behind the uniform carrier
 * contract: carriers are JPEG byte arrays in; pixel decoding
 * happens inside this transport. Vault bytes are split with the
 * shared Cauchy erasure layer (`encodeErasure` / `decodeErasure`)
 * and one share is embedded per carrier, so a `threshold` of k
 * tolerates losing n − k carriers.
 *
 * Each embedded share payload carries a 16-byte prefix
 * `[exportId: 8 bytes CSPRNG ‖ originalSize: u32 LE ‖ k: u16 LE ‖
 * shareIndex: u16 LE]` so extraction can recover the Cauchy
 * parameters (including `k` and the export identity) without caller
 * state. The master key is derived from the password (Argon2id via
 * `deriveAegisMasterKey`) and zeroized in `finally`.
 *
 * @module src/workflow/transport/aegis-transport
 */
import { AegisEngine } from '../../information-theory/steganography/aegis-engine.js';
import { deriveAegisMasterKey } from '../../information-theory/cryptography/aegis-key-schedule.js';
import { encodeErasure, decodeErasure } from '../../information-theory/secret-sharing/cauchy-ec.js';
import { JpegDecoder } from '../../codec/decoder.js';
import { buildAegisTuples } from '../../information-theory/steganography/aegis-tuples.js';
import { deriveAegisBootstrapKey, deriveAegisPayloadKeys } from '../../information-theory/cryptography/aegis-key-schedule.js';
import { zeroizeBytes } from '../../utils/zeroize.js';

export const SHARE_PREFIX_LEN = 16;
const PROFILE_IDS = { fortress: 0, vault: 1 };

/**
 * Encodes the 16-byte share prefix. `exportId` must be exactly
 * 8 bytes (generated once per export call); `size` and `k` are
 * written identically into every share of the export.
 *
 * @param {Uint8Array} exportId - 8-byte export identity
 * @param {number} size - Original vaultBytes length
 * @param {number} k - Cauchy threshold
 * @param {number} index - Share index
 * @returns {Uint8Array}
 */
export function encodeSharePrefix(exportId, size, k, index) {
    const prefix = new Uint8Array(SHARE_PREFIX_LEN);
    prefix.set(exportId.subarray(0, 8), 0);
    prefix[8] = size & 0xFF;
    prefix[9] = (size >>> 8) & 0xFF;
    prefix[10] = (size >>> 16) & 0xFF;
    prefix[11] = (size >>> 24) & 0xFF;
    prefix[12] = k & 0xFF;
    prefix[13] = (k >>> 8) & 0xFF;
    prefix[14] = index & 0xFF;
    prefix[15] = (index >>> 8) & 0xFF;
    return prefix;
}

/**
 * Decodes and bounds-validates a share payload prefix. Fails
 * closed on truncation, k = 0, size = 0, or malformed exportId.
 *
 * @returns {[{exportId: Uint8Array, size: number, k: number, index: number, data: Uint8Array}, null] | [null, Error]}
 */
export function decodeSharePayload(bytes) {
    if (!(bytes instanceof Uint8Array) || bytes.length < SHARE_PREFIX_LEN) {
        return [null, new Error('aegis-transport: share payload too short for 16-byte prefix')];
    }
    const exportId = bytes.subarray(0, 8);
    const size = (bytes[8] | (bytes[9] << 8) | (bytes[10] << 16) | (bytes[11] << 24)) >>> 0;
    const k = bytes[12] | (bytes[13] << 8);
    const index = bytes[14] | (bytes[15] << 8);
    if (k < 1) return [null, new Error('aegis-transport: share prefix has invalid k (must be >= 1)')];
    if (size < 1) return [null, new Error('aegis-transport: share prefix has invalid size (must be >= 1)')];
    return [{ exportId, size, k, index, data: bytes.subarray(SHARE_PREFIX_LEN) }, null];
}

function validatePassword(password) {
    return typeof password === 'string' && password.length > 0
        ? null
        : new Error('aegis-transport: a non-empty password is required');
}

function resolveProfile(profile) {
    if (profile === undefined) return 1;
    if (typeof profile === 'string' && Object.prototype.hasOwnProperty.call(PROFILE_IDS, profile)) return PROFILE_IDS[profile];
    if (profile === 0 || profile === 1) return profile;
    return null;
}

/** @returns {[{size: number, index: number, data: Uint8Array}, null] | [null, Error]} */


export class AegisTransport {
    /**
     * Embeds vault bytes across carriers, one Cauchy share per carrier.
     *
     * @param {{vaultBytes: Uint8Array, carriers: Array<{name: string, data: Uint8Array}>, password: string, pepper?: string, profile?: 'fortress'|'vault'|0|1, maxDim?: number, threshold?: number}} request
     * @returns {Promise<[Array<{name: string, data: Uint8Array, sourceIndex: number}>|null, Error|null]>}
     */
    async embed(request) {
        if (!request || !(request.vaultBytes instanceof Uint8Array) || request.vaultBytes.length === 0) {
            return [null, new Error('aegis-transport: embed requires non-empty vaultBytes')];
        }
        if (!Array.isArray(request.carriers) || request.carriers.length === 0) {
            return [null, new Error('aegis-transport: embed requires at least one carrier')];
        }
        const pwErr = validatePassword(request.password);
        if (pwErr) return [null, pwErr];
        const profileId = resolveProfile(request.profile);
        if (profileId === null) return [null, new Error(`aegis-transport: profile must be 'fortress' or 'vault' (got ${JSON.stringify(request.profile)})`)];
        const n = request.carriers.length;
        const k = request.threshold ?? n;
        if (!Number.isInteger(k) || k < 1 || k > n) {
            return [null, new Error(`aegis-transport: threshold must be an integer in 1..${n} (got ${request.threshold})`)];
        }
        const [shares, shareErr] = encodeErasure(request.vaultBytes, { k, n });
        if (shareErr || !shares) return [null, shareErr || new Error('aegis-transport: share splitting failed')];
        // One CSPRNG export identity per export call, identical in
        // every share, so extraction can reject mixed exports.
        const exportId = new Uint8Array(8);
        crypto.getRandomValues(exportId);
        const [masterKey, keyErr] = await deriveAegisMasterKey(request.password, { pepper: request.pepper ?? '' });
        if (keyErr || !masterKey) {
            return [null, keyErr || new Error('aegis-transport: master key derivation failed')];
        }
        try {
            const outputs = [];
            for (let i = 0; i < n; i++) {
                const carrier = request.carriers[i];
                if (!carrier || !(carrier.data instanceof Uint8Array)) {
                    return [null, new Error(`aegis-transport: carrier ${i} must be { name, data: Uint8Array }`)];
                }
                const [decoded, decErr] = await new JpegDecoder().decode(carrier.data, { skipExtraction: true });
                if (decErr || !decoded || !decoded.data) {
                    return [null, decErr || new Error(`aegis-transport: carrier ${i} is not a decodable JPEG`)];
                }
                const prefixed = new Uint8Array(SHARE_PREFIX_LEN + shares[i].data.length);
                prefixed.set(encodeSharePrefix(exportId, request.vaultBytes.length, k, shares[i].index), 0);
                prefixed.set(shares[i].data, SHARE_PREFIX_LEN);
                const [jpeg, embedErr] = await AegisEngine.encode(decoded.data, decoded.width, decoded.height, prefixed, masterKey, profileId, { maxDim: request.maxDim });
                if (embedErr || !jpeg) {
                    return [null, embedErr || new Error(`aegis-transport: embedding into carrier ${i} failed`)];
                }
                outputs.push({ name: typeof carrier.name === 'string' && carrier.name.length > 0 ? carrier.name : `carrier-${i}.jpg`, data: new Uint8Array(jpeg), sourceIndex: i });
            }
            return [outputs, null];
        } finally {
            zeroizeBytes(masterKey);
        }
    }

    /**
     * Extracts and reassembles vault bytes from carriers. The
     * Cauchy `k` is read from the share prefix (not inferred);
     * `threshold`, when supplied, must match the prefix `k`.
     * Mixed exports (different exportIds) fail closed.
     *
     * @param {{carriers: Array<{name: string, data: Uint8Array}>, password: string, pepper?: string, threshold?: number}} request
     * @returns {Promise<[Uint8Array|null, Error|null]>}
     */
    async extract(request) {
        if (!request || !Array.isArray(request.carriers) || request.carriers.length === 0) {
            return [null, new Error('aegis-transport: extract requires at least one carrier')];
        }
        const pwErr = validatePassword(request.password);
        if (pwErr) return [null, pwErr];
        if (request.threshold !== undefined && (!Number.isInteger(request.threshold) || request.threshold < 1)) {
            return [null, new Error(`aegis-transport: threshold must be a positive integer (got ${request.threshold})`)];
        }
        const [masterKey, keyErr] = await deriveAegisMasterKey(request.password, { pepper: request.pepper ?? '' });
        if (keyErr || !masterKey) return [null, keyErr || new Error('aegis-transport: master key derivation failed')];
        try {
            const chunks = [];
            const seenIndexes = new Set();
            let size = null;
            let prefixK = null;
            let exportIdHex = null;
            for (let i = 0; i < request.carriers.length; i++) {
                const carrier = request.carriers[i];
                if (!carrier || !(carrier.data instanceof Uint8Array)) {
                    return [null, new Error(`aegis-transport: carrier ${i} must be { name, data: Uint8Array }`)];
                }
                const [plain, decErr] = await AegisEngine.decode(carrier.data, masterKey);
                if (decErr || !plain) {
                    return [null, decErr || new Error(`aegis-transport: carrier ${i} is not a decodable Aegis carrier (wrong password or not an Aegis image)`)];
                }
                const [share, shareErr] = decodeSharePayload(plain);
                if (shareErr || !share) return [null, shareErr || new Error(`aegis-transport: carrier ${i} share prefix invalid`)];
                const thisExportId = Array.from(share.exportId, (b) => b.toString(16).padStart(2, '0')).join('');
                if (exportIdHex === null) exportIdHex = thisExportId;
                else if (thisExportId !== exportIdHex) return [null, new Error('aegis-transport: mixed exports — carriers belong to different exportIds')];
                if (prefixK === null) prefixK = share.k;
                else if (share.k !== prefixK) return [null, new Error('aegis-transport: inconsistent k across shares')];
                if (size === null) size = share.size;
                else if (share.size !== size) return [null, new Error('aegis-transport: inconsistent original sizes across shares')];
                if (seenIndexes.has(share.index)) return [null, new Error(`aegis-transport: duplicate share index ${share.index}`)];
                seenIndexes.add(share.index);
                chunks.push({ index: share.index, data: share.data });
            }
            // Reconstruct with the explicit k from the prefix (never
            // inferred from share lengths). A caller-supplied
            // threshold must match the prefix k.
            if (request.threshold !== undefined && request.threshold !== prefixK) {
                return [null, new Error(`aegis-transport: requested threshold ${request.threshold} does not match share k ${prefixK}`)];
            }
            const n = Math.max(prefixK, ...chunks.map((c) => c.index + 1));
            const [reassembled, recErr] = decodeErasure(chunks, { k: prefixK, n, size });
            if (recErr || !reassembled) return [null, recErr || new Error('aegis-transport: share reassembly failed')];
            return [reassembled, null];
        } finally {
            zeroizeBytes(masterKey);
        }
    }

    /**
     * Estimates per-carrier channel-bit capacity from geometry alone
     * (tuple counts are key-independent). `vaultBytesLength` yields a
     * conservative byte-feasibility flag.
     *
     * @param {{carriers: Array<{name: string, data: Uint8Array}>, profile?: 'fortress'|'vault'|0|1, maxDim?: number, vaultBytesLength?: number}} request
     * @returns {Promise<[Object|null, Error|null]>}
     */
    async planCapacity(request) {
        if (!request || !Array.isArray(request.carriers) || request.carriers.length === 0) {
            return [null, new Error('aegis-transport: planCapacity requires at least one carrier')];
        }
        const profileId = resolveProfile(request.profile);
        if (profileId === null) return [null, new Error(`aegis-transport: profile must be 'fortress' or 'vault' (got ${JSON.stringify(request.profile)})`)];
        const [K_boot] = await deriveAegisBootstrapKey(new Uint8Array(32));
        const [payloadKeys] = await deriveAegisPayloadKeys(new Uint8Array(32), new Uint8Array(16));
        const perCarrier = [];
        let totalChannelBits = 0;
        for (let i = 0; i < request.carriers.length; i++) {
            const carrier = request.carriers[i];
            if (!carrier || !(carrier.data instanceof Uint8Array)) {
                return [null, new Error(`aegis-transport: carrier ${i} must be { name, data: Uint8Array }`)];
            }
            const [decoded, decErr] = await new JpegDecoder().decode(carrier.data, { skipExtraction: true });
            if (decErr || !decoded) return [null, decErr || new Error(`aegis-transport: carrier ${i} is not a decodable JPEG`)];
            const maxDim = request.maxDim ?? 1600;
            // Mirror Stage 0's geometry rule for capacity estimation:
            // downscale only when > maxDim, then round to a multiple
            // of 16 (center-crop when >= 512, edge-pad below).
            const effectiveDim = (dim) => {
                const d = Math.min(dim, maxDim);
                return d >= 512 ? Math.floor(d / 16) * 16 : Math.ceil(d / 16) * 16;
            };
            const [tuples, tuplesErr] = buildAegisTuples(effectiveDim(decoded.width) / 8, effectiveDim(decoded.height) / 8, profileId, K_boot, payloadKeys.KFeistel, 0);
            if (tuplesErr || !tuples) return [null, tuplesErr || new Error(`aegis-transport: tuple construction failed for carrier ${i}`)];
            const kMax = profileId === 0 ? 9 : 14;
            let channelBits = 0;
            for (let z = 1; z <= kMax; z++) channelBits += tuples.tupleCounts[z];
            totalChannelBits += channelBits;
            perCarrier.push({ name: carrier.name ?? `carrier-${i}.jpg`, channelBits });
        }
        return [{
            mode: 'aegis',
            totalChannelBits,
            perCarrier,
            feasible: Number.isInteger(request.vaultBytesLength) ? totalChannelBits >= request.vaultBytesLength * 8 : null
        }, null];
    }
}
