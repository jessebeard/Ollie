# Aegis-DCT (Format v5.0) — Architectural & Implementation Specification

**Target Environment:** Pure JavaScript (ES2022+ browser-native ESM, no bundler/build step) with a direct 1:1 port path to Rust.  
**Dependencies:** Zero native, DOM/Canvas, or GPU dependencies. Pure typed-array (`Float64Array`, `Int32Array`, `Uint8Array`) memory model. Vendored `libsodium` (relative ESM import) used for ChaCha20-Poly1305 IETF AEAD and Argon2id KDF.  
**Integration Interfaces:** Custom 8×8 Orthonormal DCT/IDCT Engine, Aegis Cycle-Walking Feistel Permutation (`aegisFeistel`, bootstrap only), shared Murmur3 `createCycleWalkingFeistel` (octant tuples + channel interleaver), RFC 8439 ChaCha20 DRBG, ChaCha20-Poly1305 IETF AEAD, Polar `(512, 168)` CA-SCL8, and Unchunked 8-State Log-MAP Turbo. Standalone `AegisEngine` only — no STC/batch/CLI/UI wiring (out of scope for v5.0).

---

## 1. Rust-First JavaScript Prototyping Rules

1. **Flat Contiguous Memory Only:** Never allocate nested arrays like `blocks[b][k]`. Represent the entire Luma DCT grid as a single `Int32Array(numBlocks * 64)` for quantized values and `Float64Array(numBlocks * 64)` for unquantized or spatial values. Index coefficient `r` (`0..63`) of block `b` strictly as `grid[(b << 6) | r]`.
2. **Exact Unsigned Integer Arithmetic:** JavaScript bitwise operators truncate to signed 32-bit integers. Use explicit unsigned shifts (`>>> 0`) and `Math.imul` for `u32` operations, or `BigInt` masked with `0xFFFFFFFFFFFFFFFFn` for `u64` operations, so test vectors match Rust bit-for-bit.
3. **Deterministic Ties-To-Even Rounding:** Never use `Math.round(x)` (which rounds half-way values toward $+\infty$ whereas Rust `f64::round_ties_even` rounds half-way values to the nearest even integer). Use `roundNearestEven(x)` everywhere.
4. **Zero Heap Allocations in Hot Loops:** Pre-allocate reusable scratch buffers (64-element block scratch, 8-element tuple buffers, Turbo trellis buffers) outside block and tuple loops.
5. **Ephemeral Secret Zeroization:** Clear all derived subkeys (`K_boot`, `K_feistel`, `K_proj`, `K_dither`, `K_aead`), HKDF `okm`, and intermediate plaintext/LLR buffers via `zeroizeBytes` inside `try / finally` blocks on both encode and decode paths.

---

## 2. Constants, Tables & Operating Profiles

### 2.1 Zig-Zag Scan Order (`ZIGZAG_TO_RASTER`)

`Uint8Array(64)` mapping zig-zag index `z` (`0..63`) to flat 8×8 raster index `r = 8 * u + v` (`0..63`):

```text
 0,  1,  8, 16,  9,  2,  3, 10,
17, 24, 32, 25, 18, 11,  4,  5,
12, 19, 26, 33, 40, 48, 41, 34,
27, 20, 13,  6,  7, 14, 21, 28,
35, 42, 49, 56, 57, 50, 43, 36,
29, 22, 15, 23, 30, 37, 44, 51,
58, 59, 52, 45, 38, 31, 39, 46,
53, 60, 61, 54, 47, 55, 62, 63
```

### 2.2 Canonical Anchor Quantization Table (`Q_FLOOR_QF66_RASTER`)

Standard IJG Luma table scaled to QF 66 (`S = floor(5000 / 66) = 75`; `Q_r = max(1, floor((Q_base_r * 75 + 50) / 100))`), stored as `Float64Array(64)` in 8×8 raster order. Both encoder and decoder hardcode this table to compute lattice step size $\delta_z$ so extraction is blind to whatever DQT table a platform attaches:

```text
12,  8,  8, 12, 18, 30, 38, 46,
 9,  9, 11, 14, 20, 44, 45, 41,
11, 10, 12, 18, 30, 43, 52, 42,
11, 13, 17, 22, 38, 65, 60, 47,
14, 17, 28, 42, 51, 82, 77, 58,
18, 26, 41, 48, 61, 78, 85, 69,
37, 48, 59, 65, 77, 91, 90, 76,
54, 69, 71, 74, 84, 75, 77, 74
```

