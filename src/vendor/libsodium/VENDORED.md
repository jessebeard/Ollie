# Vendored: libsodium.js

- `libsodium-wrappers.mjs` + `libsodium.mjs` — libsodium.js (WASM build),
  upstream: https://github.com/jedisct88/libsodium.js (ISC license).
- Vendored 2026-12-22 for the AEGIS-DCT ChaCha20-Poly1305 AEAD only
  (`src/information-theory/cryptography/aegis-chacha.js`). The DRBG
  keystream is pure-JS RFC 8439 (the vendored build exports no raw
  `crypto_stream_chacha20_ietf_*`). Only the AEAD API surface is used.
- `libsodium-wrappers.d.mts` is a type stub so `checkJs` does not
  type-check the minified vendored implementation; the adapter validates
  every input/output at runtime instead. Do not delete it.

## Browser-native patch (1 line)

Ollie ships raw browser ES modules with no bundler, so the upstream bare
specifier cannot resolve (import maps do not apply inside module Web
Workers either). The wrappers' first line was patched:

```diff
-import e from"libsodium";
+import e from"./libsodium.mjs";
```

No other changes were made to either vendored file.

## SHA-256 hashes

| File | Upstream (as vendored) | Patched |
|---|---|---|
| `libsodium-wrappers.mjs` | `20ee63d0983c7428d8ce4fa82707aed0a07f7ce6dba1bcbb5e88b890f32ebbc6` | `bee2ca1f94ed0faa5ee23dbb7671704162ae67628329c03c2b19b12c95eb73e2` |
| `libsodium.mjs` | `a1a14dbec7859ddd1c8ed7749143653f06155d82e038e5106fbf2c2ea6942a6f` | (unchanged) |
