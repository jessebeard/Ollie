'use strict';
/**
 * Layer 2 — user security hygiene engine (factual state + event log).
 *
 * The hygiene store tracks credential health, backup verification
 * status/staleness, and recovery-drill history as *objective facts*
 * only — no scores, no grades, no opinionated strength classes. It is
 * in-memory only and secret-free by construction: record IDs and
 * factual flags are stored, never plaintext passwords, usernames,
 * URLs, or TOTP secrets. The store is cleared when the vault session
 * locks.
 *
 * Timestamps are stored, never precomputed ages: `getHygieneSnapshot(now)`
 * computes staleness ages dynamically so callers can render fresh
 * values without the store mutating.
 *
 * @module src/workflow/hygiene-store
 */

const SECRET_FIELDS = new Set([
    'password', 'username', 'url', 'totpSecret', 'secret', 'credential',
    'otp', 'pin', 'passphrase', 'privateKey', 'apiKey'
]);
const MODES = new Set(['stc', 'aegis']);

/**
 * @typedef {Object} CredentialFacts
 * @property {number} length - Password length in characters
 * @property {boolean} reuseFlag - Whether the credential is reused elsewhere
 * @property {boolean} totpPresent - Whether a TOTP factor is configured
 * @property {number} [entropyBits] - Raw entropy estimate in bits
 * @property {string[]} [characterSets] - Raw character-set names present
 */

/** @returns {[boolean, Error|null]} */
function validateCredentialFacts(facts) {
    if (!facts || typeof facts !== 'object' || Array.isArray(facts)) {
        return [false, new Error('hygiene-store: credential facts must be an object')];
    }
    for (const key of Object.keys(facts)) {
        if (SECRET_FIELDS.has(key)) {
            return [false, new Error(`hygiene-store: refusing secret field "${key}" — the store is secret-free by design`)];
        }
    }
    if (!Number.isInteger(facts.length) || facts.length < 0) {
        return [false, new Error('hygiene-store: facts.length must be a non-negative integer')];
    }
    if (typeof facts.reuseFlag !== 'boolean' || typeof facts.totpPresent !== 'boolean') {
        return [false, new Error('hygiene-store: facts.reuseFlag and facts.totpPresent must be booleans')];
    }
    return [true, null];
}

/** @returns {[boolean, Error|null]} */
function validateMode(mode) {
    if (!MODES.has(mode)) {
        return [false, new Error(`hygiene-store: mode must be 'stc' or 'aegis' (got ${JSON.stringify(mode)})`)];
    }
    return [true, null];
}

/** @returns {[boolean, Error|null]} */
function validateTimestamp(at) {
    if (typeof at !== 'number' || !Number.isFinite(at) || at < 0) {
        return [false, new Error('hygiene-store: timestamps must be non-negative finite numbers (ms since epoch)')];
    }
    return [true, null];
}

/**
 * Factual, in-memory hygiene state + event log. Emits events for
 * UI layers (Stage 1 diagnostic tool / Stage 2 game-like UI) to
 * render from without duplicating logic.
 */
export class HygieneStore {
    constructor() {
        /** @type {Map<string, {id: string, facts: CredentialFacts, recordedAt: number}>} */
        this._records = new Map();
        /** @type {Array<{mode: string, shareCount: number, threshold: number, at: number}>} */
        this._exports = [];
        /** @type {Array<{mode: string, at: number, ok: boolean}>} */
        this._verifications = [];
        /** @type {Array<{mode: string, at: number, passed: boolean}>} */
        this._drills = [];
        /** @type {Array<{type: string, at: number, payload: Object}>} */
        this._eventLog = [];
        /** @type {Map<string, Array<Function>>} */
        this._listeners = new Map();
    }

    /**
     * Subscribes to a hygiene event type. Handlers receive the event
     * payload object. Returns an unsubscribe function.
     *
     * @param {string} type - e.g. 'hygiene.recorded', 'drillCompleted'
     * @param {Function} handler
     * @returns {Function}
     */
    on(type, handler) {
        if (typeof handler !== 'function') throw new Error('hygiene-store: handler must be a function');
        if (!this._listeners.has(type)) this._listeners.set(type, []);
        this._listeners.get(type).push(handler);
        return () => {
            const list = this._listeners.get(type) || [];
            this._listeners.set(type, list.filter((h) => h !== handler));
        };
    }

    /**
     * @param {string} type
     * @param {number} at
     * @param {Object} payload
     */
    _emit(type, at, payload) {
        const event = { type, at, payload };
        this._eventLog.push(event);
        for (const handler of this._listeners.get(type) || []) handler(payload);
    }

    /**
     * Records objective credential facts for an opaque record ID.
     *
     * @param {string} recordId - Opaque ID; never a username/URL
     * @param {CredentialFacts} facts
     * @returns {[boolean, Error|null]}
     */
    recordCredential(recordId, facts) {
        if (typeof recordId !== 'string' || recordId.length === 0) {
            return [false, new Error('hygiene-store: recordId must be a non-empty string')];
        }
        const [factsOk, factsErr] = validateCredentialFacts(facts);
        if (!factsOk) return [false, factsErr];
        this._records.set(recordId, { id: recordId, facts: { ...facts }, recordedAt: Date.now() });
        this._emit('hygiene.recorded', Date.now(), { recordId });
        return [true, null];
    }

