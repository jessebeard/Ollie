# AEGIS-DCT Phase 1 — primitives (done)

Spec: `src/specs/AEGIS_DCT_SPEC.md` (Format v5.0). Phase 1 = primitives
only, tests-first, repo-layer layout (not spec §7's `src/aegis_dct/`).

## Delivered (all green, full suite 1198/1198)

| Spec §7 module | Repo-layer location | Tests |
|---|---|---|
| constants | `src/algebraic/discrete-cosine/aegis-constants.js` | `test/algebraic/discrete-cosine/aegis-constants.test.js` |
| math_det | `src/utils/aegis-math.js` | `test/utils/aegis-math.test.js` |
| prng_chacha (HKDF part) | `src/information-theory/cryptography/aegis-key-schedule.js` (reuses `kdf-chain` hkdfExtract/Expand) | `test/information-theory/cryptography/aegis-key-schedule.test.js` |
| feistel_strata (Feistel part) | `createCycleWalkingFeistel(N, keySeed, tweak?)` in `feistel-permutation.js` (omitted tweak = byte-identical legacy path) | `test/information-theory/cryptography/feistel-permutation-tweak.test.js` |
| rs_gf256_gmd | `src/information-theory/error-correction/aegis-rs-gmd.js` (encode reuses `ReedSolomonEncoder` over GF(0x11D, FCR 0); BM-with-erasures + Chien + Forney + GMD trials) | `test/information-theory/error-correction/aegis-rs-gmd.test.js` |
| dct_bpoa | `src/algebraic/discrete-cosine/aegis-dct-bpoa.js` (Float64 FDCT/IDCT, ties-to-even quantize, Stage 1 BPOA) | `test/algebraic/discrete-cosine/aegis-dct-bpoa.test.js` |

Acceptance tests covered: §8.1 (ties-to-even, Feistel bijection N=3750,
weight caps), §8.3 (42 corruptions: E=0 fails, GMD recovers).

## Stage 2 — done (2026-12-22)

- `src/information-theory/steganography/aegis-juniward-fast.js`:
  canonical 16-tap extremal-phase db8 (Holub & Fridrich J-UNIWARD),
  hardcoded `DB8_HPDF`/`DB8_LPDF` float64 constants (no runtime derivation;
  pinned by 1e-14 energy/DC/orthogonality and 1e-9 vanishing-moment tests),
  derivative-weighted sensitivity projection via rank-1 separable 1D
  contractions (equivalence vs. naive 2D 23×23 footprint proven by test),
  whole-plane half-sample symmetric mirror padding, pad=15.
  `computeAegisCosts(cGrid, blocksW, blocksH, profileId)` →
  `{rho, weights}` Float64Array(numBlocks*64), active modes only.
  ~85 ms for 512×512.
  Known approximation: footprint counts direct influence only; mirrored
  duplicate contributions at the image border are ignored (rho near the
  border is a lower bound).

## Stage 3 — done (2026-12-22)

- `src/information-theory/steganography/aegis-tuples.js`:
  `octantOf` (4 bands × 2 halves) + `buildAegisTuples(blocksW, blocksH,
  profileId, KBoot, KFeistel)` → `{bootBlocks, isBootReserved, tupleCounts,
  tuplesByZ}`. Bootstrap = first 1920 (`BOOT_BLOCKS`) indices of
  Feistel(N_B, K_boot, tweak 0), excluded only from z = 1. Payload octants
  permuted independently with tweak `(z << 4) | oct`; T_z = min octant size.
  Shared deterministically by encoder and decoder.

## ChaCha20 / Stage 4 / Stage 6 — done (2026-12-22)

- Vendored `libsodium.js` (WASM) at `src/vendor/libsodium/` (+ `package.json`
  self-reference and `.d.mts` stub so typecheck/lint pass). Used for the
  AEAD only: `src/information-theory/cryptography/aegis-chacha.js` wraps
  `crypto_aead_chacha20poly1305_ietf_*` (singleton `sodium.ready`, tuple
  API, ERR_AEAD_TAG_MISMATCH on failure). The vendored build exports no
  raw `crypto_stream_chacha20_ietf_*`, so the DRBG keystream is a pure-JS
  RFC 8439 ChaCha20 block function in the same module (cross-validated
  against libsodium AEAD, which encrypts from counter 1). DRBG byte
  layout (signs MSB-first, then LE u32 dither) is documented in the module.
- `aegis-framing.js` (bootstrap header + payload encode/decode),
  `aegis-lattice.js` (lattice target + oblique shift; §8.2 invariance
  pinned), `aegis-encoder.js` (Stage 4 Pass A/B + inter-pass sync, grid-
  level), `aegis-decoder.js` (§6 zero-IDCT soft-erasure extraction).
  Grid-level roundtrip (embed -> Q_OUT_92 quantize -> decode) passes for
  both profiles. Stage 5 lookahead polish not yet applied.

## Stage 5 — done (2026-12-22)

- `src/information-theory/steganography/aegis-polish.js`: whole-grid
  Q_OUT_92 -> spatial round/clamp -> Q_SIM_68 simulation, then per-tuple
  margin check (< 0.12*delta) with a single +/-Q_OUT_92 step on the
  max-weight coordinate, gated on own-margin improvement and all
  siblings >= 0.15*deltaSibling. Encoder collects polish records in
  Pass A/B and applies it after Pass B; roundtrips still pass.

## Deferred / blocked
- **Stage 0 JPEG I/O + `AegisEngine`** — RGB->YCbCr 4:2:0 geometry,
  JPEG emit via `codec/encoder.js`, and the standalone engine with the
  algorithm choice wired in. Master-key-from-password derivation for
  AEGIS is still undecided (carrierSalt is header-embedded).
- **Octant tuple construction** (`buildOctantTuples`), **encoder/decoder**
  (Stages 3–5, §6), **AegisEngine** — next. Acceptance tests §8.2
  (oblique dot-product invariance) and §8.4–§8.5 land with the encoder.
- **Key input decision still open**: AEGIS functions take a 32-byte
  `masterKey` (spec §3 IKM); who derives it from the password (carrier-
  independent, since the AEGIS carrierSalt is embedded in the bootstrap
  header) is unresolved — decide before wiring `AegisEngine`.
- **Choice surface**: standalone `AegisEngine` first (agreed); no
  `StegoEngine`/`batch-*`/CLI/UI wiring yet.

## Phases 2-7 (autonomous run)

- **Stage 5 verification**: `cSim` written back in place on every commit
  (fresh-state test added); final `Q_OUT_92` quantize loop added.
- **Vendored libsodium**: `import "libsodium"` -> relative
  `./libsodium.mjs`; `package.json` self-reference removed; SHA-256
  hashes recorded in `src/vendor/libsodium/VENDORED.md`.
- **Stage 0** (`aegis-stage0.js`): DOM-free geometry (downscale >1600,
  multiples of 16 via crop >=512 / edge-replicate pad <512), BT.601
  4:2:0, chroma quantized once with `Q_OUT_92_CHROMA`, emit via
  `codec/encoder.js`, decoder via coefficients-only Zero-IDCT fast path.
- **AegisEngine** (`aegis-engine.js`): 32-byte `masterKey`-only static
  encode/decode; `deriveAegisMasterKey(password, {pepper})` separate
  helper (Argon2id 3x65536 KiB x1, deterministic salt
  `SHA-256("OLLIE-AEGIS-V5-MASTER-KDF" || utf8(pepper))[0:16]`);
  `try/finally` zeroization of all ephemeral keys/plaintext.
- **Robustness fixes found by torture probing** (3 root-cause attempts):
  inter-pass sync is quantize-only (full spatial sync collapsed lattice
  margins 4.7 -> 0.03); `refineToLattice` greedy quantized-domain
  refinement after every oblique shift; Stage 5 polish iterates up to
  3 steps per tuple. Result: QF80/72 recover for both profiles;
  QF66/QF60 and near-white QF68 do NOT (BER ~3.4% at QF66 vs. GMD's
  effective capability; delta/Q66 ~ 2.25 noise). Acceptance tests live
  in `LONG_FILES` unweakened and currently fail - known spec-claim gap.
- **Phase 6**: golden parity vectors
  (`test/fixtures/aegis-golden-vectors.json`, generator
  `scripts/generate-aegis-vectors.mjs`) + hardening/fuzz suite.
- **Benchmarks** (`scripts/benchmark-aegis.mjs`, 1600x1200 FORTRESS
  3.0 KB): encode ~2.20 s total (Stage 2 ~0.48 s - above the spec's
  5 ms aspiration; embed+polish ~1.17 s; emit ~0.66 s); decode
  (Zero-IDCT) ~0.16 s. Huffman: standard Annex K only (no optimized
  Huffman path exists in `codec/encoder.js`).
