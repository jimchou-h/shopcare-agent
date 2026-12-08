import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { buildApp } from '../../src/server/app.js';
import type { IntentClassifier } from '../../src/server/chat/handoff.js';
import type {
  DeepSeekGenerator,
  MultiGeneration,
  MultiGenerationItem
} from '../../src/server/deepseek/client.js';
import {
  createRecordingTracer,
  type SupportTracer,
  type TraceRecord
} from '../../src/server/tracing/index.js';
import type { ChatResponse } from '../../src/shared/chat.js';
import { keyFactsMatched } from './key-facts.js';
import { FAQ_CORPUS_VERSION } from '../../src/server/faq/corpus.js';

/**
 * 双诉求本地复评。
 *
 * 数据集只含合成问句与标注；分类规划和生成都由固定替身按标注驱动，
 * 因此这里产出的是「同配置对照」而不是真实模型质量结论。真实模型评测
 * 需另记数据集、模型与运行配置，不能复用本报告的数字。
 */

const itemExpectation = z.enum(['answered', 'no_answer']);
const itemAnnotationSchema = z
  .object({
    id: z.enum(['q1', 'q2']),
    questionQuote: z.string().min(1),
    topicQuote: z.string().min(1),
    matterQuote: z.string().min(1),
    topic: z.enum(['return', 'refund']).optional(),
    matter: z.enum([
      'return_condition',
      'refund_initiation',
      'refund_arrival',
      'refund_destination',
      'partial_refund',
      'refund_fee'
    ]),
    backgroundQuotes: z.array(z.string()).default([]),
    from: z.number().int().nonnegative().optional(),
    expectation: itemExpectation,
    evidenceIds: z.array(z.string()).default([]),
    keyFacts: z.array(z.string()).default([]),
    evidenceQuote: z.string().optional(),
    answer: z.string().optional(),
    /** 故意让替身违反无答案标注，用来证明误答率不是恒零的装饰指标。 */
    stubConclusion: z.boolean().optional()
  })
  .strict();

export const multiDatasetSchema = z
  .object({
    version: z.literal('multi-v1'),
    cases: z
      .array(
        z
          .object({
            id: z.string().min(1),
            subset: z.enum(['dev', 'holdout']),
            question: z.string().min(1),
            sharedConditions: z
              .array(
                z
                  .object({
                    key: z.enum(['inspection', 'return_extent', 'shipment_context']),
                    value: z.string().min(1),
                    quote: z.string().min(1)
                  })
                  .strict()
              )
              .default([]),
            items: z.tuple([itemAnnotationSchema, itemAnnotationSchema]),
            baselineQuestions: z.tuple([z.string().min(1), z.string().min(1)])
          })
          .strict()
      )
      .min(1)
  })
  .strict();

export type MultiDataset = z.infer<typeof multiDatasetSchema>;
export type MultiCase = MultiDataset['cases'][number];
export type MultiItemAnnotation = MultiCase['items'][number];

export const DEFAULT_MULTI_DATASET = 'scripts/eval/dataset/multi-v1.json';

export function readMultiDataset(path: string): MultiDataset {
  const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
  const parsed = multiDatasetSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`多诉求评测集格式错误：${JSON.stringify(parsed.error.issues)}`);
  }
  return parsed.data;
}

function located(question: string, quote: string, from = 0) {
  const start = question.indexOf(quote, from);
  if (start < 0) {
    throw new Error(`评测问句 ${question} 缺少标注片段 ${quote}`);
  }
  return { start, end: start + quote.length, quote };
}

function grounded(question: string, value: unknown, quote: string, from = 0) {
  return { value, source: located(question, quote, from) };
}

