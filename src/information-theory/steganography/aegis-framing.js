/**
 * AEGIS-DCT wire framing — 21-byte bootstrap header and Turbo payload
 * (soft-decision ECC upgrade).
 *
 * Header: 21 bytes = carrierSalt(16) || (version<<4 | profileId) ||
 * ciphertextLen (u16_le) || CRC-16/IBM-SDLC little-endian over the first
 * 19 bytes.
 *
 * Payload: the plaintext shard is sealed directly with ChaCha20-Poly1305
 * (zero nonce, AAD = headerBytes[0..18]) with zero padding; the
 * ciphertextLen*8 bits are Turbo-encoded (unchunked, exact variable
 * length) and read MSB-first.
 *
 * @module information-theory/steganography/aegis-framing
 */
import { crc16Sdlc } from '../../utils/aegis-math.js';
import { AEGIS_PROFILES, ERR_HEADER_AUTH_FAILED } from '../../algebraic/discrete-cosine/aegis-constants.js';
import { chacha20Poly1305Encrypt, chacha20Poly1305Decrypt } from '../cryptography/aegis-chacha.js';
import { encodeTurbo, decodeTurbo, turboCodedLength } from './aegis-turbo.js';
import { zeroizeBytes } from '../../utils/zeroize.js';

/**
 * Builds the 21-byte bootstrap header.
 *
 * @param {Uint8Array} carrierSalt - 16-byte random carrier salt
 * @param {number} profileId - 0 (FORTRESS) or 1 (VAULT)
 * @param {number} ciphertextLen - Sealed payload length (plaintext + 16), 16..65535
 * @returns {[Uint8Array|null, Error|null]}
 */
export function buildBootstrapHeader(carrierSalt, profileId, ciphertextLen) {
    if (!(carrierSalt instanceof Uint8Array) || carrierSalt.length !== 16) {
        return [null, new Error('aegis-framing: carrierSalt must be a 16-byte Uint8Array')];
    }
    if (!AEGIS_PROFILES[profileId]) {
        return [null, new Error(`aegis-framing: unknown profileId ${profileId} (expected 0 or 1)`)];
    }
    if (!Number.isInteger(ciphertextLen) || ciphertextLen < 16 || ciphertextLen > 65535) {
        return [null, new Error(`aegis-framing: ciphertextLen must be an integer in 16..65535, got ${ciphertextLen}`)];
    }
    const header = new Uint8Array(21);
    header.set(carrierSalt);
    header[16] = (5 << 4) | (profileId & 0x0F);
    header[17] = ciphertextLen & 0xFF;
    header[18] = (ciphertextLen >>> 8) & 0xFF;
    const crc = crc16Sdlc(header.subarray(0, 19));
    header[19] = crc & 0xFF;
    header[20] = (crc >>> 8) & 0xFF;
    return [header, null];
}

function headerAuthError(message) {
    const err = /** @type {Error & {code?: string}} */ (new Error(`aegis-framing: ${message}`));
    err.code = ERR_HEADER_AUTH_FAILED;
    return err;
}

/**
 * Parses and authenticates a 21-byte bootstrap header (CRC + version +
 * profile + ciphertextLen). Any mismatch fails closed with
 * ERR_HEADER_AUTH_FAILED.
 *
 * @param {Uint8Array} headerBytes - 21-byte header
 * @returns {[{carrierSalt: Uint8Array, version: number, profileId: number, ciphertextLen: number}|null, Error|null]}
 */
export function parseBootstrapHeader(headerBytes) {
    if (!(headerBytes instanceof Uint8Array) || headerBytes.length !== 21) {
        return [null, new Error('aegis-framing: headerBytes must be a 21-byte Uint8Array')];
    }
    const storedCrc = headerBytes[19] | (headerBytes[20] << 8);
    if (crc16Sdlc(headerBytes.subarray(0, 19)) !== storedCrc) {
        return [null, headerAuthError('bootstrap header CRC mismatch')];
    }
    const version = headerBytes[16] >>> 4;
    const profileId = headerBytes[16] & 0x0F;
    if (version !== 5) {
        return [null, headerAuthError(`unsupported bootstrap version ${version}`)];
    }
    if (!AEGIS_PROFILES[profileId]) {
        return [null, headerAuthError(`unknown profileId ${profileId}`)];
    }
    const ciphertextLen = headerBytes[17] | (headerBytes[18] << 8);
    if (ciphertextLen < 16) {
        return [null, headerAuthError('ciphertextLen must be at least 16 (AEAD tag)')];
    }
    return [{
        carrierSalt: headerBytes.slice(0, 16),
        version,
        profileId,
        ciphertextLen
    }, null];
}

/**
 * Encodes a plaintext shard into AEGIS payload bits: ChaCha20-Poly1305
 * seal (zero nonce, AAD = headerBytes[0..18]), then unchunked Turbo
 * encoding of the ciphertextLen*8 bits, MSB-first.
 *
 * @param {Uint8Array} plaintext - Plaintext shard bytes
 * @param {Uint8Array} K_aead - 32-byte AEAD subkey
 * @param {Uint8Array} carrierSalt - 16-byte carrier salt (goes in the header)
 * @param {number} profileId - 0 (FORTRESS) or 1 (VAULT)
 * @returns {Promise<[{bits: Uint8Array, ciphertextLen: number, headerBytes: Uint8Array}|null, Error|null]>}
 */
export async function encodePayloadBits(plaintext, K_aead, carrierSalt, profileId) {
    if (!(plaintext instanceof Uint8Array)) {
        return [null, new Error('aegis-framing: plaintext must be a Uint8Array')];
    }
    if (!(K_aead instanceof Uint8Array) || K_aead.length !== 32) {
        return [null, new Error('aegis-framing: K_aead must be a 32-byte Uint8Array')];
    }
    const ciphertextLen = plaintext.length + 16;
    const [headerBytes, headerErr] = buildBootstrapHeader(carrierSalt, profileId, ciphertextLen);
    if (headerErr || !headerBytes) return [null, headerErr || new Error('aegis-framing: header build failed')];
    const sealedCopy = plaintext.slice();
    let ciphertextWithTag = null;
    let sealErr = null;
    try {
        [ciphertextWithTag, sealErr] = await chacha20Poly1305Encrypt(K_aead, new Uint8Array(12), headerBytes.subarray(0, 19), sealedCopy);
    } finally {
        zeroizeBytes(sealedCopy); // ephemeral plaintext buffer
    }
    if (sealErr || !ciphertextWithTag) return [null, sealErr || new Error('aegis-framing: AEAD seal failed')];
    const K = ciphertextLen * 8;
    const dataBits = new Uint8Array(K);
    for (let i = 0; i < ciphertextWithTag.length; i++) {
        for (let bit = 0; bit < 8; bit++) dataBits[i * 8 + bit] = (ciphertextWithTag[i] >>> (7 - bit)) & 1;
    }
    const [bits, encErr] = encodeTurbo(dataBits, profileId);
    if (encErr || !bits) return [null, encErr || new Error('aegis-framing: Turbo encode failed')];
    return [{ bits, ciphertextLen, headerBytes }, null];
}

/**
 * Decodes Turbo-coded channel LLRs into plaintext: Log-MAP decode, pack
 * MSB-first, AEAD-verify with AAD = headerBytes[0..18]. Fails closed on
 * any mismatch.
 *
 * @param {Float64Array|Array<number>} codedLlrs - N_coded channel LLRs (positive favors bit 0)
 * @param {Uint8Array} headerBytes - Authenticated 21-byte bootstrap header
 * @param {Uint8Array} K_aead - 32-byte AEAD subkey
 * @returns {Promise<[Uint8Array|null, Error|null]>}
 */
export async function decodePayload(codedLlrs, headerBytes, K_aead) {
    const [parsed, headerErr] = parseBootstrapHeader(headerBytes);
    if (headerErr || !parsed) return [null, headerErr || new Error('aegis-framing: header parse failed')];
    const K = parsed.ciphertextLen * 8;
    const [lengths, lenErr] = turboCodedLength(K, parsed.profileId);
    if (lenErr || !lengths) return [null, lenErr || new Error('aegis-framing: Turbo length computation failed')];
    if (!(codedLlrs instanceof Float64Array) && !Array.isArray(codedLlrs)) {
        return [null, new Error('aegis-framing: codedLlrs must be a Float64Array or array of LLRs')];
    }
    if (codedLlrs.length !== lengths.N_coded) {
        return [null, new Error(`aegis-framing: codedLlrs must have ${lengths.N_coded} entries for ciphertextLen=${parsed.ciphertextLen}`)];
    }
    if (!(K_aead instanceof Uint8Array) || K_aead.length !== 32) {
        return [null, new Error('aegis-framing: K_aead must be a 32-byte Uint8Array')];
    }
    const [decodedBits, decErr] = decodeTurbo(codedLlrs, K, parsed.profileId);
    if (decErr || !decodedBits) return [null, decErr || new Error('aegis-framing: Turbo decode failed')];
    const ciphertext = new Uint8Array(parsed.ciphertextLen);
    for (let i = 0; i < ciphertext.length; i++) {
        let byte = 0;
        for (let bit = 0; bit < 8; bit++) byte = (byte << 1) | decodedBits[i * 8 + bit];
        ciphertext[i] = byte;
    }
    const [plaintext, openErr] = await chacha20Poly1305Decrypt(K_aead, new Uint8Array(12), headerBytes.subarray(0, 19), ciphertext);
    if (openErr || !plaintext) return [null, openErr || new Error('aegis-framing: AEAD open failed')];
    return [plaintext, null];
}
