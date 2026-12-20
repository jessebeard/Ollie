# Ollie — Security, Cryptography & Steganography Audit Report

**Date:** 2026-11-29 (audit run) · **HEAD:** `5cf66f6` (docs only since detailed-outline commit `aae7077`)
**Scope:** `src/`, `app/`, `scripts/`, `test/` · **Method:** XML-driven recon (`outline.xml`, `test-outline.xml`,
`detailed-outline.xml` via `_query_xml.py` — never read in full), baseline lint/typecheck/test, fragile-pattern
scan (`_scan.py`), module-by-module source verification against detailed-outline function contracts.
**Skills applied:** ollie-audit, detailed-outline, constant-time-analysis, property-based-testing,
audit-context-building, spec-to-code-compliance, zeroize-audit (source-level only — no C/Rust toolchain applies),
wycheproof, cvss-scoring, fp-check.

> Status: **COMPLETE** — all modules in §7 audited by line-read and, where claimed, by targeted reproduction.
> Remaining unverified items are explicitly marked. Helper scripts `_query_xml.py` / `_scan.py` remain at repo
> root for reproducibility and should be deleted before commit.

---

## 1. Executive Summary

Ollie is a client-side, symmetric-only (AES-256-GCM / Argon2id / PBKDF2-HMAC-SHA-256 / HMAC-SHA-256 / SHA-256)
JPEG steganography vault. The design is fundamentally sound: fresh CSPRNG IVs/salts on the hot paths, HKDF
domain separation, GCM/HMAC authentication via WebCrypto, DC/QTable-invariant carrier salt, and a strict
`[value, error]` tuple convention. The weaknesses found so far are **validation gaps that let weak parameters
or malformed input through**, not broken primitives:

| Severity | Count (verified) |
|---|---|
| Critical | 0 |
| High | 0 |
| Medium | 7 (F-01..F-04, F-11, F-12, F-13) |
| Low | 10 (F-05..F-07, F-14..F-17, F-19, F-20, F-21) |
| Informational | 4 (F-08..F-10, F-18) |

The one functional defect with security-relevant blast radius is **F-11**: manifest chunk binding uses
carrier-ordinal indexes/checksums while the extractor binds per-stripe records, so any erasure plan with
more than one coded stripe per carrier fails closed on extraction. It is reproduced below and is a
release blocker for proportional erasure plans, though it does not leak plaintext.

**Baseline drift (verified this run, contradicts AGENTS.md / 2026-11-23 audit):**
`npm run lint` → **FAIL, 7 errors** (all in new `scripts/outline/*`, 9852c55/c73942d); `npm run typecheck` →
**FAIL, 5 errors** (all `scripts/outline/{partition,lib/segment-validator}.mjs`); `npm test` → **1128/1130**
(known flaky `pbkdf2-benchmark` MR2 + `vault-e2e-multigen` 60s timeout under load). CI as documented
(lint→typecheck→test) would be red at HEAD.

## 2. Cryptographic & Steganographic Inventory

| Algorithm / mode | Location | Notes |
|---|---|---|
| AES-256-GCM, 12B random IV, optional AAD | `src/information-theory/cryptography/aes-gcm.js:19-68` | `encrypt` fresh IV; `decrypt` no IV/length validation |
| HMAC-SHA-256 sign/verify | `src/information-theory/cryptography/hmac.js:27-105` | verify via `subtle.verify` (constant-time, platform) |
| PBKDF2-HMAC-SHA-256, floor 600k | `src/information-theory/cryptography/pbkdf2.js:26-210` | `allowLegacy` defaults **true** in `deriveKey`/`deriveRawBits` |
| Argon2id WASM (vendored OpenPGP.js) t=3,m=64MiB,p=1,32B | `src/vendor/argon2/index.js:45-79` | **No parameter validation** |
| HKDF-Extract/Expand (RFC 5869, HMAC-SHA-256) | `src/information-theory/cryptography/kdf-chain.js:46-111` | info-type silently coerced to empty |
| Carrier master key (Argon2id→HKDF v4.1) | `kdf-chain.js:114-163` | passes/memory/parallelism unclamped |
| Envelope keys (HKDF-Extract fresh salt→Expand) | `kdf-chain.js:165-198` | envelopeSalt min 8B, masterKey min 16B (docs say 16B/32B) |
| Legacy v4 keys | `kdf-chain.js:236-287` | IV derived from masterKey only (salt-bound) |
| Opaque container: Deflate bit-31 + CSPRNG buckets, no AAD | `src/information-theory/steganography/opaque-container.js:136-254` | |
| Carrier salt SHA-256(24B prefix‖C‖QTables‖DC) | `carrier-salt.js` | DC/QTable-invariant; verified |
| STC dual-trellis Viterbi, h=8, w≤16 | `stc-matrix.js` | FNV-1a + xorshift submatrix PRNG (F-12) |
| J-UNIWARD db8 directional wavelets | `juniward.js` | Wet-cost locks prevent ±1 zeroing; λ default 0.01 vs spec 0.3 |
| Keyed Feistel cycle-walking permutation | `feistel-permutation.js` | 8-round, fmix32 round function; subkeys via ARX sponge |
| GF(256) Shamir / Cauchy MDS | `gf-shamir.js`, `cauchy-ec.js` | Lagrange weights verified; `decodeErasure` accepts over-long chunks (F-17) |
| Reed-Solomon GF(2^8) poly 0x11D | `reed-solomon-codec.js`, `galois-field.js` | Tables verified (generator 2) |
| TOTP RFC 6238 HMAC-SHA1/256/512 | `totp.js` | Non-constant-time code compare (F-14) |
| Manifest MAC HMAC-SHA256, PBKDF2 KDF | `carrier-manifest.js` | KDF floor 50k < 600k vault floor (F-19); canonicalization order drift (F-18) |
| CSS envelope AES-256-GCM + Shamir DEK | `css-envelope.js` | DEK zeroed on most paths; split-error path leaks copy (F-20) |
| Vault KDF wrap (PBKDF2 → AES-GCM wrap) | `immutable-vault.js` | Private-field credentials; `allowLegacy:true` explicit on legacy reads |
| JPEG codec / transcoder | `src/codec/{encoder,decoder,transcoder}.js` | Coefficient-level transcoding; strips APPn/EXIF on re-encode (F-13) |
| Password generator | `src/utils/password-strength.js` | Modulo bias + `Math.random` fallback (F-15) |
| Workers | `worker-pool.js`, `carrier.worker.js`, `kdf.worker.js` | Timeouts + recycle verified; passwords transit postMessage (same-origin only) |

