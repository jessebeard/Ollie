# Ollie — Project Wireframe

Complete mermaid.js map of the codebase: layers, module dependencies,
runtime pipelines, the wire-format stack, vault flows, and test architecture.

> **Living document** — see `src/specs/rules/code-quality.md` rule 15.
> Any change that adds/removes/renames/moves a module or changes a
> cross-layer dependency MUST update this file in the same change.
>
> Wire-level byte formats are normatively specified in
> `src/specs/container-wire-format.md`; this document shows structure only.

---

## 1. Directory Layout

```text
Ollie/
├── app/                          # Browser UI (ES modules, no framework)
│   ├── vault.html                # Vault page (entry HTML)
│   ├── test.html                 # Browser test runner (mirrors Node suite)
│   └── components/
│       ├── assets/               # SVG icons
│       └── vault/
│           ├── vault-ui.js       # Vault orchestrator (onboarding, rotation, 2FA, save/load/search)
│           ├── vault.css         # Styling: toasts, wizard, card grid, modals
│           └── components/
│               ├── drop-zone.js          # File drop (folder traversal)
│               ├── modal-manager.js      # Modal manager orchestrator
│               ├── onboarding-wizard.js  # First-run onboarding wizard
│               ├── qr-canvas.js          # QR code canvas renderer
│               ├── vault-modals.js       # Change password, 2FA settings, shortcuts modals
│               └── vault-view.js         # Card grid renderer + selection & scroll anchor
├── scripts/
│   ├── cli.mjs                   # Headless vault save/load/verify/totp/import-csv (Layer 3 -> Layer 2)
    ├── benchmark-aegis.mjs       # AEGIS per-stage timings incl. worst-case 16-slot probe
    ├── generate-aegis-vectors.mjs # AEGIS golden vectors v3 + per-stage checkpoint trace
    ├── audit-aegis-stealth.mjs   # AEGIS forensic/stealth telemetry harness
    ├── derive-daubechies.mjs     # Canonical db8 tap derivation (provenance)
    └── pil-recompress.py         # Pillow/libjpeg recompression helper for cross-encoder tests
│   ├── dev-server.js             # Local dev server
│   ├── generate-golden-vectors.mjs # Regenerates conformance vectors
│   ├── create-sample-vault.mjs   # Regenerates test/fixtures/sample vault
│   └── build-corpus.mjs          # Builds the CC0/public-domain round-trip corpus
├── src/
│   ├── algebraic/                # Pure math transforms (no I/O)
│   │   ├── colorspace/           # rgb-to-ycbcr
│   │   ├── discrete-cosine/      # forward-dct, inverse-dct (+spec variants)
│   │   ├── mappings/             # blocks, zigzag, up/downsampling, assembly
│   │   └── quantization/         # forward/inverse quantization
│   ├── automata/                 # Bit-level state machines
│   │   ├── bit-streams/          # bit-reader(s), bit-writer, bit-core
│   │   ├── entropy-coding/       # huffman encoder/decoder FSMs
│   │   └── parsers/              # marker/dht/dqt/sof/sos/spiff automata
│   ├── codec/                    # High-level orchestrators
│   │   ├── encoder.js  decoder.js  transcoder.js
│   │   ├── capacity-scanner.js  carrier-pool.js  carrier.worker.js  file-scanner.js
│   │   └── qr-encoder.js     qr-decoder.js
│   ├── information-theory/
│   │   ├── cryptography/         # kdf-chain (Argon2id + HKDF), kdf.worker.js, aes-gcm, hmac, totp, crypto-provider,
    │   │                         # aegis-key-schedule, aegis-chacha, aegis-feistel
│   │   ├── error-correction/     # galois-field, reed-solomon-codec, rs-interleaver
│   │   ├── secret-sharing/       # gf-shamir (k-of-n), css-envelope, cauchy-ec
│   │   └── steganography/        # stego-engine, opaque-container, stc-matrix, juniward,
    │   │                         # aegis-engine/-encoder/-decoder/-framing/-lattice/-polar/-turbo/
    │   │                         # -juniward-fast/-tuples/-polish/-stage0/-constants (Format v5.0)
│   │                             # chunk-manager, carrier-manifest, batch-embedder/-extractor
│   ├── structures/vault/         # immutable-vault, secure-record, csv-import
│   ├── utils/                    # crc32, encoding, compression, logger, url-safety,
│   │                             # escape-html, csv, base32, password-strength, aegis-math, zeroize,
│   │                             # concurrency (worker-pool, worker-adapter, worker-runtime, tuple-serializer)
│   ├── workflow/                 # Layer 2: headless workflow + hygiene engine (UI calls only this)
    │   ├── workflow-api.js       # export/import (STC + AEGIS), verify/drill, plan, wrappers
    │   ├── vault-session.js      # session lifecycle, key lifetime, hygiene clearing
    │   ├── hygiene-store.js      # in-memory factual state + event log (secret-free)
    │   ├── atomic-writer.js      # atomic multi-file writes with rollback (Layer 2 file I/O)
    │   └── transport/            # format-pluggable: stc-batch-transport, aegis-transport
    │   ├── vendor/argon2/            # Vendored OpenPGP.js Argon2id WASM SIMD/non-SIMD engine
    │   ├── vendor/libsodium/         # Vendored libsodium (ChaCha20-Poly1305 AEAD) — documented exception (VENDORED.md)
│   └── specs/                    # Normative specs, project rules, outline.xml, detailed-outline/
├── test/                         # Node runner + browser suite (see §6)
└── src/specs/WIREFRAME.md        # This file
```

