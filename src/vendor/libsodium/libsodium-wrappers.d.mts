// Type stub for the vendored libsodium.js wrappers (minified WASM build).
// Prevents tsc (checkJs) from type-checking the vendored implementation;
// the AEGIS adapter validates every input/output at runtime instead.
declare const sodium: any;
export default sodium;
