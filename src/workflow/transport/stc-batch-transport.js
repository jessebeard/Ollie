'use strict';
/**
 * Layer 2 — STC batch transport (format-pluggable).
 *
 * Wraps the Layer 1 `BatchEmbedder` / `BatchExtractor` behind the
 * uniform carrier contract: carriers are JPEG byte arrays in, and
 * outputs are `{ name, data, sourceIndex }` JPEG byte arrays out.
 * The File-like shim is the only adapter needed — the embedder and
 * extractor consume `file.arrayBuffer()` + `file.name`.
 *
 * @module src/workflow/transport/stc-batch-transport
 */
import { BatchEmbedder } from '../../information-theory/steganography/batch-embedder.js';
import { BatchExtractor } from '../../information-theory/steganography/batch-extractor.js';
import { CapacityScanner } from '../../codec/capacity-scanner.js';

/**
 * @typedef {{name: string, data: Uint8Array}} Carrier
 * @typedef {{name: string, data: Uint8Array, sourceIndex: number}} TransportOutput
 */

/**
 * Adapts a JPEG byte carrier to the File-like shape the Layer 1
 * batch codecs expect. Returns a Result tuple: malformed carriers
 * are predictable business-logic failures, not exceptions.
 *
 * @param {Carrier} carrier
 * @returns {[{name: string, arrayBuffer: () => Promise<ArrayBuffer>}|null, Error|null]}
 */
function toFileShim(carrier) {
    if (!carrier || typeof carrier !== 'object' || !(carrier.data instanceof Uint8Array)) {
        return [null, new Error('stc-batch-transport: carrier must be { name, data: Uint8Array }')];
    }
    return [{
        name: typeof carrier.name === 'string' && carrier.name.length > 0 ? carrier.name : 'carrier.jpg',
        arrayBuffer: async () => /** @type {ArrayBuffer} */ (carrier.data.buffer.slice(
            carrier.data.byteOffset, carrier.data.byteOffset + carrier.data.byteLength
        ))
    }, null];
}

/**
 * Maps carriers to File shims, failing closed on the first bad one.
 *
 * @param {Carrier[]} carriers
 * @returns {[Array, Error|null]}
 */
function toFileShims(carriers) {
    const files = [];
    for (const carrier of carriers) {
        const [file, err] = toFileShim(carrier);
        if (err || !file) return [null, err || new Error('stc-batch-transport: invalid carrier')];
        files.push(file);
    }
    return [files, null];
}

/**
 * STC + J-UNIWARD batch transport with CSS threshold handling
 * delegated to the Layer 1 batch codecs.
 */
export class StcBatchTransport {
    /**
     * Embeds vault bytes across carriers.
     *
     * @param {{vaultBytes: Uint8Array, carriers: Carrier[], password: string, threshold?: number, filename?: string}} request
     * @returns {Promise<[TransportOutput[]|null, Error|null]>}
     */
    async embed(request) {
        if (!request || !(request.vaultBytes instanceof Uint8Array)) {
            return [null, new Error('stc-batch-transport: embed requires vaultBytes (Uint8Array)')];
        }
        if (!Array.isArray(request.carriers) || request.carriers.length === 0) {
            return [null, new Error('stc-batch-transport: embed requires at least one carrier')];
        }
        if (typeof request.password !== 'string' || request.password.length === 0) {
            return [null, new Error('stc-batch-transport: embed requires a non-empty password')];
        }
        const [files, filesErr] = toFileShims(request.carriers);
        if (filesErr || !files) return [null, filesErr || new Error('stc-batch-transport: invalid carrier')];
        const embedder = new BatchEmbedder();
        const [outputs, err] = await embedder.embed(request.vaultBytes, /** @type {any} */ (files), /** @type {any} */ ({
            password: request.password,
            threshold: request.threshold,
            filename: request.filename,
            // Tamper-protection manifest is required for extraction;
            // headless environments run without workers.
            manifest: { revision: 0 },
            multithreaded: typeof window === 'undefined' ? false : undefined
        }));
        if (err || !outputs) return [null, err || new Error('stc-batch-transport: embed failed')];
        return [outputs.map((o, i) => ({ name: o.name, data: o.data, sourceIndex: o.sourceIndex ?? i })), null];
    }

    /**
     * Extracts and reassembles vault bytes from carriers.
     *
     * @param {{carriers: Carrier[]|TransportOutput[], password: string}} request
     * @returns {Promise<[Uint8Array|null, Error|null]>}
     */
    async extract(request) {
        if (!request || !Array.isArray(request.carriers) || request.carriers.length === 0) {
            return [null, new Error('stc-batch-transport: extract requires at least one carrier')];
        }
        if (typeof request.password !== 'string' || request.password.length === 0) {
            return [null, new Error('stc-batch-transport: extract requires a non-empty password')];
        }
        const [files, filesErr] = toFileShims(request.carriers);
        if (filesErr || !files) return [null, filesErr || new Error('stc-batch-transport: invalid carrier')];
        const extractor = new BatchExtractor();
        const [result, err] = await extractor.extract(/** @type {any} */ (files), request.password);
        if (err || !result || !(result.data instanceof Uint8Array)) {
            return [null, err || new Error('stc-batch-transport: extraction failed')];
        }
        return [result.data, null];
    }

    /**
     * Scans carriers for STC capacity (Layer 1 CapacityScanner).
     *
     * @param {{carriers: Carrier[], vaultBytesLength?: number}} request
     * @returns {Promise<[Object|null, Error|null]>}
     */
    async planCapacity(request) {
        if (!request || !Array.isArray(request.carriers) || request.carriers.length === 0) {
            return [null, new Error('stc-batch-transport: planCapacity requires at least one carrier')];
        }
        const [files, filesErr] = toFileShims(request.carriers);
        if (filesErr || !files) return [null, filesErr || new Error('stc-batch-transport: invalid carrier')];
        const [scan, err] = await CapacityScanner.scan(/** @type {any} */ (files), { multithreaded: false });
        if (err || !scan) return [null, err || new Error('stc-batch-transport: capacity scan failed')];
        const perCarrier = Array.from(scan.fileCapacities.entries()).map(([name, capacityBytes]) => ({ name, capacityBytes }));
        return [{
            mode: 'stc',
            totalBytes: scan.totalCapacity,
            perCarrier,
            feasible: Number.isInteger(request.vaultBytesLength) ? scan.totalCapacity >= request.vaultBytesLength : null
        }, null];
    }
}