---

## 2. Layered Architecture (3-Layer Boundary)

Strict downward dependencies only — enforced by the `layer-boundary` lint
rule in `scripts/lint.mjs` (error severity): **Layer 3** (`app/` +
`scripts/cli.mjs`) imports only `src/workflow/`; **Layer 2** (`src/workflow/`)
imports only Layer 1; **Layer 1** never imports Layer 2 or Layer 3.

- **Layer 1 — Format Core** (Rust-port boundary, stateless): `src/algebraic/`,
  `src/automata/`, `src/codec/`, `src/information-theory/` (STC + AEGIS v5.0,
  crypto, ECC, secret-sharing), `src/structures/vault/` format, `src/utils/`.
  Pure bytes/pixels in → bytes + codec telemetry out.
- **Layer 2 — Headless Workflow + Hygiene**: `src/workflow/` (`workflow-api.js`,
  `transport/`, `vault-session.js`, `hygiene-store.js`, `atomic-writer.js`).
  Owns session state, format-pluggable export/import, verify/drill, and the
  factual, secret-free hygiene engine.
- **Layer 3 — Presentation Shell**: `app/` (vault-ui + components) and
  `scripts/cli.mjs`. Calls only Layer 2.

```mermaid
flowchart TB
    subgraph L3["Layer 3 — Presentation Shell"]
        VAULTPAGE["app/vault.html → components/vault/vault-ui.js"]
        CLI["scripts/cli.mjs<br/>headless save/load/verify/totp/import-csv"]
        COMPS["drop-zone · modal-manager · vault-view · vault-modals · qr-canvas"]
    end

    subgraph L2["Layer 2 — Headless Workflow + Hygiene (src/workflow/)"]
        WF["workflow-api<br/>exportVault · importVault · verifyBackup · runRecoveryDrill<br/>planCapacity · decryptEntry · generateTempTotp · wrappers"]
        VS["vault-session<br/>unlock/lock, hygiene clearing"]
        HS["hygiene-store<br/>in-memory facts + event log, secret-free"]
        AW["atomic-writer<br/>writeAllWithRollback"]
        STC_T["transport/stc-batch-transport<br/>BatchEmbedder/Extractor"]
        AEG_T["transport/aegis-transport<br/>Cauchy shares + 16-byte exportId prefix"]
    end

    subgraph L1["Layer 1 — Format Core (stateless)"]
        PV["structures/vault<br/>PasswordVault · SecureEntry · csv-import"]
        STEGO["steganography (STC)<br/>StegoEngine · OpaqueContainer · STCMatrix · JUniward · batch-*"]
        AEGIS["steganography (AEGIS v5.0)<br/>AegisEngine · Polar · Turbo · lattice · ensemble refiner · Stage 0-5"]
        CSS["secret-sharing<br/>gf-shamir · css-envelope · cauchy-ec"]
        CRYPTO["cryptography<br/>kdf-chain · aes-gcm · aegis-chacha · aegis-key-schedule · aegis-feistel · totp"]
        CODEC["codec<br/>JpegEncoder/Decoder · CapacityScanner · FileScanner · QR"]
        MATH["algebraic — DCT/IDCT · quantization · zigzag · colorspace"]
        AUTO["automata — bit-streams · huffman · parsers"]
        UTILS["utils<br/>logger · aegis-math · zeroize · concurrency (WorkerPool)"]
    end

    subgraph VENDOR["vendor"]
        ARGON2["argon2id WASM (documented exception)"]
        SODIUM["libsodium WASM (documented exception, VENDORED.md)"]
    end

    VAULTPAGE --> WF
    CLI --> WF
    COMPS --> WF
    WF --> VS
    WF --> HS
    WF --> STC_T
    WF --> AEG_T
    WF --> PV
    WF --> AW
    STC_T --> STEGO
    STC_T --> CSS
    STC_T --> CODEC
    AEG_T --> AEGIS
    AEG_T --> CSS
    AEG_T --> CODEC
    PV --> STEGO
    PV --> CRYPTO
    AEGIS --> CRYPTO
    AEGIS --> MATH
    AEGIS --> UTILS
    STEGO --> CRYPTO
    STEGO --> MATH
    CRYPTO --> VENDOR
    CODEC --> MATH
    CODEC --> AUTO
    CODEC --> UTILS
    ECC["error-correction<br/>rs-interleaver · reed-solomon-codec · galois-field"] --> UTILS
    MATH --> UTILS
    AUTO --> UTILS
```