### 2.3 Output & Channel-Simulation Quantization Tables

Generate standard IJG Annex K tables via the standard scaling formula:
* `Q_OUT_92_LUMA` / `Q_OUT_92_CHROMA`: Standard IJG Luma and Chroma tables at QF 92 (`S = 16`), used to emit the final JPEG.
* `Q_SIM_60_LUMA`, `Q_SIM_64_LUMA`, `Q_SIM_66_LUMA`, `Q_SIM_68`: Standard IJG Luma tables at QF 60, 64, 66, and 68 for ensemble channel simulation.
* `Q_SIM_SOCIAL`: Non-IJG custom social-platform Luma table (QF 64 IJG base, low-frequency clamped $\le 16$, mid-frequency $\times 1.25$, high-frequency $\times 1.50$), stored in 8×8 raster order:

```text
12,  8,  8, 12, 21, 36,  56,  66,
 9,  9, 10, 18, 24, 63,  65,  60,
10,  9, 15, 21, 44, 62,  75,  60,
10, 15, 20, 32, 56, 95,  87,  68,
16, 20, 41, 60, 74, 117, 111,  83,
26, 38, 60, 69, 87, 113, 122,  99,
53, 69, 84, 95, 111, 131, 129, 110,
78, 99, 102, 107, 122, 108, 111, 107
```

### 2.4 Canonical 16-Tap Extremal-Phase Daubechies `db8` Analysis Filters

Hardcoded exact IEEE-754 `float64` literals (matching MATLAB/PyWavelets `db8` and Holub & Fridrich J-UNIWARD; QMF identity `DB8_LPDF[n] = ((-1) ** n) * DB8_HPDF[15 - n]`):

* **`DB8_HPDF` (`Float64Array(16)`):**
  `-0.054415842243104008, 0.31287159091429995, -0.67563073629728976, 0.58535468365420673, 0.015829105256349306, -0.28401554296154691, -0.00047248457391328279, 0.12874742662047847, 0.017369301001807547, -0.044088253930794755, -0.013981027917398282, 0.0087460940474057766, 0.0048703529934515741, -0.00039174037337694705, -0.00067544940645056933, -0.00011747678412476953`
* **`DB8_LPDF` (`Float64Array(16)`):**
  `-0.00011747678412476953, 0.00067544940645056933, -0.00039174037337694705, -0.0048703529934515741, 0.0087460940474057766, 0.013981027917398282, -0.044088253930794755, -0.017369301001807547, 0.12874742662047847, 0.00047248457391328279, -0.28401554296154691, -0.015829105256349306, 0.58535468365420673, 0.67563073629728976, 0.31287159091429995, 0.054415842243104008`

### 2.5 Operating Profiles & Carrier Floor

* **Profile 0 (`FORTRESS`):** Active zig-zag modes `z = 1..9` (`kMax = 9`), spread length `L = 8`, step multiplier $\gamma = 2.25$, max weight cap `wCap = 0.45`, Turbo rate `31/50` (`0.62`). Survives harsh recompression down to QF 58–60 and non-IJG custom social-platform tables (Facebook, WhatsApp HD, Instagram).
* **Profile 1 (`VAULT`):** Active zig-zag modes `z = 1..14` (`kMax = 14`), spread length `L = 8`, step multiplier $\gamma = 2.25$, max weight cap `wCap = 0.45`, Turbo rate `37/50` (`0.74`). Survives recompression down to QF 66–68 and custom tables (Telegram, iCloud, Discord, Slack).
* **Bootstrap Header Channel:** Mode `z = 1` (raster index `1`), `512` Polar `(512, 168)` CA-SCL8 tuples, `L_boot = 4`, $\gamma_{\text{boot}} = 2.25$ ($\delta_{\text{boot}} = 2.25 \times 8 = 18.0$), `BOOT_BLOCKS = 2048`.
* **Minimum Carrier Grid Size:** $N_B = (W / 8) \times (H / 8) \ge 4096$ blocks (at least $512 \times 512$ px). Throw `ERR_CARRIER_TOO_SMALL` if $N_B < 4096$.

---

## 3. Key Schedule, Deterministic PRNG & Cryptographic Permutation