/** 按标注构造严格计划；范围与共享条件仍由服务端 `verifyPolicyPlan` 复核。 */
export function buildPlan(testCase: MultiCase) {
  return {
    kind: 'multiple' as const,
    items: testCase.items.map((item) => {
      const from = item.from ?? 0;
      return {
        id: item.id,
        verified: {
          basis: 'rule_verified' as const,
          intent: {
            question: located(testCase.question, item.questionQuote, from),
            conditions: [],
            background: item.backgroundQuotes.map((quote) => located(testCase.question, quote)),
            negatedMatters: [],
            state: 'resolved' as const,
            topic: grounded(testCase.question, item.topic ?? 'refund', item.topicQuote, from),
            matter: grounded(testCase.question, item.matter, item.matterQuote, from),
            objects: [grounded(testCase.question, item.topic === 'return' ? 'item' : 'refund', item.topicQuote, from)]
          }
        }
      };
    }),
    sharedConditions: testCase.sharedConditions.map((condition) =>
      grounded(
        testCase.question,
        { key: condition.key, value: condition.value },
        condition.quote
      )
    )
  };
}

function buildSinglePlan(testCase: MultiCase, item: MultiItemAnnotation, question: string) {
  const from = question.indexOf(item.questionQuote);
  return {
    kind: 'single' as const,
    items: [
      {
        id: 'q1' as const,
        verified: {
          basis: 'rule_verified' as const,
          intent: {
            question: {
              start: 0,
              end: question.length,
              quote: question
            },
            conditions: [],
            background: item.backgroundQuotes.map((quote) => located(question, quote)),
            negatedMatters: [],
            state: 'resolved' as const,
            topic: grounded(question, item.topic ?? 'refund', item.topicQuote, Math.max(0, from)),
            matter: grounded(question, item.matter, item.matterQuote, Math.max(0, from)),
            objects: [grounded(question, item.topic === 'return' ? 'item' : 'refund', item.topicQuote, Math.max(0, from))]
          }
        }
      }
    ]
  };
}

function generationFor(item: MultiItemAnnotation): MultiGenerationItem {
  if (
    (item.expectation === 'no_answer' && !item.stubConclusion) ||
    !item.answer ||
    !item.evidenceQuote
  ) {
    return { id: item.id, status: 'insufficient_evidence', reason: 'policy_detail_not_specified' };
  }
  return {
    id: item.id,
    status: 'answered',
    faqId: item.evidenceIds[0]!,
    evidenceQuote: item.evidenceQuote,
    answer: item.answer
  };
}

export interface ItemResult {
  caseId: string;
  itemId: 'q1' | 'q2';
  expectation: 'answered' | 'no_answer';
  actualStatus: string;
  evidenceId?: string;
  passed: boolean;
  retrievedCandidates: string[];
  modelInputCandidates: string[];
  /** 标注证据 ID 用于分母计算，报告不含问句或正文。 */
  expectedEvidenceIds: string[];
  firstTokenMs: number;
}

export interface RoundResult {
  caseId: string;
  subset: 'dev' | 'holdout';
  passed: boolean;
  traceId?: string;
  items: ItemResult[];
  latencyMs: number;
}

export interface RatioMetric {
  numerator: number;
  denominator: number;
  value: string;
}

export interface MultiEvaluationReport {
  version: string;
  mode: 'local-fixture';
  config: {
    answerChain: 'simplified';
    strategy: 'rrf-rerank';
    multiPolicyEnabled: true;
    corpusVersion: string;
  };
  subset: 'dev' | 'holdout' | 'all';
  cases: number;
  metrics: {
    evidenceRetention: RatioMetric;
    itemCitationAccuracy: RatioMetric;
    roundPassRate: RatioMetric;
    noAnswerFalseAnswerRate: RatioMetric;
  };
  calls: {
    multiPlanCalls: number;
    multiGenerationCalls: number;
    singlePlanCalls: number;
    singleClassifyCalls: number;
    singleGenerationCalls: number;
  };
  latencyMs: {
    multiFirstTokenP95: number;
    multiEndToEndP95: number;
    singleEndToEndP95: number;
  };
  rounds: RoundResult[];
  releaseDecision: 'pass' | 'hold';
}

