import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FAQ_CORPUS, FAQ_CORPUS_VERSION } from '../src/server/faq/corpus.js';
import { loadExpandedPolicy } from '../scripts/eval/promptfoo/expanded-data.js';
import { manifestOf } from '../scripts/eval/promptfoo/frozen-manifest.js';
import { contentDigest } from '../scripts/eval/promptfoo/manifest.js';
import { loadJudgeReplay } from '../scripts/eval/promptfoo/judge-replay.js';

const hash = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
function fixture(run = 'public-run') {
  const root = mkdtempSync(join(tmpdir(), 'judge-replay-'));
    const dir = join(root, run, 'policy');
  mkdirSync(dir, { recursive: true });
  const data = loadExpandedPolicy();
  const manifest = manifestOf(
    data.samples.map((s) => ({
      sampleId: s.sampleId,
      group: s.group,
      digest: contentDigest(s),
    })),
    'policy',
    'policy-groups-expanded-v1',
    data.pairs
  );
  const corpus = FAQ_CORPUS[0]!;
  const candidates = [
    {
      faqId: corpus.id,
      title: corpus.title,
      questionExamples: corpus.questions,
      excerpt: corpus.excerpt,
    },
  ];
  const evidenceDigest = hash(candidates);
  const answers = {
    runId: run,
    datasetDigest: manifest.datasetDigest,
    rows: data.samples.map((s) => ({
      sampleId: s.sampleId,
      text: '合成回答',
      evidenceDigest,
      rowDigest: hash([
        run,
        manifest.datasetDigest,
        s.sampleId,
        '合成回答',
        evidenceDigest,
      ]),
    })),
  };
  const results = {
    config: {
      description: `fixture｜版本=policy-groups-expanded-v1｜模式=real｜运行=${run}`,
    },
    results: {
      results: data.samples.map((s) => ({
        vars: { sampleId: s.sampleId, question: s.question },
        metadata: { sampleId: s.sampleId, group: s.group },
        response: {
          output: JSON.stringify({
            runMode: 'real',
            status: 'answered',
            modelInputObserved: true,
            modelInputCandidates: [corpus.id],
            finalSourcesTraceable: true,
            generationCalls: 1,
          }),
        },
        gradingResult: {
          componentResults: [
            {
              metadata: {
                shopcare: {
                  sampleId: s.sampleId,
                  verdict: 'needs_review',
                  runMode: 'real',
                },
              },
            },
          ],
        },
      })),
    },
  };
  const report = {
    suite: 'policy',
    identity: {
      suite: 'policy',
      profile: 'expanded-v1',
      suiteVersion: 'policy-groups-expanded-v1',
      runId: run,
      datasetDigest: manifest.datasetDigest,
      corpusVersion: FAQ_CORPUS_VERSION,
      scoringVersion: 'scoring-v4',
      mode: 'real',
      model: 'fixture-model',
    },
    planned: 100,
    resultCount: 100,
  };
  const save = (name: string, content: unknown) =>
    writeFileSync(join(dir, name), JSON.stringify(content));
  save('report.json', report);
  save('review-answers.json', answers);
  save('promptfoo-results.json', results);
  return { root, run, dir, answers, results, report, save };
}
describe('公开回放', () => {
  it('指定历史批次不能用伪造或变更过的三份文件进入重建路径', () => {
    const f = fixture('expanded-review-20261220-2035-policy');
    try {
      expect(() => loadJudgeReplay(f.run, f.root)).toThrow(
        'historical files mismatch'
      );
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });
  it('按 ID 关联乱序记录，只输出白名单并冻结摘要', () => {
    const f = fixture();
    try {
      f.answers.rows.reverse();
      f.results.results.results.reverse();
      f.save('review-answers.json', f.answers);
      f.save('promptfoo-results.json', f.results);
      const replay = loadJudgeReplay(f.run, f.root);
      expect(replay.total).toBe(100);
      expect(replay.rows).toHaveLength(99);
      expect(replay.rows[0]!.input.context[0]).not.toContain('faqId');
      expect(replay.rows[0]!.input.context[0]).not.toContain(
        'questionExamples'
      );
      expect(Object.keys(replay.rows[0]!.input).sort()).toEqual([
        'answer',
        'context',
        'question',
      ]);
      expect(replay.excluded).toContainEqual({
        sampleId: 'policy-ambiguous-01',
        reason: 'diagnosis',
      });
      expect(replay.digest).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });
  it('拒绝重复、跨批、正文篡改及路径穿越', () => {
    const f = fixture();
    try {
      expect(() => loadJudgeReplay('../escape', f.root)).toThrow();
      const original = readFileSync(join(f.dir, 'review-answers.json'), 'utf8');
      f.answers.rows[1] = f.answers.rows[0]!;
      f.save('review-answers.json', f.answers);
      expect(() => loadJudgeReplay(f.run, f.root)).toThrow();
      writeFileSync(join(f.dir, 'review-answers.json'), original);
      f.report.identity.runId = 'other';
      f.save('report.json', f.report);
      expect(() => loadJudgeReplay(f.run, f.root)).toThrow();
      f.report.identity.runId = f.run;
      f.save('report.json', f.report);
      const answers = JSON.parse(original);
      answers.rows[0].text = '篡改';
      f.save('review-answers.json', answers);
      expect(() => loadJudgeReplay(f.run, f.root)).toThrow();
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });
  it('缺少历史摘要时缺测', () => {
    const f = fixture();
    try {
      delete (f.answers.rows[0] as { evidenceDigest?: string }).evidenceDigest;
      f.save('review-answers.json', f.answers);
      expect(loadJudgeReplay(f.run, f.root).excluded).toContainEqual({
        sampleId: f.answers.rows[0]!.sampleId,
        reason: 'missing_evidence_digest',
      });
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });
  it('拒绝身份、裁决与脱敏不一致', () => {
    const f = fixture();
    try {
      f.report.identity.scoringVersion = 'other';
      f.save('report.json', f.report);
      expect(() => loadJudgeReplay(f.run, f.root)).toThrow();
      f.report.identity.scoringVersion = 'scoring-v4';
      f.save('report.json', f.report);
      f.results.config.description = 'other run';
      f.save('promptfoo-results.json', f.results);
      expect(() => loadJudgeReplay(f.run, f.root)).toThrow();
      f.results.config.description = `fixture｜版本=policy-groups-expanded-v1｜模式=real｜运行=${f.run}`;
      f.results.results.results[0]!.gradingResult.componentResults[0]!.metadata.shopcare.verdict =
        'arbitrary';
      f.save('promptfoo-results.json', f.results);
      expect(() => loadJudgeReplay(f.run, f.root)).toThrow();
      f.results.results.results[0]!.gradingResult.componentResults[0]!.metadata.shopcare.verdict =
        'needs_review';
      f.save('promptfoo-results.json', f.results);
      f.answers.rows[0]!.text = 'Bearer secret123';
      f.save('review-answers.json', f.answers);
      expect(() => loadJudgeReplay(f.run, f.root)).toThrow(
        'answer is not redacted'
      );
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });
});