### 3.1 Master Key Boundary & Password KDF

`AegisEngine` is strictly keyed by a raw 32-byte `masterKey` (`Uint8Array(32)`). Password derivation is kept in a separate helper `deriveAegisMasterKey(password, { pepper = "" })`:
* Salt (16 bytes): `SHA-256("OLLIE-AEGIS-V5-MASTER-KDF" || utf8(pepper))[0..15]`
* KDF: Argon2id (`passes = 3`, `memory = 65536 KiB`, `parallelism = 1`, `tagLength = 32` bytes).

### 3.2 HKDF-SHA256 Subkey Schedule (RFC 5869)

1. **Bootstrap Subkey (Carrier-Independent):**
   * `IKM`: `masterKey` (32 bytes), `salt`: 32 zero bytes, `info`: `"AEGIS-V5-BOOTSTRAP"` $\rightarrow$ `K_boot` (32 bytes).
2. **Per-Carrier Payload Subkeys:**
   * `carrierSalt`: 16 random bytes via CSPRNG on encode (or read from decoded bootstrap header on decode).
   * `IKM`: `masterKey` (32 bytes), `salt`: `carrierSalt` (16 bytes), `info`: `"AEGIS-V5-PAYLOAD"` $\rightarrow$ `okm` (128 bytes):
     * `K_feistel = okm[0..31]`
     * `K_proj    = okm[32..63]`
     * `K_dither  = okm[64..95]`
     * `K_aead    = okm[96..127]`

### 3.3 Deterministic ChaCha20 Stream PRNG (`ChaCha20Drbg`)

* Pure-JS RFC 8439 ChaCha20 block function (`chacha20Block`), cross-validated against libsodium AEAD.
* **Block Counter:** Always `0` for DRBG draws (AEAD payload encryption uses counter `1`).
* **12-Byte Nonce:** Three little-endian `u32` integers `(domain, modeZ, tupleIndex)`.
* **Frozen Domain Tags:**
  * `domain = slotId` (`0..15`): Bootstrap Pass A (`K_boot`, `z = 1`, `idx = t`)
  * `domain = 16`: Payload Pass B projection signs (`K_proj`, `z`, `j`)
  * `domain = 17`: Payload Pass B dither (`K_dither`, `z`, `j`)
* **Byte Layout:**
  * Bipolar signs $s_i \in \{-1.0, +1.0\}$: extracted MSB-first from the start of the keystream block (`bit = (block[i >>> 3] >>> (7 - (i & 7))) & 1`; `+1.0` if `1`, else `-1.0`).
  * Uniform dither $d \in [-\delta/2, +\delta/2)$: read LE `u32` at byte offset `Math.ceil(L / 8)` (offset `1` for both `L = 4` and `L = 8`), compute `((u32Val / 4294967296.0) - 0.5) * delta`.

### 3.4 Cryptographic Cycle-Walking Feistel (`aegisFeistel`)

* 8-round Cycle-Walking Feistel over the next power of two $\ge N$.
* **Subkeys:** First 16 little-endian `u32` words of `chacha20Block(key, counter = 0, zeroNonce12)` (2 subkeys `(subkey0, subkey1)` per round `r = 0..7`).
* **Round PRF:** Initialize `(a, b, c, d) = (x, subkey0, subkey1, (tweak ^ r) >>> 0)`, execute **two** ChaCha quarter-rounds on `(a, b, c, d)`, XOR the 4 output words, and pass through Murmur3 `fmix32` finalizer (`h ^= h >>> 16; h = imul(h, 0x85EBCA6B); h ^= h >>> 13; h = imul(h, 0xC2B2AE35); h ^= h >>> 16`).

---

## 4. Wire Framing & Hybrid Soft-Decision ECC

### 4.1 21-Byte Bootstrap Header (`168` Bits $\rightarrow$ `512` Polar-Coded Bits)

Byte layout of `headerBytes` (21 bytes):
* `0..15`: `carrierSalt` (16 bytes)
* `16`: `(5 << 4) | (profileId & 0x0F)` (`version = 5`, `profileId` $\in \{0, 1\}$)
* `17..18`: `ciphertextLen` (`u16_le`, equals `plaintextShard.length + 16`, valid range `16..65535`)
* `19..20`: `CRC-16/IBM-SDLC` (`u16_le`, poly `0x1021`, init `0xFFFF`, `refIn = true`, `refOut = true`, `xorOut = 0xFFFF`) computed over `headerBytes[0..18]`.