---

## 3. Module Import Graph

```mermaid
flowchart LR
    subgraph UI_LAYER["app/"]
        vui["vault-ui.js"]
        dz["drop-zone.js"]
        mm["modal-manager.js"]
        vv["vault-view.js"]
    end

    subgraph STRUCT_LAYER["structures/"]
        pv["immutable-vault.js"]
        securerec["secure-record.js"]
        csvimp["csv-import.js"]
    end

    subgraph CODEC_LAYER["codec/"]
        enc["encoder.js"]
        dec["decoder.js"]
        trans["transcoder.js"]
        cap["capacity-scanner.js"]
        fsc["file-scanner.js"]
        qr["qr-encoder.js"]
        qrdec["qr-decoder.js"]
    end

    subgraph IT_LAYER["information-theory/"]
        stego["stego-engine.js"]
        csalt["carrier-salt.js"]
        spayload["stego-payload.js"]
        opaque["opaque-container.js"]
        stc["stc-matrix.js"]
        juniward["juniward.js"]
        bem["batch-embedder.js"]
        bex["batch-extractor.js"]
        cm["chunk-manager.js"]
        cman["carrier-manifest.js"]
        shamir["gf-shamir.js"]
        env["css-envelope.js"]
        cauchy["cauchy-ec.js"]
        kdf["kdf-chain.js"]
        aes["aes-gcm.js"]
        hmack["hmac.js"]
        totpmod["totp.js"]
        cprov["crypto-provider.js"]
    end

    subgraph VENDOR_LAYER["vendor/"]
        argon["argon2/index.js"]
    end

    subgraph UTILS_LAYER["utils/"]
        crc["crc32.js"]
        comp["compression.js"]
        encod["encoding.js"]
        b32["base32.js"]
        log["logger.js"]
        url["url-safety.js"]
        esc["escape-html.js"]
        aw["atomic-writer.js"]
        csv["csv.js"]
    end

    vui --> dz
    vui --> mm
    vui --> vv
    vui --> pv
    vui --> cap
    vui --> fsc
    vui --> csvimp
    vui --> totpmod
    vui --> qrdec
    vui --> aw

    mm --> esc
    mm --> qrdec
    mm --> qr
    vv --> esc
    vv --> url

    pv --> securerec
    pv --> bem
    pv --> bex
    pv --> aes
    pv --> totpmod
    pv --> b32
    pv --> cprov
    pv --> encod
    securerec --> aes
    securerec --> encod

    bem --> cm
    bem --> trans
    bem --> stego
    bem --> spayload
    bem --> cman
    bem --> cauchy
    bem --> env
    bex --> cm
    bex --> dec
    bex --> spayload
    bex --> cman
    bex --> env
    bex --> cauchy
    bex --> encod
    cman --> encod

    enc --> spayload
    dec --> spayload
    spayload --> cman

    stego --> csalt
    stego --> spayload
    stego --> opaque
    stego --> stc
    stego --> juniward
    stego --> kdf
    stego --> cprov

    opaque --> kdf
    opaque --> aes
    opaque --> crc
    opaque --> comp
    opaque --> cprov

    kdf --> argon
    kdf --> cprov

    cman --> hmack
    env --> shamir
    env --> aes
    shamir --> cauchy
```

---

