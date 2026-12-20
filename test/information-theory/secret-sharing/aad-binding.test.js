import { describe, it, expect } from '../../../test/utils/test-runner.js';
import { sealPayload, openEnvelope } from '../../../src/information-theory/secret-sharing/css-envelope.js';

describe('F-23: CSS envelope AAD binds k and n', () => {
    it('roundtrips when opened with the same threshold and total', async () => {
        const payload = new TextEncoder().encode('aad binding payload');
        const [sealed] = await sealPayload(payload, { threshold: 2, total: 3 });
        const [recovered, err] = await openEnvelope(sealed.envelope, sealed.shares.slice(0, 2), { threshold: 2, total: 3 });
        expect(err).toBe(null);
        expect(Array.from(recovered)).toEqual(Array.from(payload));
    });

    it('rejects opening with different k/n even when enough shares are present', async () => {
        const payload = new TextEncoder().encode('aad binding payload');
        const [sealed] = await sealPayload(payload, { threshold: 2, total: 3 });
        // 3 shares reconstruct the same polynomial, but the AAD (3, 3) != (2, 3)
        const [recovered, err] = await openEnvelope(sealed.envelope, sealed.shares, { threshold: 3, total: 3 });
        expect(recovered).toBe(null);
        expect(err instanceof Error).toBe(true);
    });
});