**Polar `(512, 168)` CA-SCL8 Encoding:**
1. Compute Polarization Weight for `i = 0..511` (`n = 9`):
   $$W(i) = \sum_{k=0}^{8} \left((i \ggg k) \mathbin{\&} 1\right) \cdot 2^{k/4}$$
2. Sort indices ascending by $W(i)$ (tie-break: lower index first). Select the `168` highest-weight indices, sorted ascending by index `i`, as `infoPositions`; freeze the remaining `344` indices to `0`.
3. Unpack `headerBytes[0..20]` MSB-first into `168` bits, place into `u[infoPositions[0..167]]`, and apply the in-place $O(N \log N)$ XOR butterfly transform (`step = 1, 2, ..., 256`: `u[i + j] ^= u[i + j + step]`) to obtain `512` coded bootstrap bits.

### 4.2 Payload AEAD & Unchunked 8-State Turbo Coding

1. **ChaCha20-Poly1305 IETF AEAD (Zero Padding):**
   * `key`: `K_aead` (32 bytes), `nonce`: 12 zero bytes, `aad`: `headerBytes[0..18]` (19 bytes).
   * Encrypt `plaintextShard` directly $\rightarrow$ `ciphertextWithTag` (`ciphertextLen = plaintextShard.length + 16` bytes, `K = ciphertextLen * 8` bits, `K >= 128`).
2. **Exact Integer Coded Length (`N_coded`):**
   * `FORTRESS`: `num = 50, den = 31` (rate `31/50 = 0.62`); `VAULT`: `num = 50, den = 37` (rate `37/50 = 0.74`).
   * `rawTarget = Math.floor((K * num + den - 1) / den)`
   * `P_total = Math.min(2 * K, Math.max(2, rawTarget - K - 12))`
   * `P1 = P_total >>> 1`, `P2 = P_total - P1`, `N_coded = K + P1 + P2 + 12`.
3. **Pruned-QPP Interleaver (`pi[0..K-1]`):**
   * `M = 1 << Math.max(4, 32 - Math.clz32(K - 1))`, `mask = M - 1`
   * `f1 = (Math.floor(Math.sqrt(2 * M)) | 1) & mask`, `f2 = M >>> 2`
   * For `x = 0..M-1`: `y = (Math.imul(f1, x) + ((x & 1) * f2)) & mask`; if `y < K`, append `y` to `pi`.
4. **8-State Constituent RSC (`G0 = 0o13`, `G1 = 0o15`):**
   * State `s` $\in 0..7$: `s0 = (s >>> 2) & 1`, `s1 = (s >>> 1) & 1`, `s2 = s & 1`.
   * Step for bit `u`: `fb = u ^ s1 ^ s2`, `par = fb ^ s0 ^ s2`, `nextState = (fb << 2) | (s0 << 1) | s1`.
   * Encode `u[0..K-1]` $\rightarrow$ `p1`, and `u[pi[0..K-1]]` $\rightarrow$ `p2`. Terminate each trellis over 3 tail steps forcing `u = s1 ^ s2` (`fb = 0`), emitting `(ts1, tp1)` and `(ts2, tp2)`.
5. **Staggered Puncturing & Coded Stream Layout:**
   * `keep1[Math.floor((j * K) / P1)] = 1` for `j = 0..P1-1`.
   * `keep2[Math.floor((j * K + (K >>> 1)) / P2) % K] = 1` for `j = 0..P2-1`.
   * Emit `N_coded` bits in order: `u[0..K-1]` $\parallel$ kept `p1` $\parallel$ kept `p2` $\parallel$ `ts1[0], tp1[0], ts1[1], tp1[1], ts1[2], tp1[2]` $\parallel$ `ts2[0], tp2[0], ts2[1], tp2[1], ts2[2], tp2[2]`.
6. **Channel Bit Interleaver:**
   * Permute the `N_coded` coded bits via the shared `createCycleWalkingFeistel(N_coded, K_feistel, tweak = 0xFF)` (Murmur3-fmix32 PRF, `feistel-permutation.js` — **not** `aegisFeistel`) before Stage 4 Pass B embedding so systematic, parity, and tail bits spread uniformly across all active modes and octants.

