'use strict';
/**
 * Layer 2 — vault session lifecycle.
 *
 * The session owns the *unlocked* state (vault instance reference,
 * lock timeout) on top of the Layer 1 vault format. It deliberately
 * does not duplicate Layer 1 crypto: the vault's own credential
 * handling stays in `src/structures/vault/`. Locking drops all
 * references and clears the hygiene store.
 *
 * Note: JavaScript strings are immutable and cannot be zeroized, so
 * the session never retains the password beyond the unlock call —
 * callers pass the password to Layer 1 operations directly. Locking
 * guarantees reference release and hygiene clearance, which is the
 * strongest guarantee available in this runtime.
 *
 * @module src/workflow/vault-session
 */
import { HygieneStore } from './hygiene-store.js';

export class VaultSession {
    /**
     * @param {HygieneStore} [hygiene] - Hygiene store cleared on lock
     */
    constructor(hygiene = new HygieneStore()) {
        /** @type {Object|null} */
        this._vault = null;
        this._hygiene = hygiene;
        /** @type {any} */
        this._lockTimer = null;
    }

    /** @returns {HygieneStore} */
    get hygiene() {
        return this._hygiene;
    }

    /** @returns {boolean} */
    isUnlocked() {
        return this._vault !== null;
    }

    /**
     * @returns {Object|null} The unlocked vault instance, or null when locked
     */
    getVault() {
        return this._vault;
    }

    /**
     * Unlocks the session with a vault instance. An optional
     * `timeoutMs` auto-locks after the given idle duration.
     *
     * @param {Object} vault - Layer 1 vault instance
     * @param {string} password - Required non-empty credential
     * @param {{timeoutMs?: number}} [options]
     * @returns {[boolean, Error|null]}
     */
    unlock(vault, password, options = {}) {
        if (!vault || typeof vault !== 'object') {
            return [false, new Error('vault-session: unlock requires a vault object')];
        }
        if (typeof password !== 'string' || password.length === 0) {
            return [false, new Error('vault-session: unlock requires a non-empty password')];
        }
        if (this._lockTimer !== null) {
            clearTimeout(this._lockTimer);
            this._lockTimer = null;
        }
        this._vault = vault;
        if (Number.isFinite(options.timeoutMs) && options.timeoutMs > 0) {
            this._lockTimer = setTimeout(() => this.lock(), options.timeoutMs);
        }
        return [true, null];
    }

    /** Locks the session: drops the vault reference and clears hygiene facts. */
    lock() {
        if (this._lockTimer !== null) {
            clearTimeout(this._lockTimer);
            this._lockTimer = null;
        }
        this._vault = null;
        this._hygiene.clear();
    }
}
