import { describe, it, expect } from '../utils/test-runner.js';
import { Workflow } from '../../src/workflow/workflow-api.js';
import { AegisTransport } from '../../src/workflow/transport/aegis-transport.js';
import { StcBatchTransport } from '../../src/workflow/transport/stc-batch-transport.js';

describe('Workflow fuzz — hostile arguments fail closed, never throw', () => {
    it('Workflow methods reject hostile request shapes with tuples', async () => {
        const wf = new Workflow();
        const cases = [
            wf.exportVault(null),
            wf.exportVault({ mode: 'zip', carriers: [], password: 'pw', vaultBytes: new Uint8Array(1) }),
            wf.exportVault({ mode: 'aegis', profile: 'mystery', carriers: [], password: 'pw', vaultBytes: new Uint8Array(1) }),
            wf.importVault(null),
            wf.importVault({ mode: 'zip', carriers: [], password: 'pw' }),
            wf.verifyBackup({ carriers: [], password: 'pw' }),
            wf.runRecoveryDrill({ carriers: [], password: 'pw', expectedVaultBytes: 'not-bytes' }),
            wf.planCapacity(null),
            wf.planCapacity({ mode: 'zip', carriers: [] })
        ];
        for (const promise of cases) {
            const [value, err] = await promise;
            expect(value).toBe(null);
            expect(err).toBeInstanceOf(Error);
        }
    });

    it('transports reject garbage JPEG carriers with tuples', async () => {
        const aegis = new AegisTransport();
        const [out, err] = await aegis.extract({ carriers: [{ name: 'bad.jpg', data: new Uint8Array([1, 2, 3]) }], password: 'pw' });
        expect(out).toBe(null);
        expect(err).toBeInstanceOf(Error);
        const [plan, planErr] = await aegis.planCapacity({ carriers: [{ name: 'bad.jpg', data: new Uint8Array([1, 2, 3]) }] });
        expect(plan).toBe(null);
        expect(planErr).toBeInstanceOf(Error);
        const stc = new StcBatchTransport();
        const [out2, err2] = await stc.extract({ carriers: [{ name: 'bad.jpg', data: 'nope' }], password: 'pw' });
        expect(out2).toBe(null);
        expect(err2).toBeInstanceOf(Error);
    });

    it('importCsv rejects hostile inputs with tuples', async () => {
        const wf = new Workflow();
        const [vault, err] = await wf.importCsv('not,a,csv\n', 'pw');
        expect(vault).toBe(null);
        expect(err).toBeInstanceOf(Error);
        const [vault2, err2] = await wf.importCsv('', 'pw');
        expect(vault2).toBe(null);
        expect(err2).toBeInstanceOf(Error);
    });
});