---

## 5. Encoder Pipeline (Stages 0 to 5)

### Stage 0: Geometry Ceiling & YCbCr 4:2:0 Canonicalization

1. DOM-free RGB/RGBA input `(W, H)`. If `max(W, H) > maxDim` (default `maxDim = 1600`), downscale proportionally so `max(W, H) <= maxDim`. Never upscale or alter native dimensions already $\le \text{maxDim}$ except for mod-16 alignment.
2. For each axis, center-crop to `Math.floor(dim / 16) * 16` if `dim >= 512`, or edge-replicate pad to `Math.ceil(dim / 16) * 16` if `dim < 512`. Verify $N_B \ge 4096$.
3. Convert RGB to full-range ITU-R BT.601 YCbCr 4:2:0 (`Y` in `0..255` at `W × H`; `Cb`, `Cr` 2×2 box-averaged to `W/2 × H/2`).
4. Level-shift `Y - 128.0` and run orthonormal Forward DCT into flat `Float64Array(N_B * 64)` (`cGrid`).
5. Level-shift `Cb - 128.0`, `Cr - 128.0`, FDCT, quantize once with `Q_OUT_92` chroma (`roundNearestEven`), and leave unmodified through Stages 1–5.

### Stage 1: Conditional Overflow Alleviation (BPOA)

* **Auto by default (`options.applyBpoa` omitted):** Activates only when `> 70%` of blocks touch rail saturation (`xMin < 6.0 || xMax > 249.0`, counted by `countSaturatedBlocks`), preserving natural `0..5` and `250..255` image histograms across albums. `applyBpoa: true` forces it on; `applyBpoa: false` forces it off.
* When active, gently nudges block DC toward `128.0` (max `4.0` levels) and contracts AC by $\alpha \in [0.82, 1.0]$ followed by `Q_OUT_92` spatial sync.

### Stage 2: Unquantized J-UNIWARD Cost Map & Rail-Aware Headroom

1. Reconstruct spatial Luma plane `Y_spatial` (`H × W`) from `cGrid` and record per-block `headroom = [xMin, 255 - xMax]` and extremal pixel positions.
2. Convolve `Y_spatial` with 16-tap `DB8_LPDF` / `DB8_HPDF` directional filter banks (`LH`, `HL`, `HH`) using whole-plane half-sample symmetric mirror padding (`pad = 15`, rule `-px - 1` and `2 * axisLen - 1 - px`) via separable 1D-H then 1D-V passes.
3. Project spatial predictability $S^{(k)} = 1 / (|W^{(k)}| + 2^{-6})$ onto unquantized DCT distortion cost $\rho(b, r)$ for active modes `z = 1..K_max` (`r = ZIGZAG_TO_RASTER[z]`) using exact rank-1 separable 1D contractions of $|\phi_u * f_y^{(k)}|$ and $|\phi_v * f_x^{(k)}|$.
4. **Smooth Rail-Aware Penalty:** If `minHeadroom = Math.min(xMin, 255 - xMax) < 12`, scale:
   $$\rho(b, r) \leftarrow \rho(b, r) \cdot \left(1 + 9 \cdot \left(1 - \frac{\text{minHeadroom}}{12}\right)\right)$$
5. Compute quadratic inverse-cost weights `w(b, r) = 1.0 / (rho(b, r) * rho(b, r) + 1e-6)` stored in `Float64Array(N_B * 64)` indexed strictly by `(b << 6) | r` (DC and inactive modes = `0`).

### Stage 3: 16-Slot Bootstrap Diversity & 8-Octant Stratified Tuples

1. **Bootstrap Slot Reservation (`z = 1`):** Draw `slotId` uniformly in `0..15` via CSPRNG (or optional `options.slotId`). Permute `0..N_B-1` via `aegisFeistel(N_B, K_boot, tweak = slotId)` and reserve the first `2048` blocks as `bootBlocks[0..2047]`. Exclude these `2048` blocks from Pass B `z = 1` only.
2. **8-Octant Spatial Stratification:** Assign each block `(bx, by)` to `octant = (min(3, floor(4 * by / blocksH)) << 1) | min(1, floor(2 * bx / blocksW))`. For each payload mode `z = 1..K_max`, gather eligible blocks per octant, set $T_z = \min_{\text{oct}} |\text{octantList}(z, \text{oct})|$, and permute each octant independently via the shared `createCycleWalkingFeistel(len, K_feistel, tweak = (z << 4) | oct)` (Murmur3-fmix32 PRF — **not** `aegisFeistel`).