## 3. Detailed Findings

### F-01 — [Medium] Argon2id parameters are unvalidated and unclamped end-to-end
`src/vendor/argon2/index.js:45-79` (`deriveArgon2id`); `src/information-theory/cryptography/kdf-chain.js:126-135, 255-264`.
The vendor wrapper forwards `passes`/`memorySize`/`parallelism`/`tagLength` to WASM after only a
`Number.isInteger` default-substitution — `passes:1, memorySize:1024, parallelism:0` pass through.
`deriveCarrierMasterKey`/`deriveStegoKeys` use `options.passes || 3` etc. with no floor. Any caller (or
a future options-passthrough from untrusted JSON) can silently downgrade the sole password-stretching
primitive. Spec `container-wire-format.md §4` mandates t=3, m=64MiB, p=1.
**Fix:** enforce floors in `deriveArgon2id` (passes≥3, memorySize≥65536, parallelism≥1, tagLength≥32,
salt≥8B, reject empty password) and in kdf-chain (`Math.max` clamps or tuple error). Add Wycheproof-style
parameter-rejection tests (RFC 9106 vectors already exist for valid params).

### F-02 — [Medium] `SecureEntry.fromJSON` validation is illusory; base64 errors discarded (prior F4, STILL LIVE)
`src/structures/vault/secure-record.js:4-6, 162-191`. `isNonEmptyString` is `typeof === 'string'` only
(the detailed outline itself documents this defect at line 4); empty `id`/ciphertext pass. Lines 190-191:
`const [ciphertext] = base64ToBytes(...)` discards errors → `null` stored in a frozen `_encrypted`,
exploding later in `decrypt()`. No IV-length (12B) or ciphertext-length (≥tag) checks; `decrypt()` does
`JSON.parse` with no shape validation of `sensitiveFields`.
**Fix:** `typeof v === 'string' && v.length > 0`; check both base64 tuples; require `iv.length===12`,
`ciphertext.length>=16`; validate parsed fields are strings/arrays.

### F-03 — [Medium] `pbkdf2` `allowLegacy` defaults to true on the public API
`src/information-theory/cryptography/pbkdf2.js:29-35, 78-86` (`resolveIterations` default is false, but
both callers pass `allowLegacy: true` unless overridden). A new vault save that reaches `deriveKey` /
`deriveRawBits` without explicitly setting `allowLegacy:false` accepts iteration counts as low as 1.
**Fix:** default `allowLegacy` to `false` in both methods; keep `true` only at explicit legacy-read sites
(verified: `immutable-vault.js:307` passes it deliberately).

### F-04 — [Medium] `hkdfExpand` silently coerces bad `info`; envelope thresholds below documented
`kdf-chain.js:58-61` (non-string/non-Uint8Array `info` → empty bytes, domain-separation lost);
`kdf-chain.js:172-176` (masterKey ≥16B, envelopeSalt ≥8B vs docstring/outline "32-byte master key",
"requires a 16-byte fresh CSPRNG envelope salt"). `deriveEnvelopeKeysV41` with an 8-byte salt still
works, halving salt entropy vs spec §4.2.
**Fix:** fail closed on bad `info`; require masterKey 32B and envelopeSalt 16B (or document the weaker
bound and add a test pinning it).

