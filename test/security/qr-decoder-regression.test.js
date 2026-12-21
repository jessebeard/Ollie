import { describe, it, expect } from '../utils/test-runner.js';
import { encodeQR } from '../../src/codec/qr-encoder.js';
import { decodeQR } from '../../src/codec/qr-decoder.js';

/**
 * PINNED REGRESSION — QR decoder fails clean roundtrips at scale >= 2.
 *
 * Found by test/fuzz/qr-fuzz.mjs at seed 42004, scale 25 (2026-12-21).
 * This test is expected to FAIL until the decoder sampling bug is fixed.
 * It pins the exact failing input; improved tests may supersede it.
 *
 * Payload (26 bytes, QR version 2, 25x25 modules):
 *   [19, 242, 47, 213, 61, 87, 170, 60, 65, 113, 252, 160, 120, 50,
 *    128, 143, 68, 222, 114, 233, 45, 38, 170, 52, 250, 245]
 * Symptom: decodeQR returns
 *   'qr-rs: reed-solomon: error locator degree does not match number of roots'
 * at scales 2 and 3 (scale 1 decodes). The input is a clean
 * encode -> synthesize -> decode roundtrip with no corruption, so the
 * corruption is in decoder module sampling/extraction at scale >= 2.
 */

const FAILING_PAYLOAD = new Uint8Array([
    19, 242, 47, 213, 61, 87, 170, 60, 65, 113,
    252, 160, 120, 50, 128, 143, 68, 222, 114, 233,
    45, 38, 170, 52, 250, 245,
]);

/** Render a QR matrix to an RGBA pixel image at the given module scale. */
function synthesize(matrix, scale) {
    const quiet = 4;
    const dim = (matrix.size + quiet * 2) * scale;
    const data = new Uint8ClampedArray(dim * dim * 4).fill(255);
    for (let r = 0; r < matrix.size; r++) {
        for (let c = 0; c < matrix.size; c++) {
            if (!matrix.modules[r * matrix.size + c]) continue;
            for (let py = 0; py < scale; py++) {
                for (let px = 0; px < scale; px++) {
                    const y = (r + quiet) * scale + py;
                    const x = (c + quiet) * scale + px;
                    const i = (y * dim + x) * 4;
                    data[i] = 0; data[i + 1] = 0; data[i + 2] = 0;
                }
            }
        }
    }
    return { data, width: dim, height: dim };
}

describe('QR decoder regression: scale >= 2 clean roundtrip', () => {
    it('decodes the pinned payload byte-exactly at scales 1-4', async () => {
        const matrix = encodeQR(FAILING_PAYLOAD);
        expect(matrix.size).toBe(25); // QR version 2
        for (const scale of [1, 2, 3, 4]) {
            const [result, err] = await decodeQR(synthesize(matrix, scale));
            expect(err).toBe(null);
            expect(result).not.toBe(null);
            expect(Array.from(result.bytes)).toEqual(Array.from(FAILING_PAYLOAD));
        }
    });
});
