import { describe, it, expect } from '../../utils/test-runner.js';
import { encodePolar, decodePolarCA_SCL8, computePolarInfoPositions, POLAR_N, POLAR_K_TOT } from '../../../src/information-theory/steganography/aegis-polar.js';
import { computeLatticeLlr } from '../../../src/information-theory/steganography/aegis-lattice.js';
import { crc16Sdlc } from '../../../src/utils/aegis-math.js';

function headerBitsOf(bytes) {
    const bits = new Uint8Array(168);
    for (let i = 0; i < 168; i++) bits[i] = (bytes[Math.floor(i / 8)] >>> (7 - (i % 8))) & 1;
    return bits;
}

// 21-byte header per Phase 5 spec (buildBootstrapHeader updates to this in Phase 5).
function makeHeader(profileId, ciphertextLen) {
    const bytes = new Uint8Array(21);
    for (let i = 0; i < 16; i++) bytes[i] = (i * 7 + 3) & 0xff;
    bytes[16] = (5 << 4) | (profileId & 0x0F);
    bytes[17] = ciphertextLen & 0xFF;
    bytes[18] = (ciphertextLen >>> 8) & 0xFF;
    const crc = crc16Sdlc(bytes.subarray(0, 19));
    bytes[19] = crc & 0xFF;
    bytes[20] = (crc >>> 8) & 0xFF;
    return bytes;
}

function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
        a |= 0; a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function gaussian(rnd) {
    let u = 0, v = 0;
    while (u === 0) u = rnd();
    v = rnd();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

describe('Polar (512, 168) encoder / CA-SCL8 decoder', () => {
    it('info positions: 168 distinct, sorted ascending, highest weights', () => {
        const positions = computePolarInfoPositions();
        expect(positions.length).toBe(POLAR_K_TOT);
        expect(new Set(Array.from(positions)).size).toBe(POLAR_K_TOT);
        for (let i = 1; i < positions.length; i++) expect(positions[i]).toBeGreaterThan(positions[i - 1]);
        expect(Array.from(positions).includes(511)).toBe(true); // highest-weight index
    });

    it('noiseless roundtrip: hard LLRs recover the header exactly', async () => {
        const header = makeHeader(1, 3000);
        const [coded, encErr] = encodePolar(headerBitsOf(header));
        expect(encErr).toBe(null);
        expect(coded.length).toBe(POLAR_N);
        const llrs = new Float64Array(POLAR_N);
        for (let i = 0; i < POLAR_N; i++) llrs[i] = coded[i] === 0 ? 12 : -12;
        const [decoded, err] = decodePolarCA_SCL8(llrs);
        expect(err).toBe(null);
        expect(Array.from(decoded)).toEqual(Array.from(header));
    });

    it('single-bit and multi-bit flips are corrected', () => {
        const header = makeHeader(0, 512);
        const [coded] = encodePolar(headerBitsOf(header));
        const llrs = new Float64Array(POLAR_N);
        for (let i = 0; i < POLAR_N; i++) llrs[i] = coded[i] === 0 ? 12 : -12;
        for (const idx of [0, 100, 511]) llrs[idx] = -llrs[idx]; // flip 3 hard decisions
        const [decoded, err] = decodePolarCA_SCL8(llrs);
        expect(err).toBe(null);
        expect(Array.from(decoded)).toEqual(Array.from(header));
    });

    it('corrupted CRC is rejected with ERR_HEADER_AUTH_FAILED', () => {
        const header = makeHeader(1, 256);
        header[19] ^= 0xFF; // break CRC without touching other framing
        const [coded] = encodePolar(headerBitsOf(header));
        const llrs = new Float64Array(POLAR_N);
        for (let i = 0; i < POLAR_N; i++) llrs[i] = coded[i] === 0 ? 12 : -12;
        const [decoded, err] = decodePolarCA_SCL8(llrs);
        expect(decoded).toBe(null);
        expect(err.code).toBe('ERR_HEADER_AUTH_FAILED');
    });

    it('Monte Carlo at QF 60 and QF 55 (gamma_boot = 2.25, delta = 18): pass rate >= 99.5%', () => {
        const header = makeHeader(0, 2000);
        const [coded] = encodePolar(headerBitsOf(header));
        const trials = 200;
        for (const qRx of [9, 10]) { // QF60 Q[1]=9, QF55 Q[1]=10
            const rnd = mulberry32(1000 + qRx);
            let passes = 0;
            for (let t = 0; t < trials; t++) {
                const llrs = new Float64Array(POLAR_N);
                for (let i = 0; i < POLAR_N; i++) {
                    const pHat = (coded[i] === 1 ? 9 : 0) + gaussian(rnd) * Math.sqrt((qRx * qRx) / 12 + 0.1225);
                    llrs[i] = computeLatticeLlr(pHat, 0, 18.0, qRx);
                }
                const [decoded, err] = decodePolarCA_SCL8(llrs);
                if (!err && decoded && Array.from(decoded).every((v, idx) => v === header[idx])) passes++;
            }
            expect(passes / trials).toBeGreaterThanOrEqual(0.995);
        }
    });

    it('rejects malformed inputs (fail closed)', () => {
        expect(encodePolar(new Uint8Array(167))[1]).toBeInstanceOf(Error);
        const bad = new Uint8Array(168); bad[3] = 2;
        expect(encodePolar(bad)[1]).toBeInstanceOf(Error);
        expect(decodePolarCA_SCL8(new Float64Array(511))[1]).toBeInstanceOf(Error);
        const nanLlrs = new Float64Array(POLAR_N); nanLlrs[5] = NaN;
        expect(decodePolarCA_SCL8(nanLlrs)[1]).toBeInstanceOf(Error);
    });

    it('CA-SCL8 decode of 512 bits completes in under 50 ms', () => {
        const header = makeHeader(1, 1024);
        const [coded] = encodePolar(headerBitsOf(header));
        const llrs = new Float64Array(POLAR_N);
        for (let i = 0; i < POLAR_N; i++) llrs[i] = coded[i] === 0 ? 8 : -8;
        const start = Date.now();
        const [, err] = decodePolarCA_SCL8(llrs);
        expect(err).toBe(null);
        expect(Date.now() - start).toBeLessThan(50);
    });
});
