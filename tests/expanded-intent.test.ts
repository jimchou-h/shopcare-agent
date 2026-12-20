import { mkdtempSync, readFileSync, writeFileSync, rmSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installOfflineFetchGuard } from '../scripts/eval/promptfoo/offline-guard.js';
import {
  INTENT_LABELS,
  intentDatasetSchema,
  toIntentModelInput
} from '../scripts/eval/promptfoo/contracts.js';
import { expandedFingerprint, loadExpandedIntent } from '../scripts/eval/promptfoo/expanded-data.js';
import { buildIntentTestSuite } from '../scripts/eval/promptfoo/intent-suite.js';

process.env.PROMPTFOO_DISABLE_TELEMETRY = '1';
process.env.PROMPTFOO_DISABLE_UPDATE = '1';
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function directory() {
  const root = mkdtempSync(join(tmpdir(), 'expanded-intent-'));
  roots.push(root);
  for (const file of ['intent.json', 'intent-responses.json'])
    copyFileSync(join('scripts/eval/promptfoo/dataset/expanded-v1', file), join(root, file));
  return { root, url: pathToFileURL(root + sep) };
}
function freeze(root: string, url: URL) {
  writeFileSync(
    join(root, 'manifest.json'),
    JSON.stringify({
      profile: 'expanded-v1',
      intent: expandedFingerprint('intent', url),
      policy: '0'.repeat(64)
    })
  );
}
function mutate(root: string, file: string, change: (value: any) => void) {
  const path = join(root, file);
  const value = JSON.parse(readFileSync(path, 'utf8'));
  change(value);
  writeFileSync(path, JSON.stringify(value));
}

describe('expanded intent dataset', () => {
  it('preserves quotas, fixture matching and request whitelist including context', () => {
    const { root, url } = directory();
    freeze(root, url);
    const { samples, fixtures } = loadExpandedIntent(url);
    expect(samples).toHaveLength(100);
    expect(new Set(samples.map((s) => s.id)).size).toBe(100);
    for (const group of ['core', 'near_neighbor'])
      expect(samples.filter((s) => s.group === group)).toHaveLength(50);
    for (const label of INTENT_LABELS)
      expect(samples.filter((s) => s.expectation.label === label).length).toBeGreaterThanOrEqual(10);
    expect(fixtures.responses).toHaveLength(100);
    for (const sample of samples) {
      const input = toIntentModelInput(sample);
      expect(Object.keys(input).sort()).toEqual(
        ['flowState', 'hasSession', 'question', ...(sample.contextHint ? ['contextHint'] : [])].sort()
      );
      expect(
        fixtures.responses.filter((r) => JSON.stringify(r.match) === JSON.stringify(input))
      ).toHaveLength(1);
    }
    expect(
      samples.some(
        (s) =>
          s.contextHint &&
          fixtures.responses.some((r) => JSON.stringify(r.match) === JSON.stringify(toIntentModelInput(s)))
      )
    ).toBe(true);
    for (const state of ['exchange', 'address', 'return_request'])
      expect(samples.filter((s) => s.flowState === state).length).toBeGreaterThanOrEqual(2);
    expect(new Set(samples.map((s) => s.hasSession)).size).toBe(2);
  });
  it('rejects missing groups, unmatched responses and lost context against frozen data', () => {
    for (const kind of ['group', 'response', 'context']) {
      const { root, url } = directory();
      freeze(root, url);
      if (kind === 'group')
        mutate(root, 'intent.json', (v) => {
          v.samples[0].group = 'near_neighbor';
        });
      if (kind === 'response')
        mutate(root, 'intent-responses.json', (v) => {
          v.responses[0].sampleId = 'intent-missing';
        });
      if (kind === 'context')
        mutate(root, 'intent.json', (v) => {
          delete v.samples.find((s: any) => s.contextHint).contextHint;
        });
      expect(() => loadExpandedIntent(url)).toThrow();
    }
  });
  it('native equals fails a deliberately wrong fixture while retaining the sample', async () => {
    const { root, url } = directory();
    freeze(root, url);
    const { samples, fixtures } = loadExpandedIntent(url);
    const sample = samples.find((s) => s.id === 'intent-expanded-052')!;
    const changed = structuredClone(fixtures);
    const fixture = changed.responses.find(
      (r) => JSON.stringify(r.match) === JSON.stringify(toIntentModelInput(sample))
    )!;
    fixture.completion.intent = sample.expectation.label === 'policy' ? 'handoff' : 'policy';
    const dataset = intentDatasetSchema.parse({
      version: 'intent-dev-v1',
      description: '反证',
      samples: [sample]
    });
    const { testSuite, provider } = buildIntentTestSuite(dataset, changed);
    installOfflineFetchGuard('fixture');
    vi.stubEnv('PROMPTFOO_CONFIG_DIR', root);
    const { default: promptfoo } = await import('promptfoo');
    const summary = await (
      await promptfoo.evaluate(testSuite, { cache: false, maxConcurrency: 1 })
    ).toEvaluateSummary();
    expect(summary.results).toHaveLength(1);
    expect(summary.results[0]?.success).toBe(false);
    expect(provider.callCounts().get(sample.id)).toBe(1);
  }, 60_000);
});
