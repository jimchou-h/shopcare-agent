import { mkdirSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/server/app.js';
import { FAQ_CORPUS, FAQ_CORPUS_VERSION, POLICY_INDEX } from '../../src/server/faq/corpus.js';
import { entryText, type EmbeddingClient, type VectorIndex } from '../../src/server/faq/vector.js';
import type { RerankClient } from '../../src/server/faq/hybrid.js';
import type { DeepSeekGenerator } from '../../src/server/deepseek/client.js';
import type { PolicyVectorIndexLoad } from '../../src/server/faq/policy-vectors/runtime.js';
import { corpusSignatureOf } from '../../src/server/faq/policy-vectors/runtime.js';
import type { RetrievalObservation } from '../../src/server/chat/retrieval-route.js';
import {
  parsePolicyVectorDataset,
  policyVectorPairedDatasetSchema,
  type PolicyVectorAdoptionReport,
  type PolicyVectorDataset,
  type PolicyVectorPairedDataset,
  type VectorArm,
  type VectorObservation
} from './policy-vector-eval-contracts.js';
import {
  buildAdoptionReport,
  runPolicyVectorComparison,
  writePolicyVectorReport
} from './policy-vector-eval-runner.js';
import {
  decidePolicyVectorAdoption,
  formatPolicyVectorDecision,
  parsePolicyVectorAdoptionReport
} from './policy-vector-eval-decision.js';

export { policyVectorPairedDatasetSchema };

/**
 * #136 正式 C 配对运行入口（固定 stub）。
 *
 * 通过 buildApp 注入 embedding/generate/rerank 替身，在同一正式 /api/chat 入口
 * 按冻结顺序（ABBA / BAAB）交替运行 A（逐次在线编码）与 B（只读预计算索引）两臂，
 * 按 vectorObservationSchema 采集脱敏观测，输出可直接交给聚合与判定入口的数据集。
 *
 * 真机运行入口不在此文件：需要独立评测方、冻结题集与预算确认后另行接入。
 */

const STUB_MODEL = 'stub-eval-embed';
const STUB_DIMENSIONS = 3;
const EVAL_HOST = 'policy-vector-eval.test';
const EVAL_ORIGIN = `http://${EVAL_HOST}`;

/** 稳定替身向量：只按字符分布生成，不调用任何付费服务。 */
function stubVector(text: string): number[] {
  const vector: number[] = Array.from({ length: STUB_DIMENSIONS }, () => 0);
  for (let index = 0; index < text.length; index += 1) {
    vector[index % STUB_DIMENSIONS]! += (text.charCodeAt(index) % 7) + 1;
  }
  if (vector.reduce((sum, value) => sum + value, 0) === 0) vector[0] = 1;
  return vector;
}

interface CallCounter {
  documentEncodeCalls: number;
  queryEncodeCalls: number;
  rerankCalls: number;
  generationCalls: number;
}

function stubEmbedding(counter: CallCounter): EmbeddingClient {
  return {
    model: STUB_MODEL,
    dimensions: STUB_DIMENSIONS,
    embed: async (inputs) => {
      // 文档编码是整批调用；查询编码是单条调用。计数只进报告，不回显原文。
      if (inputs.length > 1) counter.documentEncodeCalls += 1;
      else counter.queryEncodeCalls += 1;
      return inputs.map((input) => stubVector(input));
    }
  };
}

function stubRerank(counter: CallCounter): RerankClient {
  return {
    model: 'stub-eval-rerank',
    rank: async (_query, documents) => {
      counter.rerankCalls += 1;
      return documents.map((document, index) => ({ index, document, relevance: 1 - index * 0.01 }));
    }
  };
}

interface GenerationTrace {
  status: 'answered' | 'insufficient_evidence';
  firstDeltaMs: number | null;
}

function stubGenerator(counter: CallCounter, trace: GenerationTrace, getStartedAt: () => number): DeepSeekGenerator {
  return {
    generate: async ({ candidates }) => {
      counter.generationCalls += 1;
      const first = candidates[0];
      if (!first) {
        trace.status = 'insufficient_evidence';
        return { status: 'insufficient_evidence' };
      }
      // stub 没有流式首段：用「生成器被触发」作为首段代理时刻，仅用于替身回归，
      // 绝不作为真机首段证据（stub 报告一律 not_evaluated）。
      trace.status = 'answered';
      trace.firstDeltaMs = Math.max(0, performance.now() - getStartedAt());
      return {
        status: 'answered',
        faqId: first.faqId,
        evidenceQuote: first.excerpt,
        answer: first.excerpt
      };
    }
  };
}

/** B 臂只读索引：一次性用替身编码公开语料，运行期不再文档外呼。 */
function readyStubIndex(): PolicyVectorIndexLoad {
  const vectors = FAQ_CORPUS.map((entry) => stubVector(entryText(entry)));
  const index: VectorIndex = {
    version: FAQ_CORPUS_VERSION,
    model: STUB_MODEL,
    dimensions: STUB_DIMENSIONS,
    entries: FAQ_CORPUS,
    vectors
  };
  return {
    status: 'ready',
    value: {
      index,
      corpusVersion: FAQ_CORPUS_VERSION,
      corpusSignature: corpusSignatureOf(POLICY_INDEX.entries),
      model: STUB_MODEL,
      dimensions: STUB_DIMENSIONS
    }
  };
}

function createArmApp(
  arm: VectorArm,
  trace: GenerationTrace,
  counter: CallCounter,
  onRoute: (observation: RetrievalObservation) => void,
  startedAt: () => number
): FastifyInstance {
  return buildApp({
    config: {
      chatMode: 'preset',
      retrievalStrategy: 'rrf-rerank',
      rerankEnabled: true,
      databasePath: ':memory:',
      ...(arm === 'B' ? { policyVectorIndexPath: 'stub://policy-vector-index' } : {})
    },
    ...(arm === 'B' ? { policyVectorIndex: readyStubIndex() } : {}),
    embeddingClient: stubEmbedding(counter),
    rerankClient: stubRerank(counter),
    generate: stubGenerator(counter, trace, startedAt),
    observeRoute: onRoute,
    rateLimit: { limit: 100_000, windowMs: 60_000 }
  });
}

/** ABBA / BAAB 冻结顺序：题目序号决定谁先跑，抵消单并发下的顺序漂移。 */
function armOrder(frozen: PolicyVectorPairedDataset['frozen'], index: number): [VectorArm, VectorArm] {
  const pattern: readonly VectorArm[] = frozen.runOrder === 'BAAB' ? ['B', 'A', 'A', 'B'] : ['A', 'B', 'B', 'A'];
  const first = pattern[index % pattern.length]!;
  return [first, first === 'A' ? 'B' : 'A'];
}

function observationFor(
  sample: PolicyVectorPairedDataset['samples'][number],
  arm: VectorArm,
  route: RetrievalObservation | undefined,
  trace: GenerationTrace,
  before: CallCounter,
  after: CallCounter,
  turnMs: number
): VectorObservation {
  const cited = route?.modelInputCandidateIds?.[0] ?? route?.candidates[0];
  const answered = trace.status === 'answered';
  const hasBody = answered;
  return {
    sampleId: sample.sampleId,
    arm,
    phase: sample.phase,
    category: sample.category,
    hasEvidence: sample.hasEvidence,
    targetPolicyIds: sample.targetPolicyIds,
    necessaryClauseIds: sample.necessaryClauseIds,
    preRerankIds: route?.candidates ?? [],
    postRerankIds: route?.candidates ?? [],
    modelInputIds: route?.modelInputCandidateIds ?? [],
    citationMade: answered,
    citationCorrect: answered && !!cited && sample.targetPolicyIds.includes(cited),
    noBasis: sample.noBasis,
    falseAnswered: sample.noBasis && answered,
    turnPassed: sample.noBasis ? !answered : answered && !!cited && sample.targetPolicyIds.includes(cited),
    route: route?.route ?? 'rule',
    degraded: route?.degraded ?? false,
    pathCause: route ? (route.degraded ? 'fallback' : 'retrieval') : 'bypass',
    indexSource: arm === 'A' ? 'online' : 'snapshot',
    documentEncodeCalls: after.documentEncodeCalls - before.documentEncodeCalls,
    queryEncodeCalls: after.queryEncodeCalls - before.queryEncodeCalls,
    hasBody,
    firstDeltaMs: hasBody ? trace.firstDeltaMs : null,
    firstDeltaMissingReason: hasBody ? undefined : 'no_body',
    turnMs,
    retrievalMs: route?.retrievalMs ?? null,
    error: false,
    timeout: false,
    skipped: false,
    fixedVectorCheck: true,
    criticalIssue: 'none'
  };
}

/** 运行配对评测；返回可直接交给 runPolicyVectorComparison 的脱敏数据集。 */
export async function runPolicyVectorPaired(
  input: PolicyVectorPairedDataset
): Promise<{ dataset: PolicyVectorDataset; observations: VectorObservation[] }> {
  const parsed = policyVectorPairedDatasetSchema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new Error(`冻结题集未通过契约校验：${issues}`);
  }
  const config = parsed.data;
  const observations: VectorObservation[] = [];
  const arms: Record<VectorArm, FastifyInstance> = {
    A: {} as FastifyInstance,
    B: {} as FastifyInstance
  };
  try {
    for (let index = 0; index < config.samples.length; index += 1) {
      const sample = config.samples[index]!;
      for (const arm of armOrder(config.frozen, index)) {
        const counter: CallCounter = {
          documentEncodeCalls: 0,
          queryEncodeCalls: 0,
          rerankCalls: 0,
          generationCalls: 0
        };
        const trace: GenerationTrace = { status: 'insufficient_evidence', firstDeltaMs: null };
        let route: RetrievalObservation | undefined;
        let startedAt = performance.now();
        const app = createArmApp(
          arm,
          trace,
          counter,
          (observation) => {
            route = observation;
          },
          () => startedAt
        );
        arms[arm] = app;
        const before = { ...counter };
        startedAt = performance.now();
        const response = await app.inject({
          method: 'POST',
          url: '/api/chat',
          headers: { host: EVAL_HOST, origin: EVAL_ORIGIN },
          payload: { question: sample.question }
        });
        const turnMs = Math.max(0, performance.now() - startedAt);
        if (response.statusCode >= 400) {
          trace.status = 'insufficient_evidence';
        }
        observations.push(observationFor(sample, arm, route, trace, before, counter, turnMs));
        await app.close();
      }
    }
  } finally {
    for (const app of [arms.A, arms.B]) {
      if (app && typeof app.close === 'function') {
        try {
          await app.close();
        } catch {
          // 已关闭的实例无需重复处理。
        }
      }
    }
  }

  const dataset = parsePolicyVectorDataset({
    frozen: { ...config.frozen, generationMode: 'stub' },
    build: config.build,
    load: config.load,
    configDifferences: config.configDifferences,
    observations
  });
  return { dataset, observations };
}