## 4. Format v4.1 Steganographic Embed/Extract Pipeline

```mermaid
sequenceDiagram
    autonumber
    participant U as User / UI / CLI
    participant E as JpegEncoder / Transcoder
    participant SP as StegoPayload (Binary Framing)
    participant SE as StegoEngine.embed
    participant CS as CarrierSalt (DC Nonce)
    participant OC as OpaqueContainer.sealOpaque
    participant KDF as KDFChain (Argon2id + HKDF)
    participant JUNI as J-UNIWARD (Daubechies db8)
    participant STC as STCMatrix.stcEmbed (Viterbi Trellis)

    U->>E: encode(imageData, payload, password)
    E->>E: Flatten quantized DCT blocks (AC coefficients)
    E->>SP: serializePayloadV41(chunkData, metadata)
    SP-->>E: binarySliceFrame [41, checksum, metaLen, metaBytes, rawBytes]
    E->>SE: embed(blocks, framedPayload, password)
    
    SE->>CS: calculateCarrierSalt(blocks, qTables)
    CS-->>SE: carrierSalt (32-byte canonical DC nonce)
    SE->>KDF: deriveCarrierMasterKey(password, carrierSalt) [t=3, m=64MB, p=1]
    KDF-->>SE: { masterKey, stcSeed, costSeed }
    
    SE->>OC: sealOpaque(framedPayload, password, { bucketSize, masterKey })
    OC->>KDF: deriveEnvelopeKeysV41(masterKey, freshEnvelopeSalt: 16B)
    KDF-->>OC: { aesKey, aesIV, prkEnv }
    OC->>OC: packFramedPayload (Bit-31 Deflate bypass + CSPRNG noise padding)
    OC->>OC: AES-256-GCM encrypt under fresh (aesKey, aesIV)
    OC-->>SE: wireEnvelope = [EnvelopeSalt:16B] || [Ciphertext:B+16B]

    SE->>JUNI: calculateJUniwardCosts(blocks, qTable, { costSeed })
    Note over JUNI: 2D IDCT -> 3 directional wavelet subbands -> spatial sensitivity map -> rho AC costs (detailed balance)
    JUNI-->>SE: { rhoPlus, rhoMinus }

    SE->>STC: stcEmbed(coverAC, wireBits, rhoPlus, rhoMinus, { h:8, seed:stcSeed })
    Note over STC: Viterbi dynamic programming over H_hat parity trellis (w <= 4, algebraic predecessor recovery)
    STC-->>SE: stegoAC
    SE->>E: Write stego coefficients back to DCT blocks
    E-->>U: Stego JPEG carrier
```

---

## 5. Master Password & Salt Rotation Pipeline

```mermaid
sequenceDiagram
    autonumber
    participant UI as VaultUI / Modal
    participant V as PasswordVault (v_N)
    participant KDF as deriveVaultKek (Argon2id t=3, m=64MB, p=1)
    participant GCM as Encryption (AES-256-GCM + commitment)
    participant VN as PasswordVault (v_N+1)

    UI->>UI: ModalManager.showChangePasswordModal()
    UI->>V: changeMasterPassword(newPassword)
    V->>V: unwrap rawSessionKey under current password KEK
    V->>KDF: generate fresh CSPRNG salt
    V->>KDF: deriveVaultKek(newPassword, newSalt) [fixed Argon2id floors]
    V->>GCM: encrypt(rawSessionKey, newKek) + commitment tag
    Note over V: Construct updated metadata.kdf block<br/>(algo, passes, memorySize, parallelism, salt)<br/>Update lastRotated timestamp and revision counter
    V-->>VN: return [new PasswordVault, null]
    Note over VN: All entries remain untouched without expensive re-encryption
    VN-->>UI: Vault updated & unlocked under new credential
```

---

## 6. Multi-Methodology Test Spectrum (Rule 14)

