import { describe, it, expect } from '../utils/test-runner.js';
import { Arbitrary, assertProperty } from '../utils/pbt.js';
import {
    MANIFEST_FORMAT,
    MANIFEST_VERSION,
    MANIFEST_TUPLE_LENGTH,
    createManifest,
    canonicalManifestBytes,
    verifyManifest,
    bindChunkRecords,
    validateManifestStructure,
    packManifest,
    unpackManifest
} from '../../src/information-theory/steganography/carrier-manifest.js';
import { crc32 } from '../../src/utils/crc32.js';

const PASSWORD = 'correct horse battery staple';

function chunkRecords(n) {
    return Array.from({ length: n }, (_, i) => ({
        startIndex: i,
        count: 1,
        checksum: crc32(new TextEncoder().encode(`chunk-${i}-payload`))
    }));
}

function chunkDataRecords(n) {
    return Array.from({ length: n }, (_, i) => ({
        index: i,
        data: new TextEncoder().encode(`chunk-${i}-payload`)
    }));
}

async function buildSample(overrides = {}) {
    const [manifest, err] = await createManifest({
        chunkSetId: '00000000-0000-4000-8000-000000000001',
        records: chunkRecords(3),
        revision: 7,
        password: PASSWORD,
        ...overrides
    });
    expect(err).toBe(null);
    return manifest;
}

describe('carrier manifest structure', () => {

    it('declares the frozen format identity', () => {
        expect(MANIFEST_FORMAT).toBe('ollie-manifest');
        expect(MANIFEST_VERSION).toBe(1);
    });

    it('builds a complete manifest with mac and kdf block', async () => {
        const m = await buildSample();

        if (m.format !== 'ollie-manifest' || m.version !== 1) throw new Error('bad format identity');
        if (m.chunkSetId !== '00000000-0000-4000-8000-000000000001') throw new Error('id lost');
        if (m.total !== 3 || !Array.isArray(m.entries) || m.entries.length !== 3) throw new Error('entries wrong');
        if (m.revision !== 7) throw new Error('revision lost');
        if (typeof m.created !== 'string') throw new Error('created missing');
        if (typeof m.mac !== 'string' || m.mac.length === 0) throw new Error('mac missing');
        if (!m.kdf || m.kdf.algo !== 'ARGON2ID' ||
            !Number.isInteger(m.kdf.passes) || !Number.isInteger(m.kdf.memorySize) ||
            !Number.isInteger(m.kdf.parallelism) || typeof m.kdf.salt !== 'string') {
            throw new Error('kdf block malformed');
        }
        for (let i = 0; i < 3; i++) {
            if (m.entries[i].startIndex !== i || m.entries[i].count !== 1) throw new Error('entry ranges must be contiguous');
        }
    });
});

describe('carrier manifest canonical serialization', () => {

    it('is deterministic and excludes the mac field from MAC input', async () => {
        const m = await buildSample();
        const [a, errA] = canonicalManifestBytes(m);
        const [b, errB] = canonicalManifestBytes(m);
        expect(errA).toBe(null);
        expect(errB).toBe(null);

        expect(Array.from(a)).toEqual(Array.from(b));

        const text = new TextDecoder().decode(a);
        if (text.includes('"mac"')) throw new Error('mac must not cover itself');
        // Fixed key order pinned by spec section 6.3
        const order = ['format', 'version', 'chunkSetId', 'total', 'revision', 'created', 'entries', 'kdf'];
        let cursor = -1;
        for (const key of order) {
            const at = text.indexOf(`"${key}"`);
            if (at < cursor) throw new Error(`key "${key}" out of canonical order`);
            cursor = at;
        }
    });
});

