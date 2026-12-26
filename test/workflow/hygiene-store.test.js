import { describe, it, expect } from '../utils/test-runner.js';
import { HygieneStore } from '../../src/workflow/hygiene-store.js';

describe('HygieneStore — factual, secret-free, in-memory', () => {
    it('records raw credential facts without secrets', () => {
        const store = new HygieneStore();
        const [ok, err] = store.recordCredential('rec-1', { length: 24, reuseFlag: false, totpPresent: true, entropyBits: 180 });
        expect(err).toBe(null);
        expect(ok).toBe(true);
        const snap = store.getHygieneSnapshot(1000);
        expect(snap.records.length).toBe(1);
        expect(snap.records[0].id).toBe('rec-1');
        expect(snap.records[0].facts.length).toBe(24);
        expect(snap.records[0].facts.totpPresent).toBe(true);
    });

    it('rejects secret-bearing fields', () => {
        const store = new HygieneStore();
        const [, err] = store.recordCredential('rec-1', { length: 12, password: 'hunter2' });
        expect(err.message).toContain('secret');
        const [, err2] = store.recordCredential('rec-2', { length: 12, totpSecret: 'JBSWY3DPEHPK3PXP' });
        expect(err2.message).toContain('secret');
        const [, err3] = store.recordCredential('rec-3', { length: 12, username: 'alice', url: 'https://example.com' });
        expect(err3.message).toContain('secret');
    });

    it('computes staleness age dynamically from timestamps', () => {
        const store = new HygieneStore();
        store.recordExport({ mode: 'stc', shareCount: 3, threshold: 2, at: 10000 });
        store.recordVerification({ mode: 'stc', at: 20000, ok: true });
        const snap = store.getHygieneSnapshot(40000);
        expect(snap.ages.lastExportAgeMs).toBe(30000);
        expect(snap.ages.lastVerifiedAgeMs).toBe(20000);
        expect(snap.exports[0].mode).toBe('stc');
        expect(snap.exports[0].shareCount).toBe(3);
    });

    it('emits events and clears on lock', () => {
        const store = new HygieneStore();
        const seen = [];
        store.on('drillCompleted', (payload) => seen.push(payload));
        store.recordDrill({ mode: 'aegis', at: 5000, passed: true });
        expect(seen.length).toBe(1);
        expect(seen[0].mode).toBe('aegis');
        store.recordCredential('rec-1', { length: 10, reuseFlag: false, totpPresent: false });
        store.clear();
        const snap = store.getHygieneSnapshot(6000);
        expect(snap.records.length).toBe(0);
        expect(snap.drills.length).toBe(0);
        expect(snap.exports.length).toBe(0);
    });

    it('returns frozen, immutable snapshots', () => {
        const store = new HygieneStore();
        store.recordCredential('rec-1', { length: 12, reuseFlag: false, totpPresent: false });
        store.recordExport({ mode: 'stc', shareCount: 2, threshold: 1, at: 100 });
        const snap = store.getHygieneSnapshot(200);
        expect(Object.isFrozen(snap)).toBe(true);
        expect(Object.isFrozen(snap.records)).toBe(true);
        expect(Object.isFrozen(snap.records[0])).toBe(true);
        expect(Object.isFrozen(snap.records[0].facts)).toBe(true);
        expect(Object.isFrozen(snap.exports)).toBe(true);
        expect(Object.isFrozen(snap.ages)).toBe(true);
    });

    it('rejects invalid mode values', () => {
        const store = new HygieneStore();
        const [, err] = store.recordExport({ mode: 'zip', shareCount: 1, threshold: 1, at: 1 });
        expect(err.message).toContain('mode');
    });
});
