import { describe, it, expect } from '../utils/test-runner.js';
import { lintSource } from '../../scripts/lint.mjs';

const rules = (src, rel = 'src/example.js') =>
    lintSource(src, rel).map(d => `${d.severity}:${d.rule}`);

describe('Bespoke linter — unused bindings', () => {
    it('flags an unused named import', () => {
        const src = "import { used, unused } from './mod.js';\nconsole.log(used);";
        expect(rules(src, 'src/x.js')).toContain('error:unused-import');
    });

    it('flags unused default and namespace imports', () => {
        expect(rules("import def from './mod.js';", 'src/x.js')).toContain('error:unused-import');
        expect(rules("import * as ns from './mod.js';", 'src/x.js')).toContain('error:unused-import');
    });

    it('does not flag aliased, property-free, or template-interpolated uses', () => {
        expect(rules("import { a as b } from './mod.js';\nconsole.log(b);", 'src/x.js')).not.toContain('error:unused-import');
        expect(rules("import { a } from './mod.js';\nconsole.log(`value: ${a}`);", 'src/x.js')).not.toContain('error:unused-import');
    });

    it('does not count property access as a use', () => {
        expect(rules("import { a } from './mod.js';\nconsole.log(obj.a);", 'src/x.js')).toContain('error:unused-import');
    });

    it('ignores side-effect imports', () => {
        expect(rules("import './polyfill.js';", 'src/x.js')).not.toContain('error:unused-import');
    });

    it('flags a dead top-level internal function, not exported or recursive ones', () => {
        expect(rules('function dead() { return 1; }', 'src/x.js')).toContain('error:unused-function');
        expect(rules('export function live() { return 1; }', 'src/x.js')).not.toContain('error:unused-function');
        expect(rules('function fact(n) { return n <= 1 ? 1 : n * fact(n - 1); }', 'src/x.js')).not.toContain('error:unused-function');
    });
});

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
