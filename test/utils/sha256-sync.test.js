import { describe, it, expect } from './test-runner.js';
import { sha256Sync } from '../../src/utils/sha256-sync.js';

const hex = (bytes) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');

describe('sha256Sync (FIPS 180-4 vectors)', () => {
    it('matches the empty-string vector', () => {
        expect(hex(sha256Sync(new Uint8Array(0)))).toBe(
            'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    });
    it('matches the "abc" vector', () => {
        expect(hex(sha256Sync(new TextEncoder().encode('abc')))).toBe(
            'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    });
    it('matches the 56-byte two-block vector', () => {
        expect(hex(sha256Sync(new TextEncoder().encode('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')))).toBe(
            '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1');
    });
    it('matches the million-"a" vector', () => {
        expect(hex(sha256Sync(new Uint8Array(1000000).fill(0x61)))).toBe(
            'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0');
    });
});
