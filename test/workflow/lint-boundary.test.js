import { describe, it, expect } from '../utils/test-runner.js';
import { lintSource } from '../../scripts/lint.mjs';

describe('lint import-direction boundary rules (Phase 1: warnings)', () => {
    it('flags app/ importing a Layer 1 codec directly', () => {
        const src = "import { StegoEngine } from '../../../src/information-theory/steganography/stego-engine.js';";
        const diags = lintSource(src, 'app/components/vault/vault-ui.js');
        const boundary = diags.filter((d) => d.rule === 'layer-boundary');
        expect(boundary.length).toBe(1);
        expect(boundary[0].severity).toBe('warning');
    });

    it('allows app/ importing src/workflow/', () => {
        const src = "import { Workflow } from '../../../src/workflow/workflow-api.js';";
        const diags = lintSource(src, 'app/components/vault/vault-ui.js');
        expect(diags.filter((d) => d.rule === 'layer-boundary').length).toBe(0);
    });

    it('flags core importing src/workflow/', () => {
        const src = "import { Workflow } from '../../workflow/workflow-api.js';";
        const diags = lintSource(src, 'src/information-theory/steganography/stego-engine.js');
        expect(diags.filter((d) => d.rule === 'layer-boundary').length).toBe(1);
    });

    it('allows workflow importing core layers', () => {
        const src = "import { AegisEngine } from '../information-theory/steganography/aegis-engine.js';";
        const diags = lintSource(src, 'src/workflow/transport/aegis-transport.js');
        expect(diags.filter((d) => d.rule === 'layer-boundary').length).toBe(0);
    });

    it('flags scripts/cli.mjs importing a Layer 1 module directly', () => {
        const src = "import { PasswordVault } from '../src/structures/vault/immutable-vault.js';";
        const diags = lintSource(src, 'scripts/cli.mjs');
        expect(diags.filter((d) => d.rule === 'layer-boundary').length).toBe(1);
    });
});