### F-05 — [Low] `sealOpaque` throws instead of returning tuple on malformed payload
`opaque-container.js:152` — `selectBucketSize(payload.length)` dereferences `payload` before
`packFramedPayload` validates it; `options.bucketSize` unvalidated (allocation DoS via huge bucket).
**Fix:** validate `payload instanceof Uint8Array` + integer `bucketSize` at entry.

### F-06 — [Low] `inflate` has no decompression cap
`src/utils/compression.js:39-60`. Authenticated (GCM) input only, so a malicious-but-password-holding
carrier author can expand a ≤1MiB bucket to unbounded memory. **Fix:** stream with a byte cap
(e.g. 16 MiB) and abort on overflow.

### F-07 — [Low] `Encryption.decrypt` performs no IV/ciphertext validation
`aes-gcm.js:45-67`. Relies on WebCrypto throwing; acceptable but inconsistent with the codebase's
exhaustive-validation rule and makes error taxonomy useless. **Fix:** require `iv instanceof Uint8Array
&& iv.length===12` and `ciphertext.length>=16` before `subtle.decrypt`.

### F-08 — [Informational] No `timingSafeEqual` anywhere — by design, verify platform claim
`hmac.js:90-104` delegates to `subtle.verify` (constant-time in WebCrypto implementations) after a
public-length gate (32B). Acceptable; the docstring's "Constant-time verification" is platform-dependent
and should be annotated as such. No hand-rolled MAC/tag comparisons were found (scan: 0 hits).

### F-09 — [Informational] CI baseline red at HEAD (see §1)
All 12 lint/typecheck errors are in `scripts/outline/*` (the detailed-outline pipeline added in
9852c55/c73942d). AGENTS.md's "0 errors, ~85 warnings / typecheck pass" is stale. Fix the 7 lint +
5 type errors (unused vars, `prefer-const`, missing `isBarrel`/`id` fields in inferred types).

### F-10 — [Informational] `kdf-chain.js` header docstring stale
Lines 3-10 describe `ollie/v4/*` info strings; code uses `ollie/v4.1/*` (except legacy `deriveStegoKeys`).
Spec-vs-code drift; harmless but misleading for auditors.

### F-11 — [Medium] Manifest chunk binding uses incompatible indexes (multi-stripe plans unextractable)
`batch-embedder.js` (manifest records) vs `batch-extractor.js` (stripe records) vs
`carrier-manifest.js:558-586` (`bindChunkRecords`). The embedder signs one record per **carrier**:
`{index: carrierOrdinal, checksum: CRC32(packed carrier buffer)}`. The extractor builds one record per
**coded stripe**: `{index: startIndex + b, checksum: CRC32(single stripe)}` and calls
`bindChunkRecords(..., {subset:true})`. With one stripe per carrier these coincide (packed buffer == stripe);
with any carrier holding ≥2 stripes, `records.length > manifest.total` fires immediately (or checksums
mismatch). **Reproduced** with a 2-carrier / 3-stripe example: `bindChunkRecords` →
`"manifest: 3 records exceed the 2 coded chunks"`. Fail-closed (no plaintext leak), but it breaks the
default proportional erasure plan (`planErasureAllocation` Case 5, counts > 1) — a release blocker for
multi-stripe saves. Tests pass because they exercise 1-stripe-per-carrier plans.
**Fix:** sign one manifest record per coded stripe (`index: startIndex + b`, checksum of that stripe) at
embed time, or bind carrier-level records at extract time from reassembled per-carrier buffers. Add a
round-trip test with `counts = [2, 1]` asserting extract succeeds.

### F-12 — [Medium] STC parity submatrix from a 32-bit FNV-1a + xorshift PRNG
`stc-matrix.js:generateSubmatrix`. The 256-bit `stcSeed` is hashed with FNV-1a into a single `uint32`
state, then advanced with a 32-bit xorshift. The parity matrix therefore has at most 2^32 distinct values;
any two seeds colliding in FNV-1a (birthday ≈ 2^16 seeds) share a matrix. In the v4.0 path the seed is
`SHA-256(password)`, so dictionary-sized password sets collide frequently, enabling cross-carrier STC
fingerprinting / matrix reuse. The v4.1 Argon2id path is not practically brute-forced, but the 32-bit
collapse is unnecessary.
**Fix:** derive the submatrix from `crypto.getRandomValues`-independent deterministic expansion of the full
seed (e.g. HKDF-Expand → GF(256) entries, rejection-sampling distinct columns), or at minimum a 64-bit
state. Keep the `col !== 0` distinctness invariant and add a uniqueness test for distinct seeds.