    /**
     * Records a vault export fact (timestamp, mode, share counts).
     *
     * @param {{mode: string, shareCount: number, threshold: number, at: number}} exportFact
     * @returns {[boolean, Error|null]}
     */
    recordExport(exportFact) {
        if (!exportFact || typeof exportFact !== 'object') return [false, new Error('hygiene-store: export fact required')];
        const [modeOk, modeErr] = validateMode(exportFact.mode);
        if (!modeOk) return [false, modeErr];
        const [atOk, atErr] = validateTimestamp(exportFact.at);
        if (!atOk) return [false, atErr];
        if (!Number.isInteger(exportFact.shareCount) || exportFact.shareCount < 1
            || !Number.isInteger(exportFact.threshold) || exportFact.threshold < 1
            || exportFact.threshold > exportFact.shareCount) {
            return [false, new Error('hygiene-store: shareCount/threshold must be integers with 1 <= threshold <= shareCount')];
        }
        this._exports.push({ mode: exportFact.mode, shareCount: exportFact.shareCount, threshold: exportFact.threshold, at: exportFact.at });
        this._emit('exportRecorded', exportFact.at, { mode: exportFact.mode, shareCount: exportFact.shareCount, threshold: exportFact.threshold });
        return [true, null];
    }

    /**
     * Records a backup verification outcome.
     *
     * @param {{mode: string, at: number, ok: boolean}} verification
     * @returns {[boolean, Error|null]}
     */
    recordVerification(verification) {
        if (!verification || typeof verification !== 'object') return [false, new Error('hygiene-store: verification fact required')];
        const [modeOk, modeErr] = validateMode(verification.mode);
        if (!modeOk) return [false, modeErr];
        const [atOk, atErr] = validateTimestamp(verification.at);
        if (!atOk) return [false, atErr];
        if (typeof verification.ok !== 'boolean') return [false, new Error('hygiene-store: verification.ok must be a boolean')];
        this._verifications.push({ mode: verification.mode, at: verification.at, ok: verification.ok });
        this._emit('backupVerified', verification.at, { mode: verification.mode, ok: verification.ok });
        return [true, null];
    }

    /**
     * Records a recovery-drill outcome. Passing drills emit
     * `drillCompleted` (the event UI layers subscribe to).
     *
     * @param {{mode: string, at: number, passed: boolean}} drill
     * @returns {[boolean, Error|null]}
     */
    recordDrill(drill) {
        if (!drill || typeof drill !== 'object') return [false, new Error('hygiene-store: drill fact required')];
        const [modeOk, modeErr] = validateMode(drill.mode);
        if (!modeOk) return [false, modeErr];
        const [atOk, atErr] = validateTimestamp(drill.at);
        if (!atOk) return [false, atErr];
        if (typeof drill.passed !== 'boolean') return [false, new Error('hygiene-store: drill.passed must be a boolean')];
        this._drills.push({ mode: drill.mode, at: drill.at, passed: drill.passed });
        if (drill.passed) this._emit('drillCompleted', drill.at, { mode: drill.mode });
        return [true, null];
    }

    /**
     * Returns a snapshot with staleness ages computed against `now`
     * (never stored). Facts only — no scores or grades.
     *
     * @param {number} [now] - ms since epoch; defaults to Date.now()
     * @returns {Readonly<{records: ReadonlyArray<Readonly<{id: string, facts: Readonly<Object>, recordedAt: number}>>, exports: ReadonlyArray<Readonly<Object>>, verifications: ReadonlyArray<Readonly<Object>>, drills: ReadonlyArray<Readonly<Object>>, ages: Readonly<{lastExportAgeMs: number|null, lastVerifiedAgeMs: number|null}>}>}
     */
    getHygieneSnapshot(now = Date.now()) {
        const lastExport = this._exports[this._exports.length - 1];
        const lastVerification = this._verifications[this._verifications.length - 1];
        // Snapshots are immutable data (Rule 6/13): frozen copies, so
        // callers cannot mutate store state through a snapshot.
        return Object.freeze({
            records: Object.freeze(Array.from(this._records.values()).map((r) => Object.freeze({ id: r.id, facts: Object.freeze({ ...r.facts }), recordedAt: r.recordedAt }))),
            exports: Object.freeze(this._exports.map((e) => Object.freeze({ ...e }))),
            verifications: Object.freeze(this._verifications.map((v) => Object.freeze({ ...v }))),
            drills: Object.freeze(this._drills.map((d) => Object.freeze({ ...d }))),
            ages: Object.freeze({
                lastExportAgeMs: lastExport ? now - lastExport.at : null,
                lastVerifiedAgeMs: lastVerification ? now - lastVerification.at : null
            })
        });
    }

    /** Clears all facts and the event log (called when the session locks). */
    clear() {
        this._records.clear();
        this._exports.length = 0;
        this._verifications.length = 0;
        this._drills.length = 0;
        this._eventLog.length = 0;
    }
}
