import { describe, it, expect } from '../../utils/test-runner.js';
import { JpegEncoder } from '../../../src/codec/encoder.js';
import { JpegDecoder } from '../../../src/codec/decoder.js';
import { sealOpaque } from '../../../src/information-theory/steganography/opaque-container.js';
import { StegoEngine } from '../../../src/information-theory/steganography/stego-engine.js';

/** Synthetic single-component (grayscale) coefficient set. */
function syntheticGrayCoefficients(width, height, hSampling = 2, vSampling = 2) {
    const blocksH = width / 8;
    const blocksV = height / 8;
    const blocks = [];
    for (let i = 0; i < blocksH * blocksV; i++) {
        const block = new Int32Array(64);
        block[0] = 100 + (i % 37); // DC
        block[1] = (i % 5) - 2; // a few ACs
        block[2] = (i % 3) - 1;
        blocks.push(block);
    }
    return {
        1: { blocks, blocksH, blocksV, hSampling, vSampling, dcPredictor: 0 },
    };
}

function grayQTables() {
    return new Map([[0, new Array(64).fill(16)]]);
}

describe('Grayscale (single-component) encodeCoefficients', () => {
    it('re-encodes a 2x2-sampled grayscale coefficient set losslessly', async () => {
        const coefficients = syntheticGrayCoefficients(64, 64, 2, 2);
        const output = await new JpegEncoder(90, {}).encodeCoefficients(
            coefficients, grayQTables(), { width: 64, height: 64 }
        );
        expect(output[0]).toBe(0xFF);
        expect(output[1]).toBe(0xD8);
        const [info, err] = await new JpegDecoder().decode(
            new Uint8Array(output), { skipExtraction: true, coefficientsOnly: true }
        );
        expect(err).toBe(null);
        expect(Object.keys(info.coefficients).length).toBe(1);
        expect(info.coefficients[1].blocks.length).toBe(64);
        // DC coefficients survive the re-encode unchanged.
        for (let i = 0; i < 64; i++) {
            expect(info.coefficients[1].blocks[i][0]).toBe(coefficients[1].blocks[i][0]);
        }
    });

    it('re-encodes a 1x1-sampled grayscale coefficient set losslessly', async () => {
        const coefficients = syntheticGrayCoefficients(64, 64, 1, 1);
        const output = await new JpegEncoder(90, {}).encodeCoefficients(
            coefficients, grayQTables(), { width: 64, height: 64 }
        );
        const [info, err] = await new JpegDecoder().decode(
            new Uint8Array(output), { skipExtraction: true, coefficientsOnly: true }
        );
        expect(err).toBe(null);
        expect(Object.keys(info.coefficients).length).toBe(1);
        expect(info.coefficients[1].blocks.length).toBe(64);
    });

    it('embeds a sealed wire into grayscale coefficients and extracts it', async () => {
        const coefficients = syntheticGrayCoefficients(512, 512, 2, 2); // large: capacity ~512 B
        // Densify: StegoEngine capacity counts non-zero ACs, so fill them.
        for (const block of coefficients[1].blocks) {
            for (let i = 1; i < 64; i++) block[i] = ((i * 7 + block[0]) % 11) - 5 || 1;
        }
        const masterKey = new Uint8Array(32).fill(7);
        const payload = new Uint8Array(256).map((_, i) => (i * 3 + 1) % 251);
        const [wire, sealErr] = await sealOpaque(payload, 'gray-test', { masterKey });
        expect(sealErr).toBe(null);
        const stcSeed = 'aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899';
        const output = await new JpegEncoder(90, {
            sealedWire: wire, stcSeed, secretData: payload,
        }).encodeCoefficients(coefficients, grayQTables(), { width: 512, height: 512 });
        const [info, err] = await new JpegDecoder().decode(
            new Uint8Array(output), { skipExtraction: true, coefficientsOnly: true }
        );
        expect(err).toBe(null);
        const blocks = [];
        for (const comp of Object.values(info.coefficients)) blocks.push(...comp.blocks);
        const wires = StegoEngine.extractCandidateWires(blocks, { stcSeed });
        expect(wires.length).toBeGreaterThan(0);
        // extractCandidateWires returns candidates at multiple offsets; the
        // batch extractor unseals each in turn, so membership is the contract.
        expect(wires.some(w => Array.from(w).join() === Array.from(wire).join())).toBe(true);
    });
});