describe('carrier manifest verification', () => {

    it('verifies under the correct password and rejects a wrong one', async () => {
        const m = await buildSample();

        const [ok, okErr] = await verifyManifest(m, PASSWORD);
        expect(okErr).toBe(null);
        expect(ok).toBe(true);

        const [bad] = await verifyManifest(m, 'wrong password');
        expect(bad).toBe(false);
    });

    it('fails closed when any protected field is tampered', async () => {
        const mutations = [
            (m) => { m.version = 2; },
            (m) => { m.chunkSetId = 'ffffffff-0000-4000-8000-000000000001'; },
            (m) => { m.total = 4; },
            (m) => { m.revision = 8; },
            (m) => { m.created = '1999-01-01T00:00:00.000Z'; },
            (m) => { m.entries[1].checksum = (m.entries[1].checksum + 1) >>> 0; },
            (m) => { m.kdf.passes = m.kdf.passes + 1; },
            (m) => { m.mac = m.mac.slice(0, -2) + (m.mac.endsWith('AA') ? 'BB' : 'AA'); }
        ];

        for (let i = 0; i < mutations.length; i++) {
            const m = await buildSample();
            mutations[i](m);
            // Rejection is either an explicit false or a tuple error from
            // structural validation - both are fail-closed outcomes.
            const [ok, verr] = await verifyManifest(m, PASSWORD);
            if (!(ok === false || (ok === null && verr instanceof Error))) {
                throw new Error(`mutation #${i} was accepted by verification`);
            }
        }
    });

    it('rejects structurally invalid manifests via tuple before MAC work', async () => {
        const base = await buildSample();

        const cases = [];
        cases.push({ ...base, format: 'other-format' });
        cases.push({ ...base, version: 99 });
        cases.push({ ...base, total: 0 });
        cases.push({ ...base, entries: [] });
        cases.push({
            ...base,
            kdf: { ...base.kdf, passes: 1 }   // below enforced floor
        });
        cases.push({
            ...base,
            entries: [...base.entries].reverse()     // duplicate/out-of-order indices
        });
        cases.push({ ...base, mac: '' });

        for (const bad of cases) {
            if (validateManifestStructure(bad) === null) {
                throw new Error('structurally invalid manifest passed validation');
            }
            const [ok, err] = await verifyManifest(bad, PASSWORD);
            if (ok !== null && ok !== false) throw new Error('invalid manifest verified');
            if (!(err instanceof Error) && ok !== false) {
                throw new Error('expected tuple error or false, never silent success');
            }
        }

        if (validateManifestStructure(base) !== null) {
            throw new Error('valid manifest rejected by structural validation');
        }
    });
});