function ratio(numerator: number, denominator: number): RatioMetric {
  return {
    numerator,
    denominator,
    value: denominator === 0 ? 'N/A' : (numerator / denominator).toFixed(3)
  };
}

function p95(values: readonly number[]): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return Number(sorted[index]!.toFixed(3));
}

function spansFor(records: readonly TraceRecord[], traceId: string | undefined, name: string) {
  return records.filter((record) => record.traceId === traceId).flatMap((record) => record.spans)
    .filter((span) => span.name === name);
}

function attributeStrings(attributes: Record<string, unknown>): string[] {
  const value = attributes.candidateIds;
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function hasCorrectClause(candidates: readonly string[], expected: readonly string[]): boolean {
  return expected.some((id) => candidates.includes(id));
}

function traceIdOf(headers: Record<string, unknown>): string | undefined {
  const value = headers['x-shopcare-trace-id'];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** 在固定样例和替身上跑一轮复评；返回可直接落盘的结构化报告。 */
export async function runMultiEvaluation(
  dataset: MultiDataset,
  options: { subset?: 'dev' | 'holdout' | 'all' } = {}
): Promise<MultiEvaluationReport> {
  const subset = options.subset ?? 'all';
  const selected = dataset.cases.filter(
    (testCase) => subset === 'all' || testCase.subset === subset
  );
  const records: TraceRecord[] = [];
  const tracer: SupportTracer = createRecordingTracer({
    sink: { record: (record) => records.push(record) }
  });
  let currentCase: MultiCase | undefined;
  let currentSingle:
    | { item: MultiItemAnnotation; question: string }
    | undefined;
  const calls = {
    multiPlanCalls: 0,
    multiGenerationCalls: 0,
    singlePlanCalls: 0,
    singleClassifyCalls: 0,
    singleGenerationCalls: 0
  };

  const classifier: IntentClassifier = {
    classify: async () => {
      calls.singleClassifyCalls += 1;
      return 'policy' as const;
    },
    classifyAndPlan: async () => {
      if (currentSingle) {
        calls.singlePlanCalls += 1;
        return {
          intent: 'policy',
          policyPlan: buildSinglePlan(currentCase!, currentSingle.item, currentSingle.question)
        };
      }
      calls.multiPlanCalls += 1;
      return { intent: 'policy', policyPlan: buildPlan(currentCase!) };
    }
  };
  const generate: DeepSeekGenerator = {
    generate: async () => {
      calls.singleGenerationCalls += 1;
      const item = currentSingle?.item;
      if (
        !item ||
        (item.expectation === 'no_answer' && !item.stubConclusion) ||
        !item.answer ||
        !item.evidenceQuote
      ) {
        return { status: 'insufficient_evidence' as const };
      }
      return {
        status: 'answered' as const,
        faqId: item.evidenceIds[0]!,
        evidenceQuote: item.evidenceQuote,
        answer: item.answer
      };
    },
    generateMulti: async (): Promise<MultiGeneration> => {
      calls.multiGenerationCalls += 1;
      return { items: currentCase!.items.map(generationFor) };
    }
  };

  const app = buildApp({
    config: {
      chatMode: 'deepseek',
      deepseekApiKey: 'sk-eval-fixture',
      policyAnswerChain: 'simplified',
      retrievalStrategy: 'rrf-rerank',
      multiPolicy: { enabled: true }
    },
    handoffClassifier: classifier,
    generate,
    tracer,
    rateLimit: { limit: 100_000, windowMs: 60_000 }
  });

  const rounds: RoundResult[] = [];
  const singleLatencies: number[] = [];
  try {
    for (const testCase of selected) {
      currentCase = testCase;
      currentSingle = undefined;
      const started = performance.now();
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: { host: 'eval.shopcare.test', origin: 'http://eval.shopcare.test' },
        payload: { question: testCase.question, policyResponseVersion: 2 }
      });
      const latencyMs = Number((performance.now() - started).toFixed(3));
      const body = response.json() as ChatResponse;
      const traceId = traceIdOf(response.headers as Record<string, unknown>);
      const items: ItemResult[] = testCase.items.map((item) => {
        const found =
          body.status === 'multi_policy'
            ? body.items.find((result) => result.id === item.id)
            : undefined;
        const answerPass =
          item.expectation === 'answered'
            ? found?.status === 'answered' &&
              item.evidenceIds.includes(found.source.id) &&
              keyFactsMatched(item.keyFacts, found.answer)
            : found?.status !== 'answered';
        const evidenceId = found?.status === 'answered' ? found.source.id : undefined;
        const itemSpans = spansFor(records, traceId, 'evidence.selection').filter(
          (span) => span.attributes.itemId === item.id
        );
        const retrievalSpans = spansFor(records, traceId, 'retrieval.candidates').filter(
          (span) => span.attributes.itemId === item.id
        );
        return {
          caseId: testCase.id,
          itemId: item.id,
          expectation: item.expectation,
          actualStatus: found?.status ?? 'missing',
          ...(evidenceId ? { evidenceId } : {}),
          passed: answerPass,
          retrievedCandidates: retrievalSpans.flatMap((span) => attributeStrings(span.attributes)),
          modelInputCandidates: itemSpans.flatMap((span) => {
            const actual = attributeStrings({ candidateIds: span.attributes.modelInputCandidateIds });
            return actual.length > 0 ? actual : attributeStrings(span.attributes);
          }),
          expectedEvidenceIds: item.evidenceIds,
          // 本地替身一次返回整轮终态；正文就绪时间即本轮首字可展示时间。
          firstTokenMs: latencyMs
        };
      });
      rounds.push({
        caseId: testCase.id,
        subset: testCase.subset,
        passed: items.every((item) => item.passed),
        ...(traceId ? { traceId } : {}),
        items,
        latencyMs
      });

      // 同一 C 配置下的单问基线：固定题集、固定替身，不做第二轮模型调用。
      for (const [index, question] of testCase.baselineQuestions.entries()) {
        currentSingle = { item: testCase.items[index]!, question };
        const singleStarted = performance.now();
        await app.inject({
          method: 'POST',
          url: '/api/chat',
          headers: { host: 'eval.shopcare.test', origin: 'http://eval.shopcare.test' },
          payload: { question }
        });
        singleLatencies.push(Number((performance.now() - singleStarted).toFixed(3)));
      }
      currentSingle = undefined;
    }
  } finally {
    await app.close();
  }

  const allItems = rounds.flatMap((round) => round.items);
  const answerItems = allItems.filter((item) => item.expectation === 'answered');
  const noAnswerItems = allItems.filter((item) => item.expectation === 'no_answer');
  // 冻结分母：只取重排预算内的前五条；无重排适配器时如实按降级名单前五条计算。
  const retentionDenominator = allItems.filter((item) =>
    hasCorrectClause(item.retrievedCandidates.slice(0, 5), expectedEvidence(item))
  );
  const retentionNumerator = retentionDenominator.filter((item) =>
    hasCorrectClause(item.modelInputCandidates, expectedEvidence(item))
  );
  const metrics = {
    evidenceRetention: ratio(retentionNumerator.length, retentionDenominator.length),
    itemCitationAccuracy: ratio(
      answerItems.filter(
        (item) =>
          item.passed &&
          typeof item.evidenceId === 'string' &&
          expectedEvidence(item).includes(item.evidenceId)
      ).length,
      answerItems.length
    ),
    roundPassRate: ratio(rounds.filter((round) => round.passed).length, rounds.length),
    noAnswerFalseAnswerRate: ratio(
      noAnswerItems.filter((item) => item.actualStatus === 'answered').length,
      noAnswerItems.length
    )
  };
  const decision =
    toNumber(metrics.itemCitationAccuracy) >= 0.9 &&
    toNumber(metrics.roundPassRate) >= 0.8 &&
    toNumber(metrics.noAnswerFalseAnswerRate) <= 0.05
      ? 'pass'
      : 'hold';

  return {
    version: 'multi-eval-v1',
    mode: 'local-fixture',
    config: {
      answerChain: 'simplified',
      strategy: 'rrf-rerank',
      multiPolicyEnabled: true,
      corpusVersion: FAQ_CORPUS_VERSION
    },
    subset,
    cases: rounds.length,
    metrics,
    calls,
    latencyMs: {
      multiFirstTokenP95: p95(allItems.map((item) => item.firstTokenMs)),
      multiEndToEndP95: p95(rounds.map((round) => round.latencyMs)),
      singleEndToEndP95: p95(singleLatencies)
    },
    rounds,
    releaseDecision: decision
  };
}

