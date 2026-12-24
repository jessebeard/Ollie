/**
 * AEGIS-DCT key schedule — spec §3 (HKDF-SHA256, RFC 5869).
 *
 * Built on the existing async, tuple-returning hkdfExtract/hkdfExpand in
 * kdf-chain.js; no new HMAC/SHA-256 implementation. The IKM is a 32-byte
 * masterKey derived upstream (password handling stays in the caller layer).
 * All failures return [null, Error] — fail closed.
 *
 * @module information-theory/cryptography/aegis-key-schedule
 */
import { hkdfExtract, hkdfExpand } from './kdf-chain.js';
import { deriveArgon2id } from '../../vendor/argon2/index.js';
import { sha256Sync } from '../../utils/sha256-sync.js';
import { zeroizeBytes } from '../../utils/zeroize.js';

const BOOTSTRAP_INFO = 'AEGIS-V5-BOOTSTRAP';
const PAYLOAD_INFO = 'AEGIS-V5-PAYLOAD';

/**
 * Derives the carrier-independent bootstrap subkey K_boot.
 * HKDF-Extract(salt = 32 zero bytes, IKM = masterKey), then
 * HKDF-Expand(info = "AEGIS-V5-BOOTSTRAP", 32 bytes).
 *
 * @param {Uint8Array} masterKey - 32-byte master key
 * @returns {Promise<[Uint8Array|null, Error|null]>} K_boot (32 bytes)
 */
export async function deriveAegisBootstrapKey(masterKey) {
    if (!(masterKey instanceof Uint8Array) || masterKey.length !== 32) {
        return [null, new Error('aegis-key-schedule: masterKey must be a 32-byte Uint8Array')];
    }
    const [prk, prkErr] = await hkdfExtract(new Uint8Array(32), masterKey);
    if (prkErr || !prk) return [null, prkErr || new Error('aegis-key-schedule: bootstrap HKDF-Extract failed')];
    const [kBoot, expandErr] = await hkdfExpand(prk, BOOTSTRAP_INFO, 32);
    if (expandErr || !kBoot) return [null, expandErr || new Error('aegis-key-schedule: bootstrap HKDF-Expand failed')];
    return [kBoot, null];
}

/**
 * Derives per-carrier payload subkeys from masterKey and a random
 * 16-byte carrierSalt (embedded in the bootstrap header on encode).
 * HKDF-Extract(salt = carrierSalt, IKM = masterKey), then
 * HKDF-Expand(info = "AEGIS-V5-PAYLOAD", 128 bytes) split as:
 * K_feistel 0..31, K_proj 32..63, K_dither 64..95, K_aead 96..127.
 *
 * @param {Uint8Array} masterKey - 32-byte master key
 * @param {Uint8Array} carrierSalt - 16-byte carrier salt
 * @returns {Promise<[{KFeistel: Uint8Array, KProj: Uint8Array, KDither: Uint8Array, KAead: Uint8Array}|null, Error|null]>}
 */
export async function deriveAegisPayloadKeys(masterKey, carrierSalt) {
    if (!(masterKey instanceof Uint8Array) || masterKey.length !== 32) {
        return [null, new Error('aegis-key-schedule: masterKey must be a 32-byte Uint8Array')];
    }
    if (!(carrierSalt instanceof Uint8Array) || carrierSalt.length !== 16) {
        return [null, new Error('aegis-key-schedule: carrierSalt must be a 16-byte Uint8Array')];
    }
    const [prk, prkErr] = await hkdfExtract(carrierSalt, masterKey);
    if (prkErr || !prk) return [null, prkErr || new Error('aegis-key-schedule: payload HKDF-Extract failed')];
    const [okm, expandErr] = await hkdfExpand(prk, PAYLOAD_INFO, 128);
    if (expandErr || !okm) return [null, expandErr || new Error('aegis-key-schedule: payload HKDF-Expand failed')];
    try {
        return [{
            KFeistel: okm.slice(0, 32),
            KProj: okm.slice(32, 64),
            KDither: okm.slice(64, 96),
            KAead: okm.slice(96, 128)
        }, null];
    } finally {
        zeroizeBytes(okm); // slices are copies; the expansion buffer is ephemeral
    }
}

const MASTER_KDF_DOMAIN = 'OLLIE-AEGIS-V5-MASTER-KDF';
// Argon2id parameters matching the existing vault KDF (kdf-chain.js):
// passes 3, memory 65536 KiB (64 MiB), parallelism 1, 32-byte tag.
const AEGIS_MASTER_KDF_PARAMS = Object.freeze({ passes: 3, memorySize: 65536, parallelism: 1, tagLength: 32 });

/**
 * Derives a 32-byte AEGIS masterKey from a password (spec §3 IKM).
 *
 * The Argon2id salt is deterministic: the first 16 bytes of
 * SHA-256("OLLIE-AEGIS-V5-MASTER-KDF" || utf8(pepper)), because the
 * AEGIS carrierSalt lives inside the K_boot-protected bootstrap header
 * (unencrypted JPEG metadata would break stealth and is stripped on
 * recompression). The pepper is caller-supplied context (e.g. a vault
 * identifier), never secret material.
 *
 * @param {string|Uint8Array} password - Master password (non-empty)
 * @param {Object} [options]
 * @param {string} [options.pepper=''] - Domain-separation pepper
 * @returns {Promise<[Uint8Array|null, Error|null]>} 32-byte masterKey
 */
export async function deriveAegisMasterKey(password, options = {}) {
    if (!password || (typeof password !== 'string' && !(password instanceof Uint8Array))) {
        return [null, new Error('aegis-key-schedule: valid password required')];
    }
    const pepper = options.pepper === undefined ? '' : options.pepper;
    if (typeof pepper !== 'string') {
        return [null, new Error('aegis-key-schedule: options.pepper must be a string')];
    }
    const domainBytes = new TextEncoder().encode(MASTER_KDF_DOMAIN);
    const pepperBytes = new TextEncoder().encode(pepper);
    const saltInput = new Uint8Array(domainBytes.length + pepperBytes.length);
    saltInput.set(domainBytes);
    saltInput.set(pepperBytes, domainBytes.length);
    const salt = sha256Sync(saltInput).slice(0, 16);
    try {
        const masterKey = await deriveArgon2id({ password, salt, ...AEGIS_MASTER_KDF_PARAMS });
        if (!(masterKey instanceof Uint8Array) || masterKey.length !== 32) {
            return [null, new Error('aegis-key-schedule: Argon2id returned an invalid master key')];
        }
        return [masterKey, null];
    } catch (e) {
        return [null, e instanceof Error ? e : new Error(String(e))];
    } finally {
        zeroizeBytes(saltInput);
    }
}