```mermaid
flowchart TB
    RUNNER["test/runner.js (Node.js Entry / Parallel Orchestrator)<br/>app/test.html (Browser Harness)"]
    PARALLEL["test/runner-parallel.js<br/>Dynamic Work Queue & Priority Scheduling"]
    WORKER["test/utils/worker-test-executor.js<br/>Isolated V8 Worker Isolates (node:worker_threads)"]

    RUNNER --> PARALLEL
    PARALLEL --> WORKER

    subgraph SPECTRUM["Test Spectrum (166 Files, 1,177 Tests)"]
        subgraph UNIT["1. Unit Tests"]
            ALGT["algebraic/*"]
            AUTT["automata/*"]
            CODECT["codec/*"]
            ITT["information-theory/* (argon2id, kdf-chain, opaque-container, stc-matrix, juniward, stego-engine)"]
            STRUCTT["structures/vault/*"]
        end

        subgraph INTEG["2. Integration Tests"]
            ROUND["roundtrip · steganography-roundtrip · corpus-roundtrip (CC0 corpus)"]
            VE2E["vault-e2e · vault-e2e-crud · vault-e2e-carriers · vault-spread-save"]
            VUIFLOW["vault-ui-redesign · vault-ui-polish · vault-capacity-ui · vault-totp-display · vault-tierb-flow"]
        end

        subgraph E2E["3. End-to-End Tests"]
            FULLV["Full Carrier Steganography Embed/Extract Loop"]
            CLIE2E["CLI save/load/verify · --threshold"]
        end

        subgraph PBTW["4. Property-Based Tests (PBT)"]
            HARNESS["utils/pbt.js · Seeded PRNG + Shrinking"]
            ROTPBT["password-rotation.test.js (Decryption identity)"]
            WFPBT["conformance/wire-format.pbt.js (STC & Opaque Framing)"]
            SECPBT["secure-record.test.js (Plaintext absence)"]
        end

        subgraph MT["5. Metamorphic Tests (MT)"]
            MR1["MR1: Work factor monotonic duration"]
            MR2["MR2: Benchmark recommendation scaling"]
            MR3["MR3: Multistep rotation entry identity"]
        end

        subgraph FUZZ["6. Fuzz & Boundary Tests"]
            KDFFUZZ["kdf-fuzz.test.js (Unicode / surrogates / null-bytes)"]
            CRYPTOFUZZ["crypto-fuzz.mjs"]
            PARSERFUZZ["parser-fuzz.mjs"]
        end
    end

    WORKER --> UNIT
    WORKER --> INTEG
    WORKER --> E2E
    WORKER --> PBTW
    WORKER --> MT
    WORKER --> FUZZ
```

---

## 7. AEGIS v5.0 (Format Core) + Layer 2 Transport

AEGIS-DCT Format v5.0 lives entirely in Layer 1 (`AegisEngine` + Stage 0–5,
Polar bootstrap, Turbo payload, ensemble refiner, rail-aware Stage 2) and is
reached from Layer 3 only through `src/workflow/` transports. Normative
spec: `src/specs/AEGIS_DCT_SPEC.md`; golden vectors v3 +
per-stage checkpoint trace: `test/fixtures/aegis-golden-vectors.json`.

```mermaid
flowchart LR
    subgraph L3["Layer 3"]
        UI["vault-ui.js"]
    end
    subgraph L2["Layer 2 — src/workflow"]
        WF["workflow-api.exportVault / importVault"]
        AT["aegis-transport<br/>encodeErasure → one share per carrier"]
        ST["stc-batch-transport<br/>BatchEmbedder/Extractor"]
    end
    subgraph L1["Layer 1 — AEGIS v5.0"]
        AE["AegisEngine.encode/decode"]
        S0["Stage 0: geometry · 4:2:0 · Q_OUT_92 emit"]
        S2["Stage 2: db8 J-UNIWARD, rail-aware"]
        S4["Pass A: Polar (512,168) CA-SCL8, 16 slots"]
        S5["Pass B: Turbo Log-MAP + ensemble refiner + Stage 5 polish"]
    end
    UI --> WF
    WF --> AT
    WF --> ST
    AT -->|share payload: 16-byte prefix [exportId|size|k|index]| AE
    AE --> S0 --> S2 --> S4 --> S5
```

Share prefix (16 bytes, inside the AEAD-protected shard payload):
`[exportId: 8 bytes CSPRNG ‖ size: u32 LE ‖ k: u16 LE ‖ index: u16 LE]`.
Extraction validates bounds fail-closed, rejects mixed exportIds and
duplicate indices, and reconstructs with the explicit `k` from the prefix.

Test spectrum additions: `test/pbt/aegis.pbt.js`, `test/pbt/workflow.pbt.js`
(Cauchy subset-recovery MR), `test/fuzz/aegis-fuzz.test.js`,
`test/fuzz/workflow-fuzz.test.js`, `test/workflow/*`, cross-encoder
(Pillow libjpeg) and 20-seed stress suites in `test/information-theory/steganography/`.
