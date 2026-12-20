import { loadRegression } from './regression-source.js';
import { runPrivatePromptfoo } from './private-engine.js';

process.once('message', async ({ root, version }: { root: string; version: string }) => {
  let stage = 'registration';
  try {
    const source = loadRegression(root, version);
    if (!source.success) {
      process.send?.({ error: 'dataset', issues: source.issues });
      return;
    }
    stage = 'execution';
    process.send?.({ planned: source.plan.rows.length });
    const { executePolicyRegressionCase } = await import('./policy-regression.js');
    const { FAQ_CORPUS } = await import('../../../src/server/faq/corpus.js');
    const { createHash } = await import('node:crypto');
    const currentCorpus = createHash('sha256').update(JSON.stringify(FAQ_CORPUS)).digest('hex');
    const report = await runPrivatePromptfoo(source.plan, (row) => executePolicyRegressionCase(row));
    process.send?.({ provenance: { ...source.provenance, currentCorpus }, report });
  } catch {
    process.send?.({ error: stage });
  }
});
