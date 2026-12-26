import { describe, it, expect } from '../utils/test-runner.js';
import { VaultSession } from '../../src/workflow/vault-session.js';
import { HygieneStore } from '../../src/workflow/hygiene-store.js';

describe('VaultSession — Layer 2 session lifecycle', () => {
    it('starts locked and unlocks with a vault + password', () => {
        const session = new VaultSession(new HygieneStore());
        expect(session.isUnlocked()).toBe(false);
        expect(session.getVault()).toBe(null);
        const vault = { marker: 'vault-instance' };
        const [ok, err] = session.unlock(vault, 'correct horse battery staple');
        expect(err).toBe(null);
        expect(ok).toBe(true);
        expect(session.isUnlocked()).toBe(true);
        expect(session.getVault()).toBe(vault);
    });

    it('lock() drops the vault and clears hygiene facts', () => {
        const hygiene = new HygieneStore();
        const session = new VaultSession(hygiene);
        session.unlock({ marker: 1 }, 'pw');
        hygiene.recordCredential('rec-1', { length: 12, reuseFlag: false, totpPresent: false });
        expect(hygiene.getHygieneSnapshot(1).records.length).toBe(1);
        session.lock();
        expect(session.isUnlocked()).toBe(false);
        expect(session.getVault()).toBe(null);
        expect(hygiene.getHygieneSnapshot(1).records.length).toBe(0);
    });

    it('unlock rejects empty passwords and non-object vaults', () => {
        const session = new VaultSession(new HygieneStore());
        const [, err] = session.unlock({ marker: 1 }, '');
        expect(err.message).toContain('password');
        const [, err2] = session.unlock(null, 'pw');
        expect(err2.message).toContain('vault');
    });
});
