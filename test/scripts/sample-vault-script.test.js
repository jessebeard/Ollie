import { describe, it, expect } from '../utils/test-runner.js';
import fs from 'fs';
import path from 'path';

describe('create-sample-vault script lifecycle', () => {
    const src = fs.readFileSync(path.resolve('scripts/create-sample-vault.mjs'), 'utf8');

    it('terminates the shared worker pools before exiting (no hang)', () => {
        expect(src.includes('getCarrierPool().terminate()')).toBe(true);
        expect(src.includes('getKdfPool().terminate()')).toBe(true);
    });
});
