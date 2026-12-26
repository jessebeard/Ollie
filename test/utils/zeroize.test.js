import { describe, it, expect } from '../utils/test-runner.js';
import { zeroizeBytes } from '../../src/utils/zeroize.js';

describe('zeroizeBytes', () => {
    it('overwrites every byte with zero', () => {
        const buf = new Uint8Array([1, 2, 3, 255, 0, 128]);
        zeroizeBytes(buf);
        expect(Array.from(buf)).toEqual([0, 0, 0, 0, 0, 0]);
    });

    it('is a no-op for non-Uint8Array input (fail soft, never throw)', () => {
        zeroizeBytes(null);
        zeroizeBytes(undefined);
        zeroizeBytes(new Array(4).fill(1));
        expect(true).toBe(true);
    });
});
