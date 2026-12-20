---
name: ollie-audit
description: Audit the Ollie steganographic password vault repo (F:/Code/Olli/Ollie) — structure, crypto, stego, UI, tests. Use when asked to review, audit, or find flaws in this codebase; loads orientation, workflow, and known-fragile patterns.
---

# Ollie audit workflow

Use this skill when auditing the Ollie repo. It is not a general "review code" skill.

## Inputs (do these in order)
1. Read `AGENTS.md` (repo root) and `docs/notes/2026-11-23-architecture-map.md` — the orientation map. Trust them as a starting point, not as truth; verify.
2. Check `src/specs/` (`outline.xml`, `test-outline.xml`, `rules/*.md`, `TODO`) for the intended design. `projectrules/` does not exist yet — note that gap once.
3. Cross-check `docs/audits/*.md` for prior findings and `git log` for what changed since they were written. Mark prior findings as FIXED / PARTIALLY FIXED / STILL LIVE with evidence.
4. Baseline: `npm run lint` (expect 0 errors; ~85 warnings), `npm run typecheck` (expect pass), `npm test` (expect green). Run all three before writing any finding.

## Audit passes (in order of leverage)
1. **Trust-boundary / crypto**: crypto-provider.js, aes-gcm.js (IV validation, AAD), pbkdf2.js, kdf-chain.js (worker postMessage of secrets), opaque-container.js, secure-record.js (`isNonEmptyString`, `fromJSON`, base64 tuple errors), immutable-vault.js (`getPlaintextJSON`, `_getSessionKey`, EXPORT_TUPLE_LENGTH).
2. **Wire formats**: every packer/unpacker pair (opaque-container, stego-payload, carrier-manifest, carrier-salt, stego-engine, cauchy-ec) — strict validation, fail-closed, no ignored tuple errors.
3. **Concurrency**: worker-pool.js (task queue, spawn race, timeout starvation), worker-adapter.js, tuple-serializer.js, carrier.worker.js.
4. **UI**: app/components/vault/** — every `innerHTML`/`outerHTML`/`insertAdjacentHTML` sink must be escapeHtml'd or static; `_getMasterPassword()`; localStorage; modal prompt flows. Note `app/vault.js` is legacy and unused — do not report findings there without labelling them dead-code findings.
5. **Determinism / randomness**: Math.random / Date.now / new Date() — confirm each is overridable or justified; note `totp.js` (by-design), `carrier-manifest.js`, `chunk-manager.js`, `csv-import.js`.
6. **Test coverage vs test-outline.xml**: list files in src/ with no matching test in test/ (gap, not a failure).

## Rules
- Do NOT invent findings. Mark anything unverified as unverified.
- Every finding: file:line, severity (Critical/High/Medium/Low), evidence, concrete fix.
- Read the prior audits first; do not re-report a verified-fixed finding.
- Keep the report honest: if something looks wrong but you can't break it, say "suspected, needs verification".
- Do not edit code during an audit pass — report only (unless asked).
- Final output: a ranked findings list + a short "what changed since the last audit" note.