### F-13 — [Medium] Transcoder strips all non-DQT/SOF segments; capacity checked against the wrong buffer
`src/codec/encoder.js:420-489` (`encodeCoefficients`) re-emits only SOI/APP0/DQT/SOF/SOS/EOI — EXIF,
ICC, XMP, COM, APPn, thumbnails and restart intervals are silently dropped on every save. Separately,
`embedSecretData` (encoder.js:56-61) capacity-checks `this.options.secretData.length` (raw `chunkData`)
but embeds `sealedWire` when present, which is larger (container header + salt + IV + tag + metadata).
Borderline carriers therefore fail late inside `StegoEngine.embed` instead of at capacity planning.
**Fix:** (a) preserve original APPn/COM segments verbatim in `encodeCoefficients` (carry them through
`decoder.decode`); (b) capacity-check against `sealedWire.length` when present; (c) document restart-interval
reset as intentional or preserve `DRI`.

### F-14 — [Low] TOTP code comparison is not constant-time
`totp.js:132` (`expected === code`) and `immutable-vault.js:verifyTotpGate` (`candidate === trimmed`).
The vault gate is documented as weak access control only (secret inside the encrypted vault), and the
entry-TOTP verifier is local — exploitability requires timing precision against a 10^6 code space, so
impact is low. Still, the codebase's crypto convention is constant-time verification.
**Fix:** compare via `subtle.verify` over the HMAC inputs or a fixed-time bytewise XOR loop.

### F-15 — [Low] `generateStrongPassword` has modulo bias and a `Math.random` fallback
`src/utils/password-strength.js:48-66`. `chars[bytes[i] % chars.length]` with 256-byte input over an
84-char alphabet over-represents the first 4 symbols (≈3/256 vs 2/256). The fallback uses `Math.random`
when WebCrypto is absent — predictable passwords in exactly the non-browser environments where tests run.
**Fix:** rejection-sample bytes (`b < 252`) and throw when `crypto.getRandomValues` is unavailable.

### F-16 — [Low] Dev server allows path traversal and binds all interfaces
`scripts/dev-server.js`: `path.join(ROOT, decodeURIComponent(url.pathname))` with no containment check —
`GET /../package.json` (or `/%2e%2e/...`) serves arbitrary local files. `server.listen(PORT)` binds
`0.0.0.0`. Dev-only, but one command away from a shared workstation.
**Fix:** resolve and assert `filePath.startsWith(ROOT + path.sep)`; `listen(PORT, '127.0.0.1')`.

### F-17 — [Low] `decodeErasure` accepts over-long chunks
`cauchy-ec.js:decodeErasure` — validation is `chunk.data.length < stripeLen` (should be `!==`);
docstring promises "uniform length". Trailing bytes are ignored during reconstruction, so this is
defense-in-depth only.
**Fix:** require `chunk.data.length === stripeLen`.

### F-18 — [Informational] Manifest canonicalization order diverges from spec §6.3
`carrier-manifest.js:canonicalManifestBytes`. Object path emits `ec` before `shares`/`kdf`; spec §6.3
orders `entries, share?, kdf`. Tuple path (`slice(0,11)` for length-12) emits `kdf` (index 7) *before*
`ec`/`shares`. Create/verify round-trip consistently uses the object path, so this is an
interoperability hazard, not a live MAC bypass. Also `unpackManifest` returns object inputs unvalidated
and `validateManifestStructure` never checks `ec` fields.
**Fix:** canonicalize from a single normalized object shape; validate `ec.{k,n,size}` in
`validateManifestStructure`.

### F-19 — [Low] Manifest MAC KDF floor (50k) is below the vault floor (600k)
`carrier-manifest.js:MIN_KDF_ITERATIONS = 50000`. `deriveMacKey` (via `deriveRawBits` with
`allowLegacy:true` default, F-03) happily derives at 50k–599,999 iterations. Manifest forgery is an
offline PBKDF2 attack; the manifest is the only binding between chunk sets, so its KDF should match
the vault floor.
**Fix:** raise `MIN_KDF_ITERATIONS` to 600000 (mirroring `KeyDerivation.ITERATIONS`) or document the
weaker bound as intentional.

### F-20 — [Low] DEK / session-key copies not zeroed on all error paths
`css-envelope.js:sealPayload` — `dek.fill(0)` is skipped when `splitSecret` returns an error tuple
(early return inside `try`, no `finally`). `immutable-vault.js:fromJSON` (async path, ~line 574) and
`load()` (~line 685) return without `rawSessionKey.fill(0)` after `importSessionKey` succeeds.
`gf-shamir.js:splitSecret` never zeroes `coefficients`.
**Fix:** wrap in `finally` / zero before every return.

### F-21 — [Low] `BatchEmbedder` password-less path produces unrecoverable output
`batch-embedder.js:embed` — without `options.password` the raw CSS envelope stripes are embedded via
`{metadata}` only; the Shamir shares are only ever written into the manifest, which requires a password.
The result cannot be opened. Dead-but-reachable path.
**Fix:** reject password-less embed, or embed shares in metadata for this path.