describe('carrier manifest chunk binding', () => {

    it('accepts records that match the manifest exactly', async () => {
        const m = await buildSample();
        const [bindErr] = bindChunkRecords(chunkDataRecords(3), m);
        expect(bindErr).toBe(null);
    });

    it('rejects mismatched checksums, indices, and counts', async () => {
        const m = await buildSample();

        const wrongData = chunkDataRecords(3);
        wrongData[2] = { index: 2, data: new TextEncoder().encode('chunk-2-TAMPERED') };
        const [, errChecksum] = bindChunkRecords(wrongData, m);
        if (!(errChecksum instanceof Error)) throw new Error('checksum divergence accepted');

        const extraRecord = [...chunkDataRecords(3), { index: 3, data: new Uint8Array([1]) }];
        const [, errCount] = bindChunkRecords(extraRecord, m);
        if (!(errCount instanceof Error)) throw new Error('count mismatch accepted');

        const swapped = chunkDataRecords(3);
        swapped[0] = { index: 1, data: new TextEncoder().encode('chunk-0-payload') };
        const [, errIndex] = bindChunkRecords(swapped, m);
        if (!(errIndex instanceof Error)) throw new Error('index swap accepted');
    });

    describe('PBT & Metamorphic Tamper Resistance', () => {
        it('MR-manifest-tamper: flipping any character in the MAC causes verification failure', async () => {
            const m = await buildSample();
            const originalMac = m.mac;

            // Test characters that directly encode payload bytes (excluding the last partial padding char and '=')
            const maxPayloadChar = (originalMac.indexOf('=') !== -1)
                ? originalMac.indexOf('=') - 2
                : originalMac.length - 2;

            await assertProperty(
                [Arbitrary.integer(0, maxPayloadChar)],
                async (charPos) => {
                    // Mutate a single char in the hex/base64 MAC string
                    const corruptedChar = originalMac[charPos] === 'a' ? 'b' : 'a';
                    const corruptedMac = originalMac.slice(0, charPos) + corruptedChar + originalMac.slice(charPos + 1);
                    const corruptedManifest = { ...m, mac: corruptedMac };

                    const [verified, err] = await verifyManifest(corruptedManifest, PASSWORD);
                    expect(verified).toBe(false);
                },
                30
            );
        });

        it('Property: wrong password unconditionally fails verification', async () => {
            const m = await buildSample();
            await assertProperty(
                [Arbitrary.string(1, 30)],
                async (wrongPass) => {
                    if (wrongPass === PASSWORD) return;
                    const [verified] = await verifyManifest(m, wrongPass);
                    expect(verified).toBe(false);
                },
                30
            );
        });

        it('Property: tampering chunk records invalidates manifest verification', async () => {
            const m = await buildSample();
            await assertProperty(
                [Arbitrary.integer(0, 2), Arbitrary.integer(1, 1000)],
                async (entryIdx, delta) => {
                    const tamperedEntries = JSON.parse(JSON.stringify(m.entries));
                    tamperedEntries[entryIdx].checksum = (tamperedEntries[entryIdx].checksum + delta) >>> 0;
                    const tamperedManifest = { ...m, entries: tamperedEntries };

                    const [verified] = await verifyManifest(tamperedManifest, PASSWORD);
                    expect(verified).toBe(false);
                },
                30
            );
        });
    });

    describe('Format v4.1 positional array manifest serialization (Rule 16)', () => {
        it('packs and losslessly unpacks a manifest positional tuple', async () => {
            const m = await buildSample();
            const [tuple, packErr] = packManifest(m);
            expect(packErr).toBe(null);
            expect(Array.isArray(tuple)).toBe(true);
            expect(tuple.length).toBe(MANIFEST_TUPLE_LENGTH);

            // Invariant: tuple serialization contains zero labeled JSON dictionary keys
            const serialized = JSON.stringify(tuple);
            expect(serialized.includes('"format"')).toBe(false);
            expect(serialized.includes('"chunkSetId"')).toBe(false);
            expect(serialized.includes('"total"')).toBe(false);
            expect(serialized.includes('"entries"')).toBe(false);
            expect(serialized.includes('"checksum"')).toBe(false);
            expect(serialized.includes('"kdf"')).toBe(false);

            const [unpacked, unpackErr] = unpackManifest(tuple);
            expect(unpackErr).toBe(null);
            expect(unpacked.format).toBe(m.format);
            expect(unpacked.version).toBe(m.version);
            expect(unpacked.chunkSetId).toBe(m.chunkSetId);
            expect(unpacked.total).toBe(m.total);
            expect(unpacked.revision).toBe(m.revision);
            expect(unpacked.created).toBe(m.created);
            expect(unpacked.entries).toEqual(m.entries);
            expect(unpacked.kdf).toEqual(m.kdf);
            expect(unpacked.mac).toBe(m.mac);
        });

        it('verifies a manifest directly from its positional tuple', async () => {
            const m = await buildSample();
            const [tuple] = packManifest(m);
            const [verified, vErr] = await verifyManifest(tuple, PASSWORD);
            expect(vErr).toBe(null);
            expect(verified).toBe(true);

            const [bad] = await verifyManifest(tuple, 'wrong password');
            expect(bad).toBe(false);
        });

        it('fails closed when positional tuple is truncated or corrupted', () => {
            const truncated = ['ollie-manifest', 1, 'set-id'];
            const [res, err] = unpackManifest(truncated);
            expect(res).toBe(null);
            expect(err instanceof Error).toBe(true);

            const wrongType = ['ollie-manifest', 1, 12345, 3, 0, '2026-11-01', [], null, null, null, 'mac'];
            const [res2, err2] = unpackManifest(wrongType);
            expect(res2).toBe(null);
            expect(err2 instanceof Error).toBe(true);
        });
    });
});