### Stage 4: Sequential Lattice W-STLM Embedding & Ensemble Refinement

* **Pass A (Bootstrap, `z = 1`, `512` tuples, `L = 4`, $\delta_{\text{boot}} = 18.0$):**
  * Draw 4 signs and 1 dither from `ChaCha20Drbg(K_boot, domain = slotId, z = 1, idx = t)`.
  * Shift each block uniformly (`weight = 0.25`) onto nearest target lattice point `pStar`, then run `refineToLattice` + `refineAgainstSimulated` against the 4-table ensemble `[Q_SIM_60, Q_SIM_64, Q_SIM_68, Q_SIM_SOCIAL]`.
* **Pass B (Payload, `z = 1..K_max`, `L = 8`, $\delta_z = 2.25 \cdot Q_{\text{FLOOR}}[r]$):**
  * Normalize `w[0..7]` onto the simplex with `wCap = 0.45` (3 water-filling iterations).
  * Draw 8 signs from `ChaCha20Drbg(K_proj, domain = 16, z, j)` and dither from `ChaCha20Drbg(K_dither, domain = 17, z, j)`.
  * Compute oblique coordinate shift $\Delta_i = (p^* - p)\sqrt{8}\, s_i \tilde{w}_i$. Rail guard: if `min(headroomLow, headroomHigh) < 0.25 * |Δ_i|` and the shift's sign at the block's extremal pixel (IDCT basis bound $0.25\cdot|\Delta_i|$) would push that pixel past `0` or `255`, zero that coordinate's shift (no redistribution; `refineToLattice` compensates on the remaining coordinates).
  * **Multi-Table Ensemble Refiner (`refineAgainstSimulated` & `refineToLattice`):**
    * `FORTRESS`: `[Q_SIM_60, Q_SIM_64, Q_SIM_68, Q_SIM_SOCIAL]`
    * `VAULT`: `[Q_SIM_66, Q_SIM_68, Q_SIM_SOCIAL]`
    * Test single-coordinate `±Q_OUT_92[r]` steps (up to `L` attempts) to maximize worst-case signed margin `δ/4 - eOwn` across the ensemble, keeping per-coefficient distortion bounded.
  * **Inter-Pass Quantization Sync (`syncBlockQuantizationOnly`):** At the end of each pass `z`, quantize/unquantize modified blocks to `Q_OUT_92` so pass `z + 1` sees exact `Q_OUT_92`-aligned DCT baselines without destructive inter-pass spatial rounding.

### Stage 5: Joint Multi-Mode Lookahead Polish & JPEG Emission

1. Build reverse index `blockToTuples(b)` and simulate channel recompression across all blocks (`Q_OUT_92 -> IDCT + 128 -> roundNearestEven & clamp 0..255 -> -128 -> FDCT -> Q_SIM_68 -> unquantize`).
2. For each embedded tuple with simulated signed margin `< 0.12 * delta`, test a discrete `±Q_OUT_92[r]` step on the highest-weight block `bStar`, re-simulate `bStar`, and commit if and only if `newMargin > margin` and all sibling tuples touching `bStar` maintain `siblingMargin >= 0.15 * deltaSibling` (updating `cSim` for `bStar` in place on commit).
3. Quantize final `cGrid` by `Q_OUT_92` via `roundNearestEven` and emit baseline YCbCr 4:2:0 JPEG via `codec/encoder.js` (standard Annex K Huffman tables).

---

## 6. Decoder Pipeline (Zero-IDCT Soft-Decision Extraction)

**Fast-Path Rule:** Parse quantized Luma DCT grid `qRx` and attached Luma DQT `QRx` directly from the JPEG bitstream. Never run IDCT, FDCT, or J-UNIWARD during decoding.

