# Ollie — Codebase Map & Specs Orientation (2026-11-23)

Deep notes for traversing/auditing the repo. Compact always-on version: `AGENTS.md`.

## Specs orientation (read before code work)
`src/specs/` is the authoritative spec area:
- `outline.xml` — full source tree with per-file descriptions (83 files). Use it to answer "what does this file do?" without opening each file.
- `test-outline.xml` — test tree (149 test files) with per-file descriptions. The "Test-Plan/Checklist" section shows intended coverage.
- `rules/` — `code-quality.md` (rules 1–8: no third-party deps, strict ESM, defensive validation, Result tuples, lazy computation, explicit boolean flags), `constitution.md` (zero-third-party-dependency rule, security invariants), `test-specs.md`.
- `TODO` — roadmap; includes the master-password re-entry gate for plaintext export (✅ completed — see vault-ui.js plaintext export flow).
- `container-wire-format.md` — wire format spec.
- `projectrules/` — **does NOT exist** (`.agent/rules/check-specs.md` references it). Treat the specs directory as the source of truth until that lands.
- `bit-stuffing-edge-cases.md`, `f5-steganography.md` — focused sub-specs.

`.agent/rules/` holds agent rules (not specs): `check-specs.md` (read specs first), `minimal-stego-payloads.md` (positional tuples, strict unpackers), `use-plain-js.md`.

## Wire formats (the critical invariants)

### Format v4 / v4.1 carrier (opaque-container.js)
```
carrier = [Salt 16B] || [AES-256-GCM ciphertext: Bucket B + 16B tag]
```
- No length headers/magic/version in the carrier (fail-closed by design).
- Ciphertext plaintext: `[uint32 BE compressedLen] || [compressedData] || [CSPRNG padding]`.
- Buckets: 256 … 1 MiB (`STANDARD_BUCKETS`); smallest bucket ≥ (dataLength + 4) else 64KB-aligned.
- AES-GCM AAD: none (carrier not bound to context — see audit).

### Format v4.1 stego-payload (stego-payload.js)
```
frame = [version: 1B=41] || [checksum: 4B BE] || [metaLen: 2B BE] || [metaBytes] || [rawBytes]
```
- Chunk metadata tuple (positional array): `[id(0), index(1), total(2), count(3, default 1), stripeSize(4), startIndex(5)]`.
- Zero Base64; binary slice framing; explicit version byte.

### Manifest (carrier-manifest.js)
- Positional array manifests (not labeled JSON dicts).
- Carrier salt (v4.1): `SHA-256("ollie/v4.1/carrier-salt/" || C || canonical(QTables) || canonical(DC))`, 24B prefix, stable across embedding (trap-immune).

### Vault export (immutable-vault.js)
```
[format: 'ollie-export'] || [version: 2] || [KDF block] || [ciphertext]
KDF block: [algo: 'PBKDF2-SHA256', iterations(int ≥ 600k), salt(Uint8Array), iv(Uint8Array)]
```
- EXPORT_TUPLE_LENGTH = 4; session key is wrapped with PBKDF2-HMAC-SHA-256 (≥600k iters, OWASP floor); envelope uses `deriveCarrierMasterKey` + `deriveEnvelopeKeysV41`.

## Testing infrastructure
- `node test/runner.js` — sequential-ish runner (`npm test`); `node test/runner-parallel.js` — parallel (eb91094).
- `test/security/` — 31 security-focused suites (xss, ui-legacy-xss, url-safety, totp-gate, vault-hardening, encrypted-container, probe-regressions, manifest-enforcement, chunk-integrity, ...).
- `test/pbt/` — property-based tests (PBT_SEED=20260823 in CI).
- `test/integration/vault/` — e2e crud/carriers/multigen.
- `npm run fuzz` — seeded fuzz (`scripts/fuzz.mjs --seed=... --scale=1`).
- `npm run vectors` — golden-vector freshness check (CI diff).

## CI (.github/workflows/ci.yml)
lint → typecheck → test (PBT_SEED) → fuzz smoke (seed 20260823, scale 1) → golden-vector freshness diff.

## Prior audits (cross-reference, then verify what changed)
| File | Scope / date | Note |
|---|---|---|
| `docs/audits/CODE_REVIEW.md` | 2026-08-20: full-line read; 82 findings | C1 hardcoded PBKDF2 salt → FIXED (random salt in container header); C2 (100k iters) → FIXED (600k); C3 AES-GCM AAD/exportable key → PARTIALLY fixed (AAD now used in SecureEntry + envelope; exportable key still exists); C4 `getPlaintextJSON` → gated in UI by master-password re-auth (TODO ✅) but API still unguarded; C5 legacy `data-password` DOM attribute → STILL LIVE in app/vault.js (dead file). |
| `docs/audits/ADVERSARIAL_AUDIT_REPORT.md` | 2026-10-30: 6 findings SEC-01…SEC-12 | SEC-01 bindChunkRecords in batch-extractor, SEC-02 password over postMessage (opt-in via allowWorkerPassword), SEC-03 CSP absence (app/ vault.html), SEC-04 synthetic DOM clicks (UI), SEC-05 keystroke logging (UI), SEC-06 file theft via drag/drop sniffing (UI), SEC-08/09 WorkerPool starvation/spawn race. |
| `docs/audits/AUDIT_REPORT.md`, `Cy4-Codebuddy-audit.md`, `OX-Alpha-Audit-followup.md`, `gemini38-audit-v4.md`, `6-Hardening-Upgrades.md` | various | Historical; read before writing new findings. |
| `docs/audits/test-coverage-roadmap.md` | — | Coverage gaps; 149 test files. |

## Known-fragile patterns to grep for in audits
1. `innerHTML` / `outerHTML` / `insertAdjacentHTML` / `eval(` / `new Function(` — verify every sink is escapeHtml'd or static.
2. Tuple error ignored: `const [x] = await fn(...)` / `const [ct] = base64ToBytes(...)` — check for ignored error halves.
3. `Math.random()` / `Date.now()` / `new Date()` in nondeterministic paths (`carrier-manifest.js`, `chunk-manager.js`, `csv-import.js`, `totp.js` — the latter is by-design overridable).
4. `base64ToBytes` / `atob` / `Buffer.from(..., 'base64')` — must validate.
5. `getPlaintextJSON()` / plaintext paths (`vault.js`, `vault-ui.js`, `csv-import.js`).
6. Worker postMessage of secrets (`kdf-chain.js` `allowWorkerPassword`, `worker-pool.js` `_runTaskOnWorker`, `carrier.worker.js`).
7. Private-field access patterns: `_password()`, `_sessionKey()`, `vault._getSessionKey()` — used by vault-ui.js; fine for app but couples internals.
8. `isNonEmptyString`-style validators — verify they actually check content/emptiness.
9. `fromJSON`/`parse*` paths that accept malformed input (`secure-record.js`, `stego-payload.js`, `carrier-manifest.js`, `immutable-vault.js`).
10. localStorage usage (only `ollie-view-mode` — verified fine).