describe('Manifest MAC key via Argon2id + HKDF (F-01 batch)', () => {
    const argonKdf = (saltB64) => ({
        algo: 'ARGON2ID', passes: 3, memorySize: 65536, parallelism: 1, salt: saltB64
    });
    it('createManifest signs with Argon2id-derived MAC key and verifies', async () => {
        const { bytesToBase64 } = await import('../../src/utils/encoding.js');
        const { generateSalt } = await import('../../src/information-theory/cryptography/crypto-provider.js');
        const [salt] = await generateSalt();
        const [manifest, err] = await createManifest({
            chunkSetId: 'hkdf-manifest-test', records: [{ startIndex: 0, count: 1, checksum: 42 }], revision: 1,
            password: 'pw', kdf: argonKdf(bytesToBase64(salt))
        });
        expect(err).toBe(null);
        expect(manifest.kdf.algo).toBe('ARGON2ID');
        const [ok, vErr] = await verifyManifest(manifest, 'pw');
        expect(vErr).toBe(null);
        expect(ok).toBe(true);
    });
    it('createManifest rejects below-floor Argon2id kdf parameters', async () => {
        const { bytesToBase64 } = await import('../../src/utils/encoding.js');
        const [, err] = await createManifest({
            chunkSetId: 'hkdf-floor-test', records: [{ index: 0, checksum: 1 }], revision: 0,
            password: 'pw', kdf: argonKdf(bytesToBase64(new Uint8Array(16).fill(1)))
                && { algo: 'ARGON2ID', passes: 1, memorySize: 65536, parallelism: 1, salt: bytesToBase64(new Uint8Array(16).fill(1)) }
        });
        expect(err instanceof Error).toBe(true);
    });
    it('deriveMacKey rejects a legacy PBKDF2 kdf block', async () => {
        const { deriveMacKey } = await import('../../src/information-theory/steganography/carrier-manifest.js');
        const [, err] = await deriveMacKey('pw', { algo: 'PBKDF2-SHA256', iterations: 600000, salt: 'AAAAAAAAAAAAAAAAAAAAAA==' });
        expect(err instanceof Error).toBe(true);
    });
});
describe('F-11: per-carrier range chunk binding', () => {
    const stripe = (i) => new TextEncoder().encode(`stripe-${i}-payload`);
    const concat = (...parts) => {
        const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
        let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
        return out;
    };
    const rangeRecords = () => [
        { startIndex: 0, count: 2, checksum: crc32(concat(stripe(0), stripe(1))) },
        { startIndex: 2, count: 1, checksum: crc32(stripe(2)) }
    ];
    const stripeRecords = () => [0, 1, 2].map(i => ({ index: i, data: stripe(i) }));

    it('createManifest builds total from range counts and packs 3-tuples', async () => {
        const m = await buildSample({ records: rangeRecords() });
        expect(m.total).toBe(3);
        expect(m.entries).toHaveLength(2);
        expect(m.entries[0]).toEqual({ startIndex: 0, count: 2, checksum: rangeRecords()[0].checksum });
        const [packed] = packManifest(m);
        expect(packed[6]).toEqual([
            [0, 2, rangeRecords()[0].checksum],
            [2, 1, rangeRecords()[1].checksum]
        ]);
        const [unpacked, err] = unpackManifest(packed);
        expect(err).toBe(null);
        expect(unpacked.entries).toEqual(m.entries);
    });

    it('bindChunkRecords verifies reassembled carrier buffers', async () => {
        const m = await buildSample({ records: rangeRecords() });
        const [, err] = bindChunkRecords(stripeRecords(), m);
        expect(err).toBe(null);
    });

    it('bindChunkRecords rejects a tampered stripe inside a complete carrier', async () => {
        const m = await buildSample({ records: rangeRecords() });
        const records = stripeRecords();
        records[1] = { index: 1, data: new TextEncoder().encode('stripe-1-TAMPERED') };
        const [, err] = bindChunkRecords(records, m);
        expect(err instanceof Error).toBe(true);
    });

    it('subset mode binds fully-present carriers and skips incomplete ones', async () => {
        const m = await buildSample({ records: rangeRecords() });
        const [, errPartial] = bindChunkRecords(stripeRecords().slice(0, 1), m, { subset: true });
        expect(errPartial).toBe(null);
        const [, errCarrier] = bindChunkRecords(stripeRecords().slice(0, 2), m, { subset: true });
        expect(errCarrier).toBe(null);
        const [, errBad] = bindChunkRecords([{ index: 0, data: stripe(0) }, { index: 1, data: new TextEncoder().encode('bad') }], m, { subset: true });
        expect(errBad instanceof Error).toBe(true);
    });

    it('strict mode rejects incomplete stripe sets', async () => {
        const m = await buildSample({ records: rangeRecords() });
        const [, err] = bindChunkRecords(stripeRecords().slice(0, 2), m);
        expect(err instanceof Error).toBe(true);
    });

    it('F-18: validateManifestStructure rejects malformed ec fields', async () => {
        const base = await buildSample();
        const badK = { ...base, ec: { k: 0, n: 3, size: 100 } };
        expect(validateManifestStructure(badK) instanceof Error).toBe(true);
        const badOrder = { ...base, ec: { k: 4, n: 3, size: 100 } };
        expect(validateManifestStructure(badOrder) instanceof Error).toBe(true);
        const badSize = { ...base, ec: { k: 2, n: 3, size: -1 } };
        expect(validateManifestStructure(badSize) instanceof Error).toBe(true);
        const good = { ...base, ec: { k: 2, n: 3, size: 100 } };
        expect(validateManifestStructure(good)).toBe(null);
    });
});
