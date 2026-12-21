# Ollie — Steganographic Password Vault (agent notes)

> ⚠️ **PRE-RELEASE — NO USERS, NO LEGACY DATA.** Format changes are free;
> never build legacy fallbacks, dual-verify paths, or read/write floor
> splits without explicit approval. Sample vaults regenerate via
> `scripts/create-sample-vault.mjs`.

> Auto-loaded by pi (and other agents). Keep this compact; deep notes live in
> `docs/notes/2026-11-23-architecture-map.md`.
> Repo: `F:/Code/Olli/Ollie` — vanilla JS + JSDoc, no runtime deps (vendored Argon2id only).

## Working mode: interactive, tests-first (non-negotiable)

- **One finding at a time.** Before editing: present evidence (file:line),
  2–3 fix options with tradeoffs, and flag every assumption. Wait for
  explicit approval. A batch of file changes for ONE approved finding is OK;
  a batch of findings is not.
- **Tests first, every fix.** Write the failing test, show it red, then
  implement, then show it green. Run the affected test files, then the
  full suite before moving to the next finding.
- **Grill every finding.** Run grill rounds (numbered questions,
  recommendation first, whole frontier per round) until the frontier is
  empty and the user confirms shared understanding — then act. Facts are
  the agent's job: look them up, don't ask. Use `ask_question` (batched,
  one call per round, recommendation marked `recommended: true`) for
  enumerable decisions when available; prose ❓/➡️ rounds otherwise.
- **No silent assumptions** about legacy data, metadata budget, performance,
  or API defaults. If unsure, it's a question, not a decision.

## What it is
Client-side encrypted password vault that embeds encrypted vault data into JPEG
images (carrier) + optionally Shamir / Cauchy erasure-coded secret-sharing.
No backend. Plaintext never exists as a file. Format v4 / v4.1 formats.

## Layers (strict downward deps — never import upward)
```
app/ UI → structures/vault → information-theory → algebraic + automata → utils
```
- `src/algebraic/**` — colorspace, DCT, zigzag, quantization (fixed-point math)
- `src/automata/**` — marker-scanner, entropy/bit-streams, parsers
- `src/information-theory/steganography/` — the core: stego-engine, batch-embedder/extractor, opaque-container, stego-payload, carrier-manifest, carrier-salt, stc-matrix, juniward, rs-interleaver
- `src/information-theory/cryptography/` — aes-gcm, crypto-provider, kdf-chain, pbkdf2, totp, feistel-permutation, kdf.worker.js (WorkerPool)
- `src/information-theory/error-correction/` — galois-field, reed-solomon-codec, rs-interleaver (alias in steganography)
- `src/information-theory/secret-sharing/` — cauchy-ec, css-envelope
- `src/information-theory/codec/` — encoder, decoder, qr-* (ISO 18004 QR), capacity-scanner, file-scanner
- `src/structures/vault/` — immutable-vault, secure-record, csv-import
- `src/utils/` — concurrency (worker-pool, tuple-serializer, worker-adapter), escape-html, logger, encoding, url-safety, atomic-writer
- `app/components/vault/` — browser UI: `vault-ui.js` (1746 lines, orchestrator) + `components/` subfolder (card-flow-automata, modal-manager, vault-view, onboarding-wizard, vault-modals, pinned-grid, drop-zone, qr-canvas). `app/vault.js` (531 lines) is **legacy, unused** — do not report findings there as current unless labelled dead-code.
- `scripts/` — cli.mjs, create-sample-vault.mjs, dev-server.js, fuzz.mjs, generate-golden-vectors.mjs, benchmark-concurrency.mjs
- `test/` — `npm test` → node test/runner.js (163 files; parallel runner: `node test/runner-parallel.js`)

## Conventions (non-negotiable)
- Result tuples `[value|null, error|null]` for all predictable failures; never throw for control flow. Validate exhaustively at every call site.
- No third-party deps; no Base64 inside stego carriers; positional array tuples (not labeled JSON dicts) in wire/container/carrier formats.
- Crypto rules: AES-256-GCM, PBKDF2-HMAC-SHA-256 (≥600k iterations), HMAC-SHA256, SHA-256, Argon2id (vendored). No RSA/ECC/Ed25519. Fail closed.
- Binary slice framing `[version: 1B, ...]`; every packer has a strict unpacker with fail-closed validation.
- 4-space indent, single quotes, semicolons, JSDoc everywhere, strict mode ESM.
- Specs first: start in `src/specs/` (outline.xml, test-outline.xml, detailed-outline/, rules/, projectrules — which does NOT exist yet).
- Check `.agent/rules/check-specs.md` — it tells the agent to read `./src/specs/` before code work.

## Audit workflow (see `.pi/skills/ollie-audit/SKILL.md` for the full flow)
1. Read specs orientation + architecture map (this file).
2. Cross-check against `docs/audits/*.md` (prior audits) and `git log` for what changed since they were written.
3. Run `npm run lint && npm run typecheck && npm test` (baseline).
4. Grep for the known-fragile patterns: innerHTML sinks without escapeHtml, ignored tuple errors, Math.random/Date.now in non-deterministic paths, `_encrypted` validation, worker postMessage of secrets.
5. Verify each finding by reading the code, then report with file:line + severity + fix. Do NOT invent issues; mark anything unverified as unverified.

## Useful commands
```bash
npm test                    # full suite (node test/runner.js)
npm run lint                    # bespoke linter scripts/lint.mjs (0 errors)
npm run typecheck           # tsc -p tsconfig.json (src/**/*.js only)
npm run vectors             # regenerate golden vectors (git diff = freshness check)
npm run outline:check       # detailed-outline freshness (src/specs/detailed-outline/)
npm run fuzz                # fuzz smoke
```