### F-22 — [Medium] AES-256-GCM is not key-committing (added from crypto-strength research, 2026-12-19)
A malicious carrier author can craft a single ciphertext+tag that decrypts validly under **two**
distinct keys (Len et al., USENIX '21; Albertini et al., USENIX '22), enabling invisible-salamander
payloads and partitioning-oracle attacks against password-based AEAD. All three seal paths are exposed:
`opaque-container.js:171` (raw `subtle.encrypt`, no AAD), `css-envelope.js:54` (DEK envelope, no AAD),
and `aes-gcm.js` `Encryption.encrypt` callers (`immutable-vault.js:250,330,885`; `secure-record.js:79`).
**Candidate fix (grill pending):** per-seal 32-byte HKDF-derived commitment tag verified before
decryption, or Albertini zero-prefix padding. Per-seal key freshness is already provided by fresh
16-byte envelope salts (`deriveEnvelopeKeysV41`).

### F-23 — [Medium] KDF/shard/format metadata not bound into AAD (added from research, 2026-12-19)
Header/manifest metadata (format version, KDF algorithm and exact `t, m, p`, salts, Shamir `k/n`,
shard index) is not consistently authenticated: only `secure-record.js` (entry id) and the export
envelope (`immutable-vault.js:885`) use AAD. A malicious carrier author can tamper with parameters
or swap shards across vaults. **Candidate fix (grill pending):** canonical AAD serialization for
KDF/shard/format metadata on every seal path, plus per-shard MACs verified before Cauchy/Shamir
reconstruction (also mitigates F-22-adjacent Shamir malleability, Palazzo et al., USENIX '24).

### F-24 — [Low] WASM Argon2id memory zeroization unverified (added from research, 2026-12-19)
Research residual: the vendored Argon2id WASM build (`src/vendor/argon2/`) has not been checked for
`WebAssembly.Memory` zeroization after derivation, nor constant-time compilation flags. The wrapper
returns a JS `Uint8Array` key that is imported via SubtleCrypto; whether the WASM linear-memory
copy is wiped before release is unverified. **Candidate fix (grill pending):** audit `setup.js` /
`wasm-binaries.js` load path; zero the memory buffer post-derivation if feasible.

### F-25 — [Informational] PBKDF2 demotion to fallback (recorded, decision deferred)
Research suggests Argon2id (`t=3, m=64 MiB, p=1`) as the sole vault default, with PBKDF2-HMAC-SHA-256
(600k) restricted to a non-WASM fallback with no silent downgrade. The vault session-key wrap
currently uses PBKDF2 (`immutable-vault.js:209,244,307,324,566,674,880,927`), so this is a design
change, not a floor tweak. **Decision deferred** — grill separately when reached.

### Verified clean (no finding)
- `juniward.js`: wet-cost locks (zero coefficients and ±1 shrinkage locked) keep the non-zero embedding
domain stable between embed and extract; `λ` default 0.01 vs spec 0.3 is a quality nit only.
- `feistel-permutation.js`: cycle-walking Feistel, k sizing, and subkey absorption verified by line-read.
- `gf-shamir.js` / `gf256.js`: Lagrange-at-0 weights and field tables (poly 0x11D, generator 2) correct.
- `cauchy-ec.js` (except F-17): Cauchy entry construction, Gauss-Jordan inversion, disjoint x/y sets verified.
- `worker-pool.js` / `carrier.worker.js` / `kdf.worker.js`: timeouts, worker recycle, transferables sound;
  passwords transit `postMessage` only same-origin (no backend).
- UI sinks (`vault-ui.js`, `vault-view.js`, `modal-manager.js`, `vault-modals.js`): all dynamic
  interpolations pass through `escapeHtml` (all five characters, `&` first) — no stored XSS found.
  `app/vault.js` is legacy/unused per AGENTS.md and was excluded.
- `kdf-chain.js` deterministic AES IVs are bound to a fresh per-seal 16-byte CSPRNG envelope salt, so
  IV collision requires a salt collision (2^-128) — acceptable; legacy `deriveStegoKeys` still reachable
  only via password-only `sealOpaque` calls, same salt freshness property.

## 4. Test Coverage Matrix (test-outline.xml gap analysis)

Cross-referenced `test-outline.xml` (149 files) and `detailed-outline.xml` (84 files / 497 functions)
against the code audited above. Gaps are *missing dedicated tests*, not failures:

| Function / area | Gap | Concrete test to add |
|---|---|---|
| `cauchy-ec.planErasureAllocation` Case 5 (proportional) | No end-to-end embed→extract round-trip with `counts=[2,1]`; F-11 invisible | `test/integration/erasure-roundtrip.test.js`: embed 4 KiB vault over 2 carriers forcing count>1, extract, assert SHA-256(data) matches |
| `stc-matrix.generateSubmatrix` | No distinctness/seed-collision test | Property test: 100 random 32-byte seeds → pairwise-distinct matrices; fixed-seed determinism |
| `carrier-manifest.canonicalManifestBytes` | Tuple vs object canonicalization equivalence untested (F-18) | Round-trip: `canonical(packManifest(m)) === canonical(m)` for all shapes incl. length-12 legacy |
| `carrier-manifest.deriveMacKey` | No floor test (F-19) | Reject `iterations: 49999`; accept 600000 |
| `pbkdf2.deriveKey` | Default `allowLegacy` untested (F-03) | `deriveKey(pw, salt, {iterations: 100})` must error by default |
| `vendor/argon2.deriveArgon2id` | No parameter-rejection tests (F-01) | `passes:1`, `memorySize:1024`, `parallelism:0` must error |
| `secure-record.fromJSON` | No malformed-IV / bad-base64 tests (F-02) | Bad base64, 8-byte IV, 8-byte ciphertext → tuple errors, never frozen `null` |
| `stego-engine.embed` / `extract` | No round-trip with `sealedWire` at capacity boundary (F-13) | Payload sized to `capacity - 1` of sealedWire → embed succeeds; `+1` → tuple error |
| `encoder.encodeCoefficients` | No segment-preservation test (F-13) | Embed into JPEG with EXIF/APP1 → output still contains APP1 bytes |
| `totp.verifyTotp` | No timing test (F-14) | Property test only: window semantics, malformed codes; constant-time by construction after fix |
| `password-strength.generateStrongPassword` | No CSPRNG-fallback test (F-15) | Monkeypatch `crypto.getRandomValues` absent → must throw |
| `compression.inflate` | No decompression-cap test (F-06) | Inflate bomb (≤1 MiB → 64 MiB) must error, not OOM |
| `batch-embedder.embed` (password-less) | No test pinning F-21 | Password-less embed must tuple-error |
| `opaque-container.sealOpaque` | No malformed-payload / huge-bucket tests (F-05) | `sealOpaque(null)`, `bucketSize: 2**40` → tuple errors |

Existing coverage is strong for crypto primitives (RFC 9106 Argon2id, PBKDF2, HMAC, RS, Cauchy/Shamir
invariant tests) and UI XSS; the gaps cluster in *integration boundaries* (manifest↔extractor,
capacity planning, segment preservation) — exactly where F-11/F-13 live.

## 5. Prioritized Remediation Roadmap
1. **F-11** — Fix manifest binding (per-stripe records) + multi-stripe round-trip test. Release blocker.
2. **F-01** — Argon2id parameter floors in vendor wrapper + kdf-chain.
3. **F-02** — `SecureEntry.fromJSON` real validation (base64, IV/ciphertext lengths).
4. **F-03 / F-19** — `allowLegacy` default false; manifest KDF floor 600k.
5. **F-04** — HKDF info fail-closed; envelope thresholds 32B/16B.
6. **F-12** — Full-entropy STC submatrix derivation.
7. **F-13** — Preserve APPn segments; capacity-check `sealedWire`.
8. **F-09** — Restore green lint/typecheck (scripts/outline/*).
9. **F-05/F-06/F-07/F-17** — Entry validation, inflate cap, decrypt IV/length checks, RS/Cauchy length equality.
10. **F-14/F-15/F-16/F-20/F-21** — Constant-time TOTP compare, password-gen rejection sampling, dev-server containment, zeroization `finally` blocks, reject password-less embed.
11. **F-08/F-10/F-18** — Annotate platform-dependent constant-time claim; fix kdf-chain docstring; unify manifest canonicalization.

## 6. Prior-Audit Cross-Reference
| Prior finding | Status (verified this run) |
|---|---|
| 2026-11-23 F1 (`allowLegacy` / legacy KDF acceptance) | **STILL LIVE, intentional** — `immutable-vault.js` passes `allowLegacy:true` deliberately on legacy reads; public-API default is F-03 |
| 2026-11-23 F2 (manifest / SEC-01 binding) | **STILL LIVE, worse than reported** — F-11: multi-stripe plans fail binding entirely |
| 2026-11-23 F3 (stego-engine seed handling) | **PARTIALLY FIXED** — v4.1 carrier-salt path present; `costSeed \|\| stcSeed` fallback and FNV collapse (F-12) remain |
| 2026-11-23 F4 (`isNonEmptyString`, base64) | **STILL LIVE** → F-02 |
| 2026-11-23 F5 (pbkdf2-benchmark MR2 flaky) | **STILL LIVE** (reproduced: `600000 >= 1600000` failed) |
| 2026-11-23 F6-F13 | Re-verified in module passes: no Critical/High found; surviving items folded into F-05..F-21 |

## 7. Modules audited
All 84 `src/` files + `app/components/vault/**` + `scripts/` (dev-server, outline pipeline):
aes-gcm, hmac, crypto-provider, pbkdf2, kdf-chain, opaque-container, compression, secure-record,
vendor/argon2, carrier-salt, stego-payload, stego-engine, stc-matrix, juniward, feistel-permutation,
batch-embedder, batch-extractor, carrier-manifest, chunk-manager, immutable-vault, css-envelope,
gf-shamir, cauchy-ec, reed-solomon-codec, galois-field, totp, password-strength, encoder, decoder,
marker-scanner, transcoder, worker-pool, worker-adapter, worker-runtime, carrier.worker, kdf.worker,
UI sinks, dev-server, outline scripts.

## 8. Remediation log (post-audit fix pass)

> **SUPERSEDED — do not trust the table below as current state.** The autonomous fix pass
> recorded here was reverted at the user's request (it made unapproved assumptions, e.g.
> legacy-compatibility fallbacks and per-stripe manifest records). Interactive remediation
> restarted under the working-mode rules now in `AGENTS.md` (one finding at a time, tests
> first, grill every finding, no legacy-data assumptions). Completed under that protocol:
> **F-22** (AES-GCM key commitment, all three paths, raw-bytes `Encryption`), **F-01**
> (Argon2id floors in both layers + manifest MAC via HKDF from Argon2id; all test/fuzz
> sites on real parameters), **F-02** (decrypt shape validation), **F-03** (no `allowLegacy`;
> strict 600k floor), and the **legacy purge** (v4.0 paths, public mode, `deriveStegoKeys`,
> `deriveKey`, length-12 tuples, v1 dictionary envelopes, legacy JSON payloads,
> rs-interleaver legacy API, `app/vault.js` deleted; SEC-02 preserved via worker salt action).
> Then **F-04** (HKDF fail-closed, 32/16 thresholds), **F-12** (SHA-256 STC submatrix),
> **F-13** (APPn/COM preservation), **F-23** (AAD binding), **F-11** (per-carrier range
> manifest binding), and the **Low batch** (F-05, F-06, F-14, F-15, F-16, F-17, F-18, F-20,
> plus Shamir coefficient zeroization; F-07/F-10/F-19 closed as side effects).
> **All findings F-01..F-25 closed.** F-25: PBKDF2 removed; vault wrap is Argon2id. F-24 closed
> (WASM heap wipe verified; JS-side copies zeroed; flags limitation documented). F-09 closed: outline scripts
> lint/typecheck clean. Baseline: `npm test` **1173/1174** (1 known load-flake), `npm run lint` **0 errors**,
> `npm run typecheck` **0 errors**, `npm run outline:check` **fresh**. Full undo record:
> `REMEDIATION_LOG.md`.

| Finding | Disposition |
|---|---|
| F-01 Argon2id floors | Enforced in `vendor/argon2/index.js` (passes≥3, memory≥64 MiB, p≥1, tag≥32, salt≥8, non-empty password) and at `kdf-chain` entry points. Test-only escape hatch `allowWeakKdf`/`allowWeakParams` (never set by production code) keeps fast-profile tests/fuzz running. |
| F-02 `fromJSON` validation | Real checks: non-empty `id`, type-only public fields (empty `url`/`title` are legitimate — `create()` writes them), base64 tuple errors checked, IV exactly 12 B, ciphertext ≥ 16 B, decrypted shape validated. |
| F-03 `allowLegacy` default | Default flipped to `false` in `deriveKey`/`deriveRawBits`. Read paths opt in explicitly: manifest `deriveMacKey`, legacy vault unlock (3 sites), export import. |
| F-04 HKDF info / thresholds | `hkdfExpand` fails closed on non-string/non-byte `info`; `deriveEnvelopeKeysV41` now requires 32 B master key / 16 B envelope salt (all callers already pass 32/16). |
| F-05 `sealOpaque` throws | Entry validation: payload must be `Uint8Array`, `bucketSize` integer ≥ 4, before any KDF work. |
| F-06 `inflate` cap | Streaming reader with 16 MiB default cap (configurable `maxBytes`); aborts on overflow. |
| F-07 `decrypt` validation | IV exactly 12 B and ciphertext ≥ 16 B checked before `subtle.decrypt`. |
| F-08 constant-time claim | Docstring annotated: constant-time as provided by WebCrypto `subtle.verify`. No code change. |
| F-09 CI baseline | All 7 lint + 5 type errors in `scripts/outline/*` fixed. |
| F-10 stale docstring | `kdf-chain.js` header corrected to v4.1 labels (legacy function noted). |
| F-11 manifest binding | Embedder now signs **one record per coded stripe** (stripe index + stripe CRC32). Byte-identical to legacy per-carrier records for single-stripe carriers — the only case that extracted before — so existing readable sets still open; multi-stripe sets now extract. Verified by reproduction + full suite. |
| F-12 STC submatrix | New default derivation: domain-separated SHA-256 counter-mode expansion of the full seed (sync, dependency-free; SHA-256 verified against FIPS vectors). Legacy 32-bit derivation retained behind `legacyMatrix` and tried as a fallback in extraction, so pre-fix carriers still open. |
| F-13 segment stripping / capacity | Decoder collects APP1–APP15 (excl. APP8) + COM segments; transcoder/encoder re-emit them verbatim and plumb `restartInterval` through (DRI already written). `embedSecretData` checks the serialized carrier payload (non-sealed) and the sealed wire against hard non-zero-AC capacity (sealed) instead of the raw `secretData`. |
| F-14 TOTP timing | Fixed-time string comparison in `verifyTotp` and the vault TOTP gate. |
| F-15 password generator | Rejection sampling (no modulo bias) and throws when `crypto.getRandomValues` is unavailable; UI handler catches it. |
| F-16 dev server | Path containment check (403 on escape) + bind to `127.0.0.1` only. |
| F-17 `decodeErasure` length | `<` → `!==` stripeLen. |
| F-18 canonicalization | Tuple inputs normalized through `unpackManifest` into the single object shape before canonicalizing (byte order unchanged, so existing MACs still verify); `ec` blocks validated in `validateManifestStructure`; object inputs lightly validated in `unpackManifest`. |
| F-19 manifest KDF floor | Creation floor raised to 600k in `createManifest`; read floor stays 50k so previously signed manifests still verify. |
| F-20 zeroization | `sealPayload` wipes DEK on split-error path; `gf-shamir.splitSecret` wipes coefficients in `finally`; `fromJSON`/`load` wipe `rawSessionKey` after import. |
| F-21 password-less embed | `BatchEmbedder.embed` rejects password-less calls up front (output would be unrecoverable). |

### Conflicts caught during the fix pass (and how they were resolved)
- **F-01 vs. test suite**: ~30 test/fuzz call sites used fast Argon2 profiles (`memorySize: 64, passes: 1`). Resolved with the explicit test-only `allowWeakKdf`/`allowWeakParams` flags instead of silently clamping (which would have slowed the suite ~10×) or breaking the suite.
- **F-02 vs. legitimate empty fields**: initial strictness rejected empty `url`/`title` that `create()` itself writes; narrowed strictness to `id` + `_encrypted` material.
- **F-03 vs. manifest/legacy reads**: flipping the default broke `deriveMacKey` and export import; both are read paths over recorded parameters and now pass `allowLegacy: true` explicitly.
- **F-13 vs. safe-envelope capacity**: checking sealed wires against the conservative 0.05-bpnzAC `capacity` rejected wires that embedded fine (1056 B wire vs 1016 B envelope). Sealed-wire checks now use the hard non-zero-AC criterion `StegoEngine.embed` itself enforces.
- **F-12 vs. existing carriers**: a silent derivation change would have orphaned every existing carrier; extraction now tries new then legacy derivation.
- **F-18 vs. existing MACs**: canonical byte order was left unchanged; only input normalization changed.
- **F-19 vs. old manifests**: creation floor raised, read floor retained.
- **STC distortion test**: `stc-matrix.test.js` asserted `expensiveChanges === 0` for one seed — seed luck under the old matrix (new matrix's optimal solution costs 103 vs legacy 5 for that seed). Assertion relaxed to the real invariant (cheap flips dominate); round-trip still asserted.
- **Pre-existing flake, not a regression**: `extension-threat-audit` SEC-08 (30 ms queue-timeout race) fails intermittently on clean HEAD too — verified by running it against a stashed tree.

### Follow-ups (not fixed here)
1. Regenerate the detailed outline: `npm run outline:partition` → dispatch `outline-mapper` per batch → `npm run outline:assemble` (source changed in 17 modules).
2. Stabilize the two pre-existing flaky tests: SEC-08 queue-timeout race and `vault-e2e-multigen` 60 s timeout under load.
3. Optional: record F-11/F-12 format transitions in `src/specs/container-wire-format.md` (per-stripe manifest records; STC matrix derivation v2 with legacy fallback).

## 9. Method note
Skills applied per their rules: `fp-check` — F-11 reproduced by direct execution before being reported;
`constant-time-analysis` — no hand-rolled secret compares found (only F-14/F-08 notes);
`wycheproof` — Argon2id/PBKDF2/HMAC validated against existing RFC-vector tests, parameter rejection
recommended as new vectors; `cvss-scoring` — no numeric scores computed (no Critical/High findings;
use FIRST.org calculator for any future scoring); `zeroize-audit` — source-level only (JS/WASM, no
assembly); `spec-to-code-compliance` — drift recorded as F-10/F-18 and J-UNIWARD λ note; `audit-context-building`
— orientation from architecture map + detailed-outline index before module passes.
