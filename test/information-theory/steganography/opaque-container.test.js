import { describe, it, expect } from '../../utils/test-runner.js';
import { deriveEnvelopeKeysV41 } from '../../../src/information-theory/cryptography/kdf-chain.js';
import { deriveCommitmentTag } from '../../../src/information-theory/cryptography/aes-gcm.js';
import {
    selectBucketSize,
    packFramedPayload,
    unpackFramedPayload,
    sealOpaque,
    unsealOpaque,
    unsealWithKeys,
    COMMITMENT_TAG_BYTES,
    SALT_BYTES,
    TAG_BYTES
} from '../../../src/information-theory/steganography/opaque-container.js';

describe('Format v4 Zero-Length Opaque Container', () => {
    const TEST_PASSWORD = 'strong-format-v4-password';
    const CARRIER_SALT = new Uint8Array(32).fill(0x5A);
const TEST_PAYLOAD = new TextEncoder().encode('Confidential Vault Information 12345!@#$%');

    it('selectBucketSize returns appropriate quantized bucket boundary', () => {
        expect(selectBucketSize(10)).toBe(256);
        expect(selectBucketSize(250)).toBe(256);
        expect(selectBucketSize(260)).toBe(512);
        expect(selectBucketSize(1000)).toBe(1024);
        expect(selectBucketSize(5000)).toBe(8192);
    });

    it('packFramedPayload and unpackFramedPayload roundtrip accurately', async () => {
        const bucketSize = 512;
        const [framed, packErr] = await packFramedPayload(TEST_PAYLOAD, bucketSize);
        expect(packErr).toBe(null);
        expect(framed.length).toBe(bucketSize);

        const [recovered, unpackErr] = await unpackFramedPayload(framed);
        expect(unpackErr).toBe(null);
        expect(Array.from(recovered)).toEqual(Array.from(TEST_PAYLOAD));
    });

    it('sealOpaque and unsealOpaque roundtrip payload with exact byte recovery', async () => {
        const [wire, sealErr] = await sealOpaque(TEST_PAYLOAD, TEST_PASSWORD, { bucketSize: 512, carrierSalt: CARRIER_SALT });
        expect(sealErr).toBe(null);
        expect(wire.length).toBe(SALT_BYTES + 512 + TAG_BYTES + 32 /* commitment */);

        const [unsealed, unsealErr] = await unsealOpaque(wire, TEST_PASSWORD, { carrierSalt: CARRIER_SALT });
        expect(unsealErr).toBe(null);
        expect(Array.from(unsealed)).toEqual(Array.from(TEST_PAYLOAD));
    });

    it('unsealOpaque fails cleanly on wrong password or corrupted ciphertext', async () => {
        const [wire] = await sealOpaque(TEST_PAYLOAD, TEST_PASSWORD, { bucketSize: 256, carrierSalt: CARRIER_SALT });

        // Wrong password
        const [res1, err1] = await unsealOpaque(wire, 'wrong-password', { carrierSalt: CARRIER_SALT });
        expect(res1).toBe(null);
        expect(err1 instanceof Error).toBe(true);

        // Tampered ciphertext
        const corrupted = new Uint8Array(wire);
        corrupted[corrupted.length - 1] ^= 0xFF;
        const [res2, err2] = await unsealOpaque(corrupted, TEST_PASSWORD, { carrierSalt: CARRIER_SALT });
        expect(res2).toBe(null);
        expect(err2 instanceof Error).toBe(true);
    });

    it('output wire contains zero length indicators in the clear', async () => {
        const p1 = new TextEncoder().encode('Short');
        const p2 = new TextEncoder().encode('A much longer payload that still fits into the same standard 512-byte bucket');

        const [w1] = await sealOpaque(p1, TEST_PASSWORD, { bucketSize: 512, carrierSalt: CARRIER_SALT });
        const [w2] = await sealOpaque(p2, TEST_PASSWORD, { bucketSize: 512, carrierSalt: CARRIER_SALT });

        // Wire sizes are identical regardless of content length!
        expect(w1.length).toBe(w2.length);
        expect(w1.length).toBe(SALT_BYTES + 512 + TAG_BYTES + 32 /* commitment */);
    });

    it('handles large bucket padding (> 64KB) without QuotaExceededError', async () => {
        const largeBucket = 131072; // 128 KB
        const smallPayload = new Uint8Array([1, 2, 3, 4, 5]);
        const [framed, packErr] = await packFramedPayload(smallPayload, largeBucket);
        expect(packErr).toBe(null);
        expect(framed.length).toBe(largeBucket);

        const [recovered, unpackErr] = await unpackFramedPayload(framed);
        expect(unpackErr).toBe(null);
        expect(Array.from(recovered)).toEqual(Array.from(smallPayload));
    });

    it('F-23: rejects a wire whose ciphertext length implies a different bucket (AAD binding)', async () => {
        const [wire] = await sealOpaque(TEST_PAYLOAD, TEST_PASSWORD, { bucketSize: 256, carrierSalt: CARRIER_SALT });
        // Pad the ciphertext by one bucket step: implied bucketSize changes,
        // so the AAD no longer matches and decryption must fail closed.
        const padded = new Uint8Array(wire.length + 256);
        padded.set(wire.subarray(0, SALT_BYTES + 256 + TAG_BYTES), 0);
        padded.set(wire.subarray(wire.length - 32), padded.length - 32);
        const [res, err] = await unsealOpaque(padded, TEST_PASSWORD, { carrierSalt: CARRIER_SALT });
        expect(res).toBe(null);
        expect(err instanceof Error).toBe(true);
    });

    it('F-23: unsealWithKeys binds the implied bucketSize into AAD', async () => {
        const masterKey = new Uint8Array(32).fill(0x33);
        const salt = new Uint8Array(16).fill(0x44);
        const [keys] = await deriveEnvelopeKeysV41(masterKey, salt);
        const [framed] = await packFramedPayload(TEST_PAYLOAD, 256);
        const keyObj = await crypto.subtle.importKey('raw', keys.aesKey, { name: 'AES-GCM' }, false, ['encrypt']);
        const aadFor = (bucket) => {
            const aad = new Uint8Array(5);
            aad[0] = 4;
            new DataView(aad.buffer).setUint32(1, bucket, false);
            return aad;
        };
        const [commitment] = await deriveCommitmentTag(keys.aesKey);

        const good = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: keys.aesIV, additionalData: aadFor(256) }, keyObj, framed);
        const [recovered, goodErr] = await unsealWithKeys(new Uint8Array(good), keys, commitment);
        expect(goodErr).toBe(null);
        expect(Array.from(recovered)).toEqual(Array.from(TEST_PAYLOAD));

        const bad = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: keys.aesIV, additionalData: aadFor(512) }, keyObj, framed);
        const [recoveredBad, badErr] = await unsealWithKeys(new Uint8Array(bad), keys, commitment);
        expect(recoveredBad).toBe(null);
        expect(badErr instanceof Error).toBe(true);
    });

    it('F-05: sealOpaque returns tuples (never throws) for malformed payloads and bucket sizes', async () => {
        const [resNull, errNull] = await sealOpaque(null, TEST_PASSWORD, { carrierSalt: CARRIER_SALT });
        expect(resNull).toBe(null);
        expect(errNull instanceof Error).toBe(true);
        const [resStr, errStr] = await sealOpaque('not bytes', TEST_PASSWORD, { carrierSalt: CARRIER_SALT });
        expect(resStr).toBe(null);
        expect(errStr instanceof Error).toBe(true);
        const [resFrac, errFrac] = await sealOpaque(TEST_PAYLOAD, TEST_PASSWORD, { bucketSize: 256.5, carrierSalt: CARRIER_SALT });
        expect(resFrac).toBe(null);
        expect(errFrac instanceof Error).toBe(true);
    });
});
