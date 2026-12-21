import { describe, it, expect } from '../utils/test-runner.js';
import { lintSource } from '../../scripts/lint.mjs';

const rules = (src, rel = 'src/example.js') =>
    lintSource(src, rel).map(d => `${d.severity}:${d.rule}`);

describe('Bespoke linter', () => {
    it('flags == and != as eqeqeq errors, allows === and !==', () => {
        expect(rules('if (a == b) {}')).toContain('error:eqeqeq');
        expect(rules('if (a != b) {}')).toContain('error:eqeqeq');
        expect(rules('if (a === b) {}')).not.toContain('error:eqeqeq');
        expect(rules('if (a !== b) {}')).not.toContain('error:eqeqeq');
    });

    it('allows == null and != null (ESLint smart eqeqeq parity)', () => {
        expect(rules('if (value == null) {}')).not.toContain('error:eqeqeq');
        expect(rules('if (value != null) {}')).not.toContain('error:eqeqeq');
    });

    it('ignores ==, != and var inside strings, comments, and regexes', () => {
        expect(rules("const s = 'a == b'; // x != y\n/* var z */ const r = /a==b/;")).not.toContain('error:eqeqeq');
        expect(rules("const s = 'a == b';")).not.toContain('error:no-var');
    });

    it('flags var and allows const/let', () => {
        expect(rules('var x = 1;')).toContain('error:no-var');
        expect(rules('const x = 1;')).not.toContain('error:no-var');
    });

    it('flags console.* in src/ but not in test/ or the logger', () => {
        expect(rules('console.log(1);', 'src/x.js')).toContain('error:no-console');
        expect(rules('console.log(1);', 'test/x.test.js')).not.toContain('error:no-console');
        expect(rules('console.log(1);', 'src/utils/logger.js')).not.toContain('error:no-console');
    });

    it('flags eval, new Function, and Math.random in src/ + app/', () => {
        expect(rules('eval(code);', 'src/x.js')).toContain('error:no-eval');
        expect(rules('eval(code);', 'scripts/x.mjs')).not.toContain('error:no-eval');
        expect(rules('const f = new Function("x");', 'app/x.js')).toContain('error:no-new-function');
        expect(rules('const r = Math.random();', 'src/x.js')).toContain('error:no-math-random');
        expect(rules('const r = Math.random();', 'test/x.test.js')).not.toContain('error:no-math-random');
    });

    it('accepts a clean module with no diagnostics', () => {
        const src = 'export function add(a, b) { const total = a + b; return total; }';
        expect(lintSource(src, 'src/math.js')).toEqual([]);
    });
});
