import { describe, it, expect } from '../utils/test-runner.js';
import { JpegEncoder } from '../../src/codec/encoder.js';
import { StcBatchTransport } from '../../src/workflow/transport/stc-batch-transport.js';
import { AegisTransport } from '../../src/workflow/transport/aegis-transport.js';
import { Q_SIM_SOCIAL, Q_OUT_92_LUMA } from '../../src/algebraic/discrete-cosine/aegis-constants.js';

function syntheticRgba(width, height, seed) {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const idx = (y * width + x) * 4;
        if ((x + y) % 4 === 0) {
            const g = Math.floor((y / height) * 60 + 180);
            data[idx] = g; data[idx + 1] = g + 10; data[idx + 2] = g + 20;
        } else {
            const tx = ((Math.floor(x / 8) + Math.floor(y / 8)) % 2 === 0) ? 60 : 200;
            data[idx] = tx; data[idx + 1] = (tx * 2) % 256; data[idx + 2] = 255 - tx;
        }
        data[idx + 3] = 255;
    }
    void seed;
    return { data, width, height };
}

async function makeCarrier(name, width = 512, height = 512) {
    const jpeg = await new JpegEncoder(92).encode(syntheticRgba(width, height, 1));
    return { name, data: new Uint8Array(jpeg) };
}

function deterministicPayload(length, seed = 0xBEEF) {
    const out = new Uint8Array(length);
    let state = seed >>> 0;
    for (let i = 0; i < length; i++) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        out[i] = (state >>> 24) & 0xFF;
    }
    return out;
}

describe('StcBatchTransport — uniform JPEG-bytes contract', () => {
    it('roundtrips vault bytes across two carriers', async () => {
        const transport = new StcBatchTransport();
        const carriers = [await makeCarrier('carrier-1.jpg'), await makeCarrier('carrier-2.jpg')];
        const payload = deterministicPayload(200);
        const [outputs, err] = await transport.embed({ vaultBytes: payload, carriers, password: 'transport-password-1', filename: 'vault.bin' });
        expect(err).toBe(null);
        expect(outputs.length).toBe(2);
        expect(outputs[0].data).toBeInstanceOf(Uint8Array);
        const [back, backErr] = await transport.extract({ carriers: outputs, password: 'transport-password-1' });
        expect(backErr).toBe(null);
        expect(Array.from(back)).toEqual(Array.from(payload));
    }, { timeout: 120000 });

    it('wrong password fails closed', async () => {
        const transport = new StcBatchTransport();
        const carriers = [await makeCarrier('carrier-1.jpg'), await makeCarrier('carrier-2.jpg')];
        const [outputs] = await transport.embed({ vaultBytes: deterministicPayload(100), carriers, password: 'right-password' });
        const [back, err] = await transport.extract({ carriers: outputs, password: 'wrong-password' });
        expect(back).toBe(null);
        expect(err).toBeInstanceOf(Error);
    }, { timeout: 120000 });
});

