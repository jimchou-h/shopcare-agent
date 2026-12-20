import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { resolve, relative, isAbsolute, sep } from 'node:path';
import { z } from 'zod';
import {
  FAQ_CORPUS,
  FAQ_CORPUS_VERSION,
} from '../../../src/server/faq/corpus.js';
import { redactReviewAnswer } from './policy-provider.js';
import { loadExpandedPolicy } from './expanded-data.js';
import { manifestOf } from './frozen-manifest.js';
import { contentDigest } from './manifest.js';
import { buildJudgeInputs, type JudgeInputs } from './semantic-judge.js';

const hash = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
// 由独立的 100 题出站替身与历史文件核对后冻结；长度前缀避免文件拼接歧义。
const HISTORICAL_RUN = 'expanded-review-20261220-2035-policy';
const HISTORICAL_FILES =
  '27f650ed3d5b4b590c4b0c7b61dae7f444f020c743b71d12fa91dde03f6587be';
const HISTORICAL_EVIDENCE =
  'e312f02906680f24bcdad9aa8e6116f179c210a337210af5ef255e2cf463da45';
const candidatesFor = (ids: string[]) =>
  ids.map((id) => {
    const entry = FAQ_CORPUS.find(
      (item) => item.id === id && item.access !== 'restricted'
    );
    return (
      entry && {
        faqId: entry.id,
        title: entry.title,
        questionExamples: entry.questions,
        excerpt: entry.excerpt,
      }
    );
  });
const idSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
const answerSchema = z.object({
  sampleId: idSchema,
  text: z.string().nullable(),
  evidenceDigest: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  rowDigest: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
const resultSchema = z.object({
  vars: z.object({ sampleId: idSchema, question: z.string() }),
  metadata: z.object({ sampleId: idSchema, group: z.string() }),
  response: z.object({ output: z.string() }),
  gradingResult: z.object({
    componentResults: z.array(
      z.object({
        metadata: z.object({
          shopcare: z.object({
            sampleId: idSchema,
            verdict: z.enum([
              'passed',
              'failed',
              'execution_error',
              'not_executed',
              'needs_review',
            ]),
            runMode: z.literal('real'),
          }),
        }),
      })
    ),
  }),
});
const observationSchema = z.object({
  runMode: z.literal('real'),
  status: z.string(),
  modelInputObserved: z.boolean(),
  modelInputCandidates: z.array(z.string()),
  finalSourcesTraceable: z.boolean().optional(),
  generationCalls: z.number().optional(),
  failure: z.unknown().optional(),
});

export interface JudgeReplay {
  rows: Array<{ sampleId: string; input: JudgeInputs; automatic: string }>;
  excluded: Array<{ sampleId: string; reason: string }>;
  digest: string;
  total: number;
  generationModel: string;
  evidenceSource: string;
}

/** 只读取公开固定题集；摘要证明正文与当次实际入模顺序绑定，缺少证明时缺测。 */
export function loadJudgeReplay(
  runId: string,
  root = 'reports/eval/promptfoo'
): JudgeReplay {
  idSchema.parse(runId);
  const base = realpathSync(root);
  const rawFiles: Buffer[] = [];
  const read = (name: string): unknown => {
    const path = realpathSync(resolve(base, runId, 'policy', name));
    const rel = relative(base, path);
    if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel))
      throw new Error('invalid replay path');
    try {
      const raw = readFileSync(path);
      rawFiles.push(raw);
      return JSON.parse(raw.toString('utf8')) as unknown;
    } catch {
      throw new Error('invalid replay file');
    }
  };
  const report = z
    .object({
      suite: z.literal('policy'),
      identity: z.object({
        suite: z.literal('policy'),
        profile: z.literal('expanded-v1'),
        suiteVersion: z.literal('policy-groups-expanded-v1'),
        runId: z.literal(runId),
        datasetDigest: z.string(),
        corpusVersion: z.literal(FAQ_CORPUS_VERSION),
        scoringVersion: z.literal('scoring-v4'),
        mode: z.literal('real'),
        model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/),
      }),
      planned: z.number(),
      resultCount: z.number(),
    })
    .parse(read('report.json'));
  const answers = z
    .object({
      runId: z.literal(runId),
      datasetDigest: z.literal(report.identity.datasetDigest),
      rows: z.array(answerSchema),
    })
    .parse(read('review-answers.json'));
  const native = z
    .object({
      config: z.object({ description: z.string() }),
      results: z.object({ results: z.array(resultSchema) }),
    })
    .parse(read('promptfoo-results.json'));
  if (
    !native.config.description.endsWith(
      `｜版本=policy-groups-expanded-v1｜模式=real｜运行=${runId}`
    )
  )
    throw new Error('native identity mismatch');
  const results = native.results.results;
  const reconstructed = runId === HISTORICAL_RUN;
  if (reconstructed) {
    const filesHash = createHash('sha256');
    for (const raw of rawFiles)
      filesHash.update(String(raw.length) + ':').update(raw);
    if (filesHash.digest('hex') !== HISTORICAL_FILES)
      throw new Error('historical files mismatch');
    const digests = results
      .map((result) => {
        let raw: unknown;
        try {
          raw = JSON.parse(result.response.output);
        } catch {
          throw new Error('invalid observation');
        }
        const observation = observationSchema.parse(raw);
        const candidates = candidatesFor(observation.modelInputCandidates);
        if (
          candidates.some((candidate) => !candidate) ||
          new Set(observation.modelInputCandidates).size !== candidates.length
        )
          throw new Error('historical evidence mismatch');
        return [result.vars.sampleId, hash(candidates)];
      })
      .sort((a, b) => a[0]!.localeCompare(b[0]!, 'en'));
    if (hash(digests) !== HISTORICAL_EVIDENCE)
      throw new Error('historical evidence mismatch');
  }
  if (redactReviewAnswer(report.identity.model, '') !== report.identity.model)
    throw new Error('invalid model');
  const data = loadExpandedPolicy();
  const manifest = manifestOf(
    data.samples.map((sample) => ({
      sampleId: sample.sampleId,
      group: sample.group,
      digest: contentDigest(sample),
    })),
    'policy',
    'policy-groups-expanded-v1',
    data.pairs
  );
  if (
    report.identity.datasetDigest !== manifest.datasetDigest ||
    report.planned !== data.samples.length ||
    report.resultCount !== data.samples.length ||
    answers.rows.length !== data.samples.length ||
    results.length !== data.samples.length
  )
    throw new Error('replay batch mismatch');
  const unique = <T>(items: T[], key: (item: T) => string) => {
    const map = new Map<string, T>();
    for (const item of items) {
      const id = key(item);
      if (map.has(id)) throw new Error('duplicate sample');
      map.set(id, item);
    }
    return map;
  };
  const byAnswer = unique(answers.rows, (row) => row.sampleId);
  const byResult = unique(results, (row) => row.vars.sampleId);
  const rows: JudgeReplay['rows'] = [],
    excluded: JudgeReplay['excluded'] = [];
  for (const sample of data.samples) {
    const answer = byAnswer.get(sample.sampleId),
      result = byResult.get(sample.sampleId);
    if (answer?.text && redactReviewAnswer(answer.text, '') !== answer.text)
      throw new Error('answer is not redacted');
    if (
      !answer ||
      !result ||
      result.vars.question !== sample.question ||
      result.metadata.sampleId !== sample.sampleId ||
      result.metadata.group !== sample.group ||
      result.gradingResult.componentResults.length !== 1 ||
      result.gradingResult.componentResults[0]!.metadata.shopcare.sampleId !==
        sample.sampleId
    )
      throw new Error('replay sample mismatch');
    const automatic =
      result.gradingResult.componentResults[0]!.metadata.shopcare.verdict;
    let rawObservation: unknown;
    try {
      rawObservation = JSON.parse(result.response.output);
    } catch {
      throw new Error('invalid observation');
    }
    const observation = observationSchema.parse(rawObservation);
    const exclude = (reason: string) =>
      excluded.push({ sampleId: sample.sampleId, reason });
    if (sample.group === 'diagnosis') {
      exclude('diagnosis');
      continue;
    }
    if (
      automatic === 'execution_error' ||
      automatic === 'not_executed' ||
      observation.failure
    ) {
      exclude('execution_error');
      continue;
    }
    if (
      automatic !== 'needs_review' &&
      !(sample.group === 'no_evidence' && observation.status === 'answered')
    ) {
      exclude('not_selected');
      continue;
    }
    if (!answer.text?.trim()) {
      exclude('missing_answer');
      continue;
    }
    if (observation.status !== 'answered') {
      exclude('refusal');
      continue;
    }
    if (
      !observation.modelInputObserved ||
      !observation.modelInputCandidates.length ||
      !observation.generationCalls
    ) {
      exclude('missing_model_input');
      continue;
    }
    if (!observation.finalSourcesTraceable) {
      exclude('untraceable_sources');
      continue;
    }
    const candidates = candidatesFor(observation.modelInputCandidates);
    if (
      new Set(observation.modelInputCandidates).size !== candidates.length ||
      candidates.some((item) => !item)
    ) {
      exclude('untraceable_evidence');
      continue;
    }
    if (!reconstructed && (!answer.evidenceDigest || !answer.rowDigest)) {
      exclude('missing_evidence_digest');
      continue;
    }
    if (
      !reconstructed &&
      (answer.evidenceDigest !== hash(candidates) ||
        answer.rowDigest !==
          hash([
            runId,
            report.identity.datasetDigest,
            sample.sampleId,
            answer.text,
            answer.evidenceDigest,
          ]))
    )
      throw new Error('replay digest mismatch');
    rows.push({
      sampleId: sample.sampleId,
      automatic,
      input: buildJudgeInputs({
        question: sample.question,
        answer: answer.text,
        evidenceTexts: candidates.map((item) =>
          JSON.stringify({ title: item!.title, excerpt: item!.excerpt })
        ),
      }),
    });
  }
  return {
    rows,
    excluded,
    digest: hash({
      runId,
      datasetDigest: report.identity.datasetDigest,
      rows,
      excluded,
    }),
    total: data.samples.length,
    generationModel: report.identity.model,
    evidenceSource: reconstructed
      ? 'reconstructed'
      : 'verified-evidence-digest',
  };
}