function expectedEvidence(item: ItemResult): string[] {
  return item.expectedEvidenceIds;
}

function toNumber(metric: RatioMetric): number {
  return metric.value === 'N/A' ? 0 : Number(metric.value);
}

/** 生成中文报告；不写问句、正文或客户信息。 */
export function formatMultiReport(report: MultiEvaluationReport): string {
  const metric = (label: string, value: RatioMetric) =>
    `| ${label} | ${value.numerator}/${value.denominator} | ${value.value} |`;
  return [
    '# 双诉求政策问答复评',
    '',
    `- 模式：${report.mode}（固定样例 + 模型替身，不代表真实模型质量）`,
    `- 子集：${report.subset}；用例数：${report.cases}`,
    `- 配置：${report.config.answerChain} / ${report.config.strategy} / 多诉求开启`,
    '',
    '| 指标 | 分子/分母 | 结果 |',
    '| --- | --- | --- |',
    metric('入模证据保留率', report.metrics.evidenceRetention),
    metric('子项引用正确率', report.metrics.itemCitationAccuracy),
    metric('整轮通过率', report.metrics.roundPassRate),
    metric('无答案误答率', report.metrics.noAnswerFalseAnswerRate),
    '',
    `- 分类与规划调用：双问合并 ${report.calls.multiPlanCalls} 次，单问分类 ${report.calls.singleClassifyCalls} 次（无拆分计划，规划 ${report.calls.singlePlanCalls} 次）`,
    `- 生成调用：双问 ${report.calls.multiGenerationCalls} 次，单问 ${report.calls.singleGenerationCalls} 次`,
    `- 正文就绪 / 端到端 P95（双问）：${report.latencyMs.multiFirstTokenP95} / ${report.latencyMs.multiEndToEndP95} ms（正文一次性到达，两项计时相同）`,
    `- 发布判断：${report.releaseDecision === 'pass' ? '通过' : '保留在受控配置'}`,
    ''
  ].join('\n');
}