export interface PolicyVectorPairedCliOptions {
  datasetPath: string;
  outputDir: string;
}

/** CLI 只接受冻结题集路径与输出目录，不提供任何真实请求开关。 */
export function parsePolicyVectorPairedArgs(argv: readonly string[]): PolicyVectorPairedCliOptions {
  const options: PolicyVectorPairedCliOptions = {
    // 配对运行读的是「题集」schema（samples），与聚合入口的观测数据集（observations）不同。
    datasetPath: 'scripts/eval/dataset/policy-vector-paired-stub-v1.json',
    outputDir: 'reports/eval/policy-vector-paired'
  };
  for (const arg of argv) {
    // pnpm run -- <args> 会把 '--' 本身透传，这里忽略分隔符。
    if (arg === '--') continue;
    if (arg.startsWith('--dataset=')) {
      options.datasetPath = arg.slice('--dataset='.length);
    } else if (arg.startsWith('--out=')) {
      options.outputDir = arg.slice('--out='.length);
    } else {
      throw new Error(`未知配对运行参数：${arg}`);
    }
  }
  return options;
}

export async function main(): Promise<void> {
  const options = parsePolicyVectorPairedArgs(process.argv.slice(2));
  const raw: unknown = JSON.parse(await readFile(options.datasetPath, 'utf8'));
  const input = policyVectorPairedDatasetSchema.parse(raw);
  const run = await runPolicyVectorPaired(input);
  const outputDir = resolve(options.outputDir);
  mkdirSync(outputDir, { recursive: true });
  const observationsPath = join(outputDir, 'policy-vector-observations.json');
  writeFileSync(observationsPath, `${JSON.stringify(run.dataset, null, 2)}\n`, 'utf8');

  const comparison = runPolicyVectorComparison({ dataset: run.dataset });
  const paths = writePolicyVectorReport(comparison, outputDir);
  const adoption: PolicyVectorAdoptionReport = buildAdoptionReport(comparison, comparison.run.id);
  const parsed = parsePolicyVectorAdoptionReport(adoption);
  const decision = parsed.success
    ? decidePolicyVectorAdoption(parsed.data)
    : {
        status: 'not_evaluated' as const,
        reasons: ['invalid_report'],
        conditions: [],
        defaultIndexSource: 'online' as const
      };

  process.stdout.write(`观测数据：${observationsPath}\n`);
  process.stdout.write(`判据输入：${paths.adoption}\n`);
  process.stdout.write(`汇总数据：${paths.json}\n`);
  process.stdout.write(`聚合报告：${paths.markdown}\n`);
  process.stdout.write('生成模式固定为 stub；真机评测需独立评测方与预算确认，另行接入。\n');
  process.stdout.write(`${formatPolicyVectorDecision(decision)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`配对运行失败：${message}\n`);
    process.exitCode = 1;
  });
}
