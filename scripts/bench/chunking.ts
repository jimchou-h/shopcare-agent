import { parseArgs } from 'node:util';
import { defaultSnapshotDigest, loadExperiment } from './chunking/plan.js';
import { inspectRun, recomputeReport, runExperiment } from './chunking/run.js';

function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      'snapshot-root': { type: 'string', default: 'reports/knowledge' },
      'snapshot-digest': { type: 'string' },
      vectors: { type: 'string' },
      out: { type: 'string' },
      run: { type: 'string' },
      strategy: { type: 'string' },
      doc: { type: 'string' },
      query: { type: 'string' }
    }
  });
  const [command] = positionals;
  if (positionals.length !== 1) throw new Error('expected plan, run, inspect or report');
  if (command === 'plan' || command === 'run') {
    if (values.run || values.strategy || values.doc || values.query || (command === 'plan' && values.out)) {
      throw new Error('unexpected_option');
    }
    if (command === 'run' && !values.out) throw new Error('run_requires_out');
    const experiment = loadExperiment(values['snapshot-root'], values['snapshot-digest'] ?? defaultSnapshotDigest, values.vectors);
    return values.out ? runExperiment(experiment, values.out) : experiment.plan;
  }
  if (!values.run || values.out || values.vectors || values['snapshot-digest']) throw new Error('expected_run_directory');
  if (command === 'report') {
    if (values.strategy || values.doc || values.query) throw new Error('unexpected_option');
    return recomputeReport(values.run, values['snapshot-root']);
  }
  if (command === 'inspect') {
    if (!values.strategy || Boolean(values.doc) === Boolean(values.query)) {
      throw new Error('inspect_requires_strategy_and_one_of_doc_or_query');
    }
    return inspectRun(values.run, values.strategy, { docId: values.doc, queryId: values.query }, values['snapshot-root']);
  }
  throw new Error('expected plan, run, inspect or report');
}

try {
  process.stdout.write(`${JSON.stringify(main(), null, 2)}\n`);
} catch (error) {
  console.error(error instanceof Error ? error.message : 'chunking_failed');
  process.exitCode = 1;
}
