# Ollie — Steganographic Password Vault

**Ollie** hides an AES-256-GCM-encrypted password vault inside ordinary JPEG photos.
The photos look normal and upload to any image host, while carrying a tamper-evident,
fault-tolerant secret.

Everything is plain JavaScript with zero runtime npm dependencies. A single vendored
WebAssembly binary (`src/vendor/argon2/`, from OpenPGP.js) provides Argon2id
memory-hard key derivation. Every other algorithm is hand-implemented in readable
modules with exhaustive tests, so the entire security envelope can be audited
end-to-end.

> **Pre-release.** Format v4.1 is the only format; there are no users and no legacy
> data. Format changes are free, and sample vaults regenerate via
> `scripts/create-sample-vault.mjs`. The project is symmetric-only by design
> (see [Security Model](#security-model)).

---

### Feature Highlights

- **Format v4.1 Steganography:** Rate-distortion optimal **Syndrome-Trellis Codes
  (STC)** combined with **Directional J-UNIWARD** spatial Daubechies db8 wavelet
  distortion modeling, asymmetric directional cost scaling, and anti-SCA key
  randomization. STC runs with constraint height `h = 8` and submatrix width
  `w ≤ 16`.
- **Trap-Immune Carrier Salt (`carrierSalt`):** Derived from canonical component
  counts, quantization tables, and carrier-invariant DC coefficients, preventing
  chosen-carrier trap attacks while guaranteeing uniform carrier independence.
- **Decoupled Key Derivation Chain:** Argon2id master keys expanded via RFC 5869
  HKDF with independent domain separation for envelope encryption, STC matrices,
  and distortion seeds.
- **Key Commitment (all seal paths):** Every AES-256-GCM encryption appends an
  HKDF-derived commitment tag, verified in fixed time *before* decryption —
  AES-GCM alone is not key-committing.
- **AAD Binding:** Envelope metadata (entry id, bucket size, CSS threshold/total)
  is bound into the GCM authentication tag, so ciphertexts cannot be transplanted
  between contexts.
- **Zero-Length Opaque Framing:** No unencrypted headers, magic bytes, length
  counters, or salt metadata are exposed in the carrier. Ciphertexts are padded
  with CSPRNG noise to discrete power-of-two buckets (256 B … 128 KB), with a
  bit-31 Deflate-expansion bypass.
- **Binary Slice Stego-Payload Framing:** Zero-copy raw binary stripes embedded
  directly inside carrier envelopes, eliminating Base64 overhead in
  steganographic storage (≥ 20% byte footprint reduction on 1 KB chunks).
- **Rule 16 Positional Serialized Arrays (Tuples):** Wire, carrier, and export
  envelopes serialize as compact positional array tuples rather than labeled
  string-keyed JSON dictionary objects, enforced by strict fail-closed
  unpackers.
- **Argon2id Key Derivation Chain (RFC 9106):** Memory-hard password hashing
  (`t = 3, m = 64 MB, p = 1`) with enforced floors at every entry point and
  HKDF domain separation. There is no PBKDF2 anywhere in the codebase.
- **Multi-Carrier Storage with Threshold (`k`-of-`n`) Recovery:** Cauchy MDS
  erasure coding over GF(256) plus Shamir secret sharing of the data-encryption
  key: lose carriers down to the threshold and the vault still loads.
- **Tamper-Evident Carrier Manifests:** HMAC-SHA-256 authenticated under a key
  derived from the master password via Argon2id + HKDF, with per-carrier range
  checksums and revision counters.
- **APPn/COM Preservation:** Transcoding re-emits input APPn segments and COM
  comments verbatim (SPIFF is regenerated), so EXIF/XMP/ICC metadata survives
  embedding.
- **Live TOTP (RFC 6238):** Live 2FA codes rendered directly on entry cards with
  progress countdown and click-to-copy; secrets accepted as bare Base32 or full
  `otpauth://` URIs.
- **Universal CSV Import:** Direct password migration from Firefox, Chrome /
  Google Password Manager, Apple Passwords, KeePass, KeePassXC, Bitwarden, and
  LastPass exports.

---

### Published Standards Implemented

| Standard | What We Implement |
|----------|------------------|
| ITU-T T.81 / ISO/IEC 10918-1 | Baseline sequential DCT JPEG encoder and decoder |
| FIPS 197 | AES-256-GCM authenticated encryption |
| FIPS 180-4 | SHA-256 secure hash algorithm |
| RFC 2104 | HMAC-SHA-256 message authentication |
| **RFC 9106** | **Argon2id memory-hard password hashing (`t = 3, m = 64 MB, p = 1`)** |
| **RFC 5869** | **HKDF (HMAC-SHA-256) domain separation expansion** |
| NIST SP 800-38D | GCM authenticated encryption mode |
| **IEEE TIFS 2011** | **Syndrome-Trellis Codes (STC) dual-trellis Viterbi matrix encoding** |
| **EURASIP 2014** | **J-UNIWARD spatial Daubechies db8 wavelet distortion modeling** |
| RFC 4226 | HMAC-based one-time password (HOTP) |
| **RFC 6238** | **Time-based one-time password (TOTP)** |
| RFC 4648 | Base32 data encoding |
| ISO/IEC 18004 | QR Code bar code symbology (encoder and decoder) |

---

## Contributing

See [`CONTRIBUTING.md`](CONTRIBUTING.md) for coding conventions, TDD workflow,
and how to get oriented in the codebase.

## Security Model

### Optional TOTP Gate (Tier B)

Vault creation can enroll an optional TOTP code gate. **This is access control for the UI session,
not extra encryption**: the secret lives inside the encrypted vault document,
so anyone who has your master password can decrypt the vault file directly. It exists
to deter shoulder-surfing and opportunistic access to an unlocked session.
The enrollment dialog states this disclaimer verbatim.

| Property | Mechanism |
|----------|-----------|
| Confidentiality | AES-256-GCM per entry + AES-256-GCM opaque container envelope |
| Key Derivation | Argon2id (`t = 3, m = 64 MB, p = 1`) → HKDF-Expand (RFC 5869) with decoupled stego/envelope chains |
| Key Commitment | HKDF-derived tag on every encryption, fixed-time verified before decrypt |
| AAD Binding | Entry ids, bucket sizes, and CSS `k`/`n` bound into GCM tags |
| Carrier Invariance | Trap-immune `carrierSalt` (canonical Q + carrier-invariant DC coefficients) |
| Steganography | Syndrome-Trellis Codes (STC, `h = 8, w ≤ 16`) + Directional J-UNIWARD |
| Length Hiding | Zero-length framing + CSPRNG noise bucket padding (256 B … 128 KB) + Bit-31 Deflate bypass |
| Carrier Framing | Native binary slice framing (raw binary stripes, zero Base64 overhead in carriers) |
| Wire Serialization | Rule 16 Positional Array Tuples (no labeled JSON dictionaries) with fail-closed schema unpackers |
| Tamper Detection | HMAC-SHA-256 carrier manifests (Argon2id + HKDF MAC key, per-carrier range checksums) |
| Loss Tolerance | Cauchy MDS erasure coding + Shamir secret sharing (any `k` of `n` carriers) |
| Replay Detection | Strictly increasing revision counter bound into authenticated manifest |
| Size-Lie Defense | Carrier-bounded framing validation before any memory allocation |
| Quantum Posture | Symmetric-only cryptography: AES-256, SHA-256, HMAC-SHA-256, Argon2id |

**No asymmetric cryptography is used anywhere.** RSA, ECC, and Ed25519 are all broken
by Shor's algorithm on a sufficiently large quantum computer. Ollie restricts itself to
symmetric primitives, which Grover's algorithm only weakens quadratically (AES-256
retains ~128-bit quantum security). This is documented as a constitutional rule in
[`src/specs/rules/constitution.md`](src/specs/rules/constitution.md).

### What Ollie Does NOT Protect Against

- A keylogger capturing your master password as you type it
- Someone with both your password AND enough surviving carriers
- Re-encoding a carrier (e.g., social-media recompression): STC parity is not
  robust to JPEG recompression, so re-encoded carriers will fail to extract
- Quantum computers running Grover's algorithm with `> 2^128` logical qubits

---

## Quick Start

```bash
git clone git@github.com:jessebeard/Ollie.git
cd Ollie
npm test             # Full multithreaded suite: 1,177 tests across 166 files
```

Open `app/vault.html` in a modern browser (or serve locally via `npm run serve`) to use the visual vault.

### Headless CLI (Node 22+)

```bash
# Save a vault into carrier photos:
node scripts/cli.mjs save --fromExport vault.json --imagesDir ./photos --outDir ./stego --password "pw"

# Integrity check + identity report:
node scripts/cli.mjs verify --imagesDir ./stego --password "pw"

# Recover carriers back into a portable encrypted envelope:
node scripts/cli.mjs load --imagesDir ./stego --password "pw" --outExport restored.json

# Threshold recovery mode (lose n−k carriers and still recover):
node scripts/cli.mjs save --fromExport vault.json --imagesDir ./photos --outDir ./stego --password "pw" --threshold 2
```

---

## How It Works

```mermaid
flowchart LR
    DOC["Vault document<br/>(JSON, AES-GCM encrypted)"]
    SEAL["CSS envelope<br/>(random DEK + Shamir split)"]
    EC["Cauchy erasure coding<br/>(n coded stripes)"]
    MANIFEST["Positional Manifest Tuples<br/>(HMAC-SHA256 authenticated)"]
    OPAQUE["Opaque Framing<br/>(Deflate bypass + CSPRNG bucket padding)"]
    SLICE["Binary Slice Framing<br/>(zero Base64 overhead)"]
    STC["Stego Engine<br/>(Directional J-UNIWARD + STC Trellis)"]
    CARRIER["JPEG carrier photos"]

    DOC --> SEAL --> EC --> OPAQUE --> SLICE --> STC --> CARRIER
    MANIFEST --> SLICE
```

1. **Seal**: The vault document is encrypted under a fresh random 256-bit DEK (AES-256-GCM).
2. **Split**: The DEK is Shamir-secret-shared across carriers over GF(256).
3. **Code**: The sealed envelope is Cauchy-erasure-coded into coded stripes distributed
   proportionally across carriers by capacity.
4. **Opaque Frame**: Each stripe + its key share are compressed (with Bit-31 expansion bypass), CRC-32-checked,
   and padded with CSPRNG noise into a zero-length bucket (256 B … 128 KB) encrypted via AES-256-GCM.
5. **Binary Slice Frame**: The stripe is packaged with HMAC-authenticated positional manifest tuples directly
   into binary slice frames without Base64 encoding.
6. **Embed**: The wire envelope is embedded into JPEG DCT AC coefficients using Syndrome-Trellis Codes
   (STC) with distortion costs calculated via Directional J-UNIWARD spatial Daubechies db8 wavelets.
7. **Authenticate**: Every carrier carries an authenticated manifest tuple; on load, all
   copies must agree, verify under the password, and bind every extracted chunk.

Any `threshold` carriers recover the vault. Fewer reveal nothing.
Tampered, swapped, rolled-back, or corrupted sets fail closed.

For the complete byte-level specification see [`src/specs/container-wire-format.md`](src/specs/container-wire-format.md).

---

## Project Structure

```text
src/
  algebraic/            # Pure math transforms (DCT, quantization, zigzag, color)
  automata/             # Bit-level FSMs (readers, writers, Huffman codecs, parsers)
  codec/                # JPEG encoder, decoder, transcoder, capacity scanner, QR
  information-theory/
    cryptography/       # KDF chain (Argon2id + HKDF), AES-GCM, HMAC, TOTP, crypto-provider
    error-correction/   # Reed-Solomon over GF(256), interleaver, profiles
    secret-sharing/     # Shamir, CSS envelope, Cauchy erasure codec, GF(256)
    steganography/      # StegoEngine, OpaqueContainer, STCMatrix, JUniward, manifests, chunks, stego-payload
  structures/vault/     # Immutable vault model, secure records, CSV import
  utils/                # Compression, CRC32, encoding, logger, URL safety, atomic writer, sync SHA-256
  vendor/               # Vendored OpenPGP.js Argon2id WASM SIMD/non-SIMD engine
  specs/                # Normative specifications, project rules, living wireframe
app/                    # Browser UI (vault page, test runner)
scripts/                # CLI, dev server, golden-vector generator, corpus builder
test/                   # 1,177 tests: unit, integration, security, conformance, PBT, fuzz
                       # + fixtures/corpus: CC0/public-domain round-trip corpus
src/specs/WIREFRAME.md  # Complete mermaid.js architecture diagram
```

---

## Auditing This Codebase

Ollie is designed to be audited:

1. **Read the spec first**: [`src/specs/container-wire-format.md`](src/specs/container-wire-format.md)
   defines the exact byte layout at every layer.
2. **Follow the data flow**: plaintext → CSS seal → Cauchy erasure code → Opaque bucket framing → Binary slice framing → STC / J-UNIWARD embed → carrier.
3. **Check the crypto surface**: everything lives in `information-theory/cryptography/` and `src/vendor/argon2/`.
   Primitives: Argon2id, HKDF-Expand, AES-256-GCM, HMAC-SHA256, SHA-256.
4. **Verify the claims**: run `npm test` (1,177 tests across 166 test files).
   The most recent security audit is recorded in [`AUDIT_REPORT.md`](AUDIT_REPORT.md).
5. **Inspect the WASM binary**: `src/vendor/argon2/` contains the unmodified OpenPGP.js Argon2id WASM binary alongside its original MIT license, inlined as base64 to ensure zero-network offline operation. Its build flags are not in this repo and cannot be audited from the blob; the JS-side zeroization and data-independent addressing are covered by tests.

---

## Testing

```bash
npm test               # Full multithreaded suite: 1,177 tests across 166 files
PBT_SEED=N npm test   # Reproducible property-based runs
CORPUS_FULL=1 npm test # Corpus round-trip across all three size tiers
npm run lint           # ESLint
npm run typecheck      # Validates JSDoc type annotations
npm run outline:check  # Verifies the detailed outline matches the sources
```

The corpus round-trip test (`test/integration/corpus-roundtrip.test.js`) embeds and
extracts byte-exact payloads across 45 CC0/public-domain Wikimedia images in seven
texture categories (flat, noisy, photographic, gradient, text, high-frequency,
low-light). Rebuild the corpus with `node scripts/build-corpus.mjs`.

---

## License

ISC
