import { describe, it, expect } from '../utils/test-runner.js';
import { generateMutants, applyMutant } from '../../scripts/mutation.mjs';

const byRule = (src, rule) => generateMutants(src).filter(m => m.rule === rule);

describe('Mutation mutator', () => {
    it('swaps arithmetic operators + <-> - and * <-> /', () => {
        const src = 'const a = x + y;\nconst b = p - q;\nconst c = m * n;\nconst d = u / v;';
        expect(byRule(src, 'arithmetic').map(m => m.replacement)).toEqual(['-', '+', '/', '*']);
    });

    it('swaps relational operators and logical operators', () => {
        const src = 'if (a < b && c >= d || e === f) {}';
        const rel = byRule(src, 'relational').map(m => m.replacement);
        expect(rel).toEqual(['>', '<=', '!==']);
        expect(byRule(src, 'logical').map(m => m.replacement)).toEqual(['||', '&&']);
    });

    it('removes unary negation', () => {
        expect(byRule('if (!ready) {}', 'negation').map(m => m.replacement)).toEqual(['']);
    });

    it('nudges integer literals by +/- 1', () => {
        const src = 'const a = 16;\nconst b = 600000;';
        expect(byRule(src, 'literal').map(m => m.replacement)).toEqual(['17', '15', '600001', '599999']);
    });

    it('never mutates inside strings, comments, or regexes', () => {
        const src = "const s = 'a + b'; // x - y\n/* p * q */ const r = /a+b/;";
        expect(generateMutants(src)).toEqual([]);
    });

    it('applyMutant replaces exactly the mutated span', () => {
        const src = 'const a = x + y;';
        const [mutant] = byRule(src, 'arithmetic');
        expect(applyMutant(src, mutant)).toBe('const a = x - y;');
        expect(applyMutant(src, mutant)).not.toBe(src);
    });

    it('reports 1-based line numbers', () => {
        const src = 'const a = 1;\nconst b = 2;\nif (a < b) {}';
        expect(byRule(src, 'relational')[0].line).toBe(3);
    });
});
