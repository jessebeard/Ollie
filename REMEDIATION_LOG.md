
- F-05 sealOpaque tuple validation - `opaque-container.js` (payload type + bucketSize
  checks before `payload.length`).
- F-06 inflate decompression cap - `src/utils/compression.js` (streaming reader,
  `MAX_INFLATE_BYTES` = 16 MiB, aborts over cap).
- F-07 - already fixed by F-22 validation; no change needed.
- F-14 constant-time TOTP compare - `totp.js` (`constantTimeStringEqual`).
- F-15 password generation - `src/utils/password-strength.js` (CSPRNG-only,
  rejection sampling; no Math.random fallback).
- F-16 dev-server containment + loopback bind - `scripts/dev-server.js`.
- F-17 decodeErasure exact stripe length - `cauchy-ec.js` (`<` to `!==`).
- F-18 manifest ec validation - `carrier-manifest.js` (`validateManifestStructure`
  checks ec.{k,n,size}); canonicalization now converges via unpackManifest.
- F-20 CSS DEK zeroize on split-error - `css-envelope.js`.
- Zeroization residue: Shamir polynomial coefficients - `gf-shamir.js`
  (`try/finally` `coefficients.fill(0)`).

## Batch: F-08 (2026-12-20)

- F-08 constant-time MAC verification - `constantTimeEqual` moved to
  `crypto-provider.js`; `verifyBytes` (hmac.js) now compares its computed
  expected MAC fixed-time and no longer calls `subtle.verify` (the only
  remaining platform-dependent comparison). aes-gcm / opaque-container /
  css-envelope import the shared helper.

## Batch: F-24 (2026-12-20)

- F-24 WASM Argon2id zeroization - verified `allocatedMemory.fill(0)` in
  `argon2id.js` (WASM heap wipe present); `getH0` now hashes field-by-field
  (no password concat buffer; `concatArrays` removed); `index.js` zeroes
  locally-created string buffers in `finally` (caller Uint8Array buffers
  untouched); WASM provenance/flag limitation documented in `index.js`.

## Batch: F-25 (2026-12-20)

- F-25 PBKDF2 removed entirely. Vault session-key wrap and export envelopes
  now use Argon2id (t=3, m=64 MiB, p=1) via `deriveVaultKek`; KDF blocks use
  the manifest's shape `{algo, passes, memorySize, parallelism, salt, ...}`
  (export tuple length 7). `generateSalt` moved to `crypto-provider.js`.
  `src/information-theory/cryptography/pbkdf2.js` deleted (plus its 3 test
  suites); onboarding/change-password iteration pickers + benchmark flows
  removed from the UI.
