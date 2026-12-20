import { describe, it, expect } from '../utils/test-runner.js';
import { JpegEncoder } from '../../src/codec/encoder.js';

describe('Capacity Validation', () => {
    function createTestImage(width, height) {
        const data = new Uint8ClampedArray(width * height * 4);
        for (let i = 0; i < data.length; i += 4) {
            // Use random noise for high-frequency content that doesn't compress away
            data[i] = Math.floor(Math.random() * 256);
            data[i + 1] = Math.floor(Math.random() * 256);
            data[i + 2] = Math.floor(Math.random() * 256);
            data[i + 3] = 255;
        }
        return { width, height, data };
    }

    it('should throw error when secret data exceeds capacity', async () => {
        const imageData = createTestImage(8, 8);
        const largeSecret = new Uint8Array(1000);

        const encoder = new JpegEncoder(90, { secretData: largeSecret });

        let errorThrown = false;
        let errorMessage = '';

        try {
            await encoder.encode(imageData);
        } catch (e) {
            errorThrown = true;
            errorMessage = e.message;
        }

        expect(errorThrown).toBe(true);
        expect(errorMessage.includes('exceeds image capacity')).toBe(true);
        expect(errorMessage.includes('1000 bytes')).toBe(true);
    });

    it('should succeed when secret data fits', async () => {
        const imageData = createTestImage(256, 256);
        const smallSecret = new Uint8Array(10);

        const encoder = new JpegEncoder(90, { secretData: smallSecret, password: 'capacity-pw' });

        let success = false;
        try {
            const jpegBytes = await encoder.encode(imageData);
            success = jpegBytes.length > 0;
        } catch (e) {
            success = false;
        }

        expect(success).toBe(true);
    });
});
