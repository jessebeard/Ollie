import { describe, it, expect } from '../utils/test-runner.js';
import fs from 'fs';
import path from 'path';

describe('dev-server containment (F-16)', () => {
    const src = fs.readFileSync(path.resolve('scripts/dev-server.js'), 'utf8');

    it('asserts resolved paths stay inside ROOT before reading', () => {
        expect(src.includes("startsWith(ROOT + path.sep)")).toBe(true);
    });

    it('binds to loopback only', () => {
        expect(src.includes("server.listen(PORT, '127.0.0.1',")).toBe(true);
    });
});
