import { describe, it, expect } from '../utils/test-runner.js';
import { Arbitrary, assertProperty } from '../utils/pbt.js';
import { HygieneStore } from '../../src/workflow/hygiene-store.js';
import { encodeErasure, decodeErasure } from '../../src/information-theory/secret-sharing/cauchy-ec.js';

describe('Workflow dedicated PBT suite', () => {
    it('Property: hygiene ages are always now - stored timestamp', async () => {
        await assertProperty(
            [Arbitrary.integer(0, 100000), Arbitrary.integer(0, 100000)],
            (at, now) => {
                const store = new HygieneStore();
                store.recordExport({ mode: 'stc', shareCount: 2, threshold: 1, at });
                const snap = store.getHygieneSnapshot(now);
                expect(snap.ages.lastExportAgeMs).toBe(now - at);
                expect(snap.exports.length).toBe(1);
            },
            30
        );
    });

    it('Property: hygiene snapshots are frozen for any recorded state', async () => {
        await assertProperty(
            [Arbitrary.integer(0, 255)],
            (len) => {
                const store = new HygieneStore();
                store.recordCredential('rec', { length: len, reuseFlag: len % 2 === 0, totpPresent: len % 3 === 0 });
                const snap = store.getHygieneSnapshot(1);
                expect(Object.isFrozen(snap)).toBe(true);
                expect(Object.isFrozen(snap.records[0])).toBe(true);
                expect(snap.records[0].facts.length).toBe(len);
            },
            30
        );
    });

    it('Metamorphic: any k-subset of Cauchy shares recovers identical bytes', async () => {
        await assertProperty(
            [Arbitrary.integer(1, 200), Arbitrary.integer(1, 4), Arbitrary.integer(0, 1)],
            (size, k, variant) => {
                const data = new Uint8Array(size);
                for (let i = 0; i < size; i++) data[i] = (i * 31 + variant * 7) & 0xff;
                const [chunks, err] = encodeErasure(data, { k, n: k + 2 });
                expect(err).toBe(null);
                // Take the last k chunks (not the first k) — recovery
                // must be subset-invariant.
                const subset = chunks.slice(chunks.length - k);
                const [back, decErr] = decodeErasure(subset, { k, n: k + 2, size });
                expect(decErr).toBe(null);
                expect(Array.from(back)).toEqual(Array.from(data));
            },
            30
        );
    });
});