describe('AegisTransport — JPEG bytes in, one share per carrier', () => {
    it('roundtrips vault bytes (FORTRESS, 100 bytes, single carrier)', async () => {
        const transport = new AegisTransport();
        const carrier = await makeCarrier('aegis-1.jpg');
        const payload = deterministicPayload(100);
        const [outputs, err] = await transport.embed({ vaultBytes: payload, carriers: [carrier], password: 'aegis-password-1', profile: 'fortress' });
        expect(err).toBe(null);
        expect(outputs.length).toBe(1);
        const [back, backErr] = await transport.extract({ carriers: outputs, password: 'aegis-password-1' });
        expect(backErr).toBe(null);
        expect(Array.from(back)).toEqual(Array.from(payload));
    }, { timeout: 120000 });

    it('roundtrips with threshold < carrier count (erasure)', async () => {
        const transport = new AegisTransport();
        const carriers = [await makeCarrier('aegis-1.jpg'), await makeCarrier('aegis-2.jpg'), await makeCarrier('aegis-3.jpg')];
        const payload = deterministicPayload(100);
        const [outputs, err] = await transport.embed({ vaultBytes: payload, carriers, password: 'aegis-password-2', profile: 'vault', threshold: 2 });
        expect(err).toBe(null);
        const [back, backErr] = await transport.extract({ carriers: outputs.slice(0, 2), password: 'aegis-password-2', threshold: 2 });
        expect(backErr).toBe(null);
        expect(Array.from(back)).toEqual(Array.from(payload));
    }, { timeout: 120000 });

    it('wrong password fails closed', async () => {
        const transport = new AegisTransport();
        const [outputs] = await transport.embed({ vaultBytes: deterministicPayload(100), carriers: [await makeCarrier('aegis-1.jpg')], password: 'right', profile: 'vault' });
        const [back, err] = await transport.extract({ carriers: outputs, password: 'wrong' });
        expect(back).toBe(null);
        expect(err).toBeInstanceOf(Error);
    }, { timeout: 120000 });

    it('small payload + high threshold (size=5, k=4) roundtrips', async () => {
        const transport = new AegisTransport();
        const carriers = [await makeCarrier('s1.jpg'), await makeCarrier('s2.jpg'), await makeCarrier('s3.jpg'), await makeCarrier('s4.jpg')];
        const payload = new Uint8Array([10, 20, 30, 40, 50]);
        const [outputs, err] = await transport.embed({ vaultBytes: payload, carriers, password: 'small-high-k', profile: 'vault', threshold: 4 });
        expect(err).toBe(null);
        const [back, backErr] = await transport.extract({ carriers: outputs, password: 'small-high-k' });
        expect(backErr).toBe(null);
        expect(Array.from(back)).toEqual(Array.from(payload));
    }, { timeout: 120000 });

    it('mixed shares from two exports fail closed', async () => {
        const transport = new AegisTransport();
        const [outA] = await transport.embed({ vaultBytes: deterministicPayload(50), carriers: [await makeCarrier('m1.jpg'), await makeCarrier('m2.jpg')], password: 'mixed-pw', profile: 'vault' });
        const [outB] = await transport.embed({ vaultBytes: deterministicPayload(50, 7), carriers: [await makeCarrier('m3.jpg'), await makeCarrier('m4.jpg')], password: 'mixed-pw', profile: 'vault' });
        const [back, err] = await transport.extract({ carriers: [outA[0], outB[0]], password: 'mixed-pw' });
        expect(back).toBe(null);
        expect(err.message).toContain('mixed exports');
    }, { timeout: 120000 });

    it('duplicate share indices fail closed', async () => {
        const transport = new AegisTransport();
        const [outputs] = await transport.embed({ vaultBytes: deterministicPayload(50), carriers: [await makeCarrier('d1.jpg'), await makeCarrier('d2.jpg')], password: 'dup-pw', profile: 'vault' });
        const [back, err] = await transport.extract({ carriers: [outputs[0], outputs[0]], password: 'dup-pw' });
        expect(back).toBe(null);
        expect(err.message).toContain('duplicate share index');
    }, { timeout: 120000 });

    it('malformed carriers fail closed with a tuple, not a throw', async () => {
        const transport = new StcBatchTransport();
        const [out, err] = await transport.embed({ vaultBytes: deterministicPayload(10), carriers: [{ name: 'bad.jpg', data: 'not-bytes' }], password: 'pw' });
        expect(out).toBe(null);
        expect(err).toBeInstanceOf(Error);
        expect(err.message).toContain('carrier must be');
    });

    it('does not mutate the shared quantization constants', async () => {
        const socialBefore = Array.from(Q_SIM_SOCIAL);
        const outBefore = Array.from(Q_OUT_92_LUMA);
        const transport = new AegisTransport();
        const [outputs, err] = await transport.embed({ vaultBytes: deterministicPayload(100), carriers: [await makeCarrier('aegis-1.jpg')], password: 'const-check', profile: 'vault' });
        expect(err).toBe(null);
        expect(outputs.length).toBe(1);
        expect(Array.from(Q_SIM_SOCIAL)).toEqual(socialBefore);
        expect(Array.from(Q_OUT_92_LUMA)).toEqual(outBefore);
    }, { timeout: 120000 });
});