1. **Unquantize:** Verify `W % 8 === 0`, `H % 8 === 0`, $N_B \ge 4096$. Compute `cRx[(b << 6) | r] = qRx[(b << 6) | r] * QRx[r]`.
2. **Log-Domain Soft LLR Extractor (`computeLatticeLlr(pHat, d0, delta, qRx)`):**
   * $\sigma = \sqrt{q_{\text{Rx}}^2 / 12 + 0.35^2}$
   * $y = (\hat{p} - d_0) - \delta \cdot \text{roundNearestEven}((\hat{p} - d_0) / \delta)$
   * Compute 3-term wrapped-Gaussian log-likelihoods over $k \in \{-1, 0, +1\}$ via `logSumExp`:
     $$\text{lp}_0 = \operatorname{logSumExp}_k\!\left(-\tfrac{1}{2}\left(\frac{y - k\delta}{\sigma}\right)^2\right), \quad \text{lp}_1 = \operatorname{logSumExp}_k\!\left(-\tfrac{1}{2}\left(\frac{y - (k + 0.5)\delta}{\sigma}\right)^2\right)$$
   * Return $\text{clamp}(\text{lp}_0 - \text{lp}_1, -30.0, 30.0)$ (positive favors `0`, negative favors `1`).
3. **16-Slot Bootstrap Probe (`slotId = 0..15`):**
   * Derive `K_boot`. For `slotId = 0..15`, reconstruct `bootBlocks(slotId)`, extract `512` soft LLRs on `z = 1` ($\delta_{\text{boot}} = 18.0$), and run Polar `(512, 168)` CA-SCL8 (min-sum `f`/`g` with transformed left-child partial sums, path metric `+= |llr|` on disagreement).
   * Select the lowest-`pm` candidate passing `CRC-16/IBM-SDLC`, `version === 5`, `profileId in {0, 1}`, and `16 <= ciphertextLen <= 65535`. The first passing `slotId` locks the `z = 1` exclusion mask. If all 16 slots fail, throw `ERR_HEADER_AUTH_FAILED`.
4. **Payload LLR Extraction & Channel De-Interleaving:**
   * Derive `K_feistel`, `K_proj`, `K_dither`, `K_aead` from `carrierSalt`. Reconstruct octant tuples, extract `N_coded` soft LLRs via `computeLatticeLlr`, and invert `createCycleWalkingFeistel(N_coded, K_feistel, tweak = 0xFF)`.
5. **Unchunked Log-MAP Turbo Decoding:**
   * Demultiplex systematic, kept `p1`/`p2` (unkept parity positions stay at the `Float64Array` default `0.0` — erasure LLRs), and 12 tail LLRs.
   * Run full Log-MAP BCJR (`maxStar`) for up to `8` iterations, normalizing `alpha` and `beta` at every step.
   * **Early Exit:** Starting after iteration 3, terminate early if all `K` hard decisions from `Lpost` match the previous iteration AND `min(|Lpost|) >= 4.0`.
6. **AEAD Verification & Zeroization:**
   * Pack decoded `K` bits MSB-first into `ciphertextWithTag` (`ciphertextLen` bytes). Verify and decrypt with ChaCha20-Poly1305 IETF (`K_aead`, 12 zero-byte nonce, `aad = headerBytes[0..18]`). Throw `ERR_AEAD_TAG_MISMATCH` on failure. Zeroize all ephemeral buffers in `finally`.

---

## 7. Module Structure