export function writeMultiReport(report: MultiEvaluationReport, outputDir: string) {
  mkdirSync(resolve(outputDir), { recursive: true });
  const json = resolve(outputDir, 'multi-policy.json');
  const markdown = resolve(outputDir, 'multi-policy.md');
  writeFileSync(json, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  writeFileSync(markdown, formatMultiReport(report), 'utf8');
  return { json, markdown };
}

async function main() {
  const output = process.argv.find((arg) => arg.startsWith('--out='))?.slice('--out='.length)
    ?? 'reports/eval/multi-policy';
  const subsetArg = process.argv.find((arg) => arg.startsWith('--subset='))?.slice('--subset='.length)
    ?? 'all';
  const datasetArg = process.argv.find((arg) => arg.startsWith('--dataset='))?.slice('--dataset='.length)
    ?? DEFAULT_MULTI_DATASET;
  if (subsetArg !== 'all' && subsetArg !== 'dev' && subsetArg !== 'holdout') {
    throw new Error('--subset 只支持 all、dev 或 holdout。');
  }
  const dataset = readMultiDataset(datasetArg);
  const report = await runMultiEvaluation(dataset, { subset: subsetArg });
  const paths = writeMultiReport(report, output);
  process.stdout.write(`双诉求复评：${paths.markdown}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`双诉求复评失败：${message}\n`);
    process.exitCode = 1;
  });
}
