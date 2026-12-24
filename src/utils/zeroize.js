/**
 * Zeroization helper for ephemeral key and plaintext buffers.
 *
 * Overwrites a Uint8Array in place. Caller-owned buffers passed into
 * public APIs are never zeroized by their callees; only buffers the
 * caller created locally are passed here.
 *
 * @module utils/zeroize
 */

/**
 * Overwrites every byte of a Uint8Array with zero.
 *
 * @param {Uint8Array} buf - Buffer to overwrite
 */
export function zeroizeBytes(buf) {
    if (buf instanceof Uint8Array) buf.fill(0);
}