* `src/algebraic/discrete-cosine/aegis-constants.js` — `ZIGZAG_TO_RASTER`, `Q_FLOOR_QF66_RASTER`, `Q_SIM_SOCIAL`, IJG table generator, profile configs
* `src/algebraic/discrete-cosine/aegis-dct-bpoa.js` — orthonormal `fdct8x8`/`idct8x8`, conditional BPOA, `syncBlockQuantizationOnly`, `countSaturatedBlocks`
* `src/utils/aegis-math.js` — `roundNearestEven`, `normalizeCappedWeights`, `crc16Sdlc`
* `src/utils/zeroize.js` — `zeroizeBytes`
* `src/information-theory/cryptography/aegis-chacha.js` — pure-JS RFC 8439 ChaCha20 block, `ChaCha20Drbg` (domains `0..17`), libsodium AEAD wrapper
* `src/information-theory/cryptography/aegis-key-schedule.js` — `deriveAegisMasterKey` (Argon2id), HKDF-SHA256 subkeys
* `src/information-theory/cryptography/aegis-feistel.js` — 8-round ChaCha-QR + `fmix32` `aegisFeistel` (bootstrap reservation only)
* `src/information-theory/cryptography/feistel-permutation.js` — shared Murmur3-fmix32 `createCycleWalkingFeistel` (octant tuples + channel interleaver; also used by legacy STC)
* `src/information-theory/steganography/aegis-juniward-fast.js` — 16-tap `db8` separable wavelet planes, rank-1 1D contractions, rail-aware `computeAegisCosts`
* `src/information-theory/steganography/aegis-lattice.js` — lattice projection & `computeLatticeLlr`
* `src/information-theory/steganography/aegis-polar.js` — Polar `(512, 168)` PW ordering & CA-SCL8
* `src/information-theory/steganography/aegis-turbo.js` — Pruned-QPP interleaver, 8-state RSC, Log-MAP BCJR with early exit
* `src/information-theory/steganography/aegis-framing.js` — 21-byte header, AEAD framing
* `src/information-theory/steganography/aegis-tuples.js` — 16-slot bootstrap reservation + 8-octant stratified tuples
* `src/information-theory/steganography/aegis-polish.js` — Stage 5 lookahead polish & non-interference gate
* `src/information-theory/steganography/aegis-stage0.js` — DOM-free geometry, BT.601 4:2:0, JPEG emit, Zero-IDCT decode parser
* `src/information-theory/steganography/aegis-encoder.js` — Stages 1–5 encoder + multi-table ensemble refiner
* `src/information-theory/steganography/aegis-decoder.js` — Zero-IDCT 16-slot Polar + Turbo decoder
* `src/information-theory/steganography/aegis-engine.js` — standalone `AegisEngine` (`encode` / `decode`)
* `test/fixtures/aegis-golden-vectors.json` — Rust 1:1 parity fixture (v3)
* `test/information-theory/steganography/aegis-cross-encoder.test.js` — Node + Pillow `libjpeg` cross-encoder acceptance suite
* `scripts/audit-aegis-stealth.mjs` — forensic/deniability telemetry harness (Phase 3)
* `scripts/pil-recompress.py` — Pillow `libjpeg` recompression helper (raster-order `qtables`, quality 50 = verbatim)

---

## 8. Mandatory Acceptance Tests & Verified Benchmarks

1. **Determinism & Bijection:** `roundNearestEven` ties-to-even; `aegisFeistel` bijection over non-power-of-two domains (`3750, 17956, 30000`); Pruned-QPP bijection across `K = 128..24736`; `normalizeCappedWeights` sum `=== 1.0`, max `<= 0.45`; 16-tap `db8` algebraic invariants.
2. **Hybrid ECC & Slot Diversity:** Polar `(512, 168)` CA-SCL8 differential check + 16-slot bootstrap roundtrip and wrong-key rejection; Turbo Log-MAP early-exit equivalence vs. forced 8-iteration decode; `computeLatticeLlr` finite behavior from `qRx = 1` to `16`.
3. **Cross-Encoder Recompression Torture Test (Self + External Pillow `libjpeg`):**
   * On `1600 × 1200` half-sky/half-texture and smooth-chroma covers:
     * `FORTRESS` (`2.2 KB`): 100% authenticated recovery at QF `80, 72, 66, 64, 62, 60, 58`, `Q_SIM_SOCIAL`, and an unseen custom non-IJG table; Luma PSNR vs. clean `Q_OUT_92` baseline `>= 45.0 dB` (measured `46.37 dB`).
     * `VAULT` (`4.4 KB`): 100% authenticated recovery at QF `80, 72, 68, 66`, `Q_SIM_SOCIAL`, and an unseen custom table; Luma PSNR vs. clean `Q_OUT_92` baseline `>= 42.5 dB` (measured `43.45 dB`).
4. **High-Key Saturation & Natural Histogram Preservation:** `2.0 KB` (`FORTRESS`) in an 85% near-white image (`Y` in `245..255`) survives QF 68 via automatic BPOA fallback; normal covers with true `0` and `255` pixels preserve black/white extrema via Stage 2 rail-aware costs without blanket BPOA clipping.
5. **Hardening & Rust 1:1 Parity:** Wrong `masterKey` $\rightarrow$ `ERR_HEADER_AUTH_FAILED`; tampered payload $\rightarrow$ `ERR_AEAD_TAG_MISMATCH`; zero-IDCT decode invariant; 13/13 golden parity vector assertions in `test/fixtures/aegis-golden-vectors.json`.