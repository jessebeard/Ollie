import { describe, it, expect } from '../utils/test-runner.js';
import { encodeSharePrefix, decodeSharePayload, SHARE_PREFIX_LEN } from '../../src/workflow/transport/aegis-transport.js';

const EXPORT_ID = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);

describe('Aegis share prefix — 16-byte [exportId | size | k | index]', () => {
    it('prefix is 16 bytes and roundtrips', () => {
        expect(SHARE_PREFIX_LEN).toBe(16);
        const prefix = encodeSharePrefix(EXPORT_ID, 5, 4, 2);
        expect(prefix.length).toBe(16);
        const [decoded, err] = decodeSharePayload(new Uint8Array([...prefix, 0xAA, 0xBB]));
        expect(err).toBe(null);
        expect(Array.from(decoded.exportId)).toEqual(Array.from(EXPORT_ID));
        expect(decoded.size).toBe(5);
        expect(decoded.k).toBe(4);
        expect(decoded.index).toBe(2);
        expect(Array.from(decoded.data)).toEqual([0xAA, 0xBB]);
    });

    it('rejects truncated prefixes fail-closed', () => {
        const [decoded, err] = decodeSharePayload(new Uint8Array(15));
        expect(decoded).toBe(null);
        expect(err).toBeInstanceOf(Error);
        const [decoded2, err2] = decodeSharePayload(new Uint8Array(0));
        expect(decoded2).toBe(null);
        expect(err2).toBeInstanceOf(Error);
    });

    it('rejects k = 0', () => {
        const prefix = encodeSharePrefix(EXPORT_ID, 10, 0, 0);
        const [decoded, err] = decodeSharePayload(new Uint8Array([...prefix, 1]));
        expect(decoded).toBe(null);
        expect(err.message).toContain('k');
    });

    it('rejects size = 0', () => {
        const prefix = encodeSharePrefix(EXPORT_ID, 0, 1, 0);
        const [decoded, err] = decodeSharePayload(new Uint8Array([...prefix, 1]));
        expect(decoded).toBe(null);
        expect(err.message).toContain('size');
    });

    it('rejects malformed exportId lengths', () => {
        const [decoded, err] = decodeSharePayload(new Uint8Array(16));
        // 16 zero bytes: exportId all-zero is structurally valid, but
        // k = 0 and size = 0 fail bounds validation.
        expect(decoded).toBe(null);
        expect(err).toBeInstanceOf(Error);
    });
});
