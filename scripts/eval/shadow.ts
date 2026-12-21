import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type {
  DeepSeekGeneration,
  DeepSeekGenerator
} from '../../src/server/deepseek/client.js';
import { validateGeneration } from '../../src/server/policy/validate-generation.js';
import { buildApp } from '../../src/server/app.js';
import { policyDetailNotSpecified } from '../../src/server/faq/answer.js';
import { FAQ_CORPUS, FAQ_CORPUS_VERSION, POLICY_CAPABILITIES } from '../../src/server/faq/corpus.js';
import {
  confirmedConditionsAllow,
  entryAppliesToQuestion
} from '../../src/server/chat/candidate-evidence.js';
import { createShadowIntentObserver, type ShadowVerdict } from './policy-intent-shadow.js';
import { buildVerifiedFallbackAnswer } from '../../src/server/policy-intent/rule-intent.js';
import { redactAddressInfo, redactPii } from '../../src/server/guardrails/redact.js';
import { chatErrorResponseSchema, type ChatResponse } from '../../src/shared/chat.js';
import type { QuestionIntent } from '../../src/server/policy-intent/types.js';
import {
  shadowDatasetSchema,
  type ShadowAnswer,
  type ShadowDataset,
  type ShadowResponse,
  type ShadowSample
} from './shadow-contracts.js';
import { formatShadowMarkdown, runShadowComparison } from './shadow-runner.js';
import { readFile } from 'node:fs/promises';

const HOST = 'shadow-eval.shopcare.test';
const ORIGIN = `http://${HOST}`;

/** 两边共用同一检索、候选链路与无 Key 替身；唯一差别是影子开关。 */
export const SHADOW_EVAL_CONFIG = {
  chatMode: 'deepseek' as const,
  retrievalStrategy: 'rrf-rerank' as const,
  policyAnswerChain: 'candidate' as const,
  databasePath: ':memory:'
};

export interface ShadowCliOptions {
  datasetPath: string;
  outputDir: string;
  subset: 'all' | 'dev' | 'test';
  budgetMs: number;
}

export function parseArgs(argv: readonly string[]): ShadowCliOptions {
  const options: ShadowCliOptions = {
    datasetPath: 'scripts/eval/dataset/shadow-v1.json',
    outputDir: 'reports/eval/shadow',
    subset: 'all',
    budgetMs: 200
  };
  for (const arg of argv) {
    if (arg.startsWith('--dataset=')) {
      options.datasetPath = arg.slice('--dataset='.length);
    } else if (arg.startsWith('--out=')) {
      options.outputDir = arg.slice('--out='.length);
    } else if (arg.startsWith('--subset=')) {
      const value = arg.slice('--subset='.length);
      if (value !== 'all' && value !== 'dev' && value !== 'test') {
        throw new Error('--subset 只支持 all、dev 或 test。');
      }
      options.subset = value;
    } else if (arg.startsWith('--budget-ms=')) {
      const value = Number(arg.slice('--budget-ms='.length));
      // 发布预算在规格中冻结为 200 ms，评测入口不能自行放宽。
      if (value !== 200) {
        throw new Error('--budget-ms 冻结为 200，评测脚本不能修改预算。');
      }
      options.budgetMs = value;
    } else {
      throw new Error(`未知评测参数：${arg}`);
    }
  }
  return options;
}

export async function loadShadowDataset(path: string): Promise<ShadowDataset> {
  const raw: unknown = JSON.parse(await readFile(path, 'utf8'));
  const parsed = shadowDatasetSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new Error(`影子题集未通过契约校验：${issues}`);
  }
  return parsed.data;
}

/** HTTP 错误（含 502 upstream_error）统一映射成评测侧可统计的失败。 */
export function shadowResponseFromHttp(statusCode: number, body: unknown): ShadowResponse {
  const parsed = chatErrorResponseSchema.safeParse(body);
  if (parsed.success || statusCode >= 400) {
    return {
      status: 'error',
      message: parsed.success ? `${parsed.data.status}: ${parsed.data.message}` : `HTTP ${statusCode}`
    };
  }
  return body as ChatResponse;
}

/** 条款能力是否覆盖本轮意图的事项、对象与条件。 */
function capabilityAllows(intent: QuestionIntent | undefined, entryId: string): boolean {
  if (!intent || intent.state !== 'resolved') {
    return false;
  }
  return POLICY_CAPABILITIES.some(
    (capability) =>
      capability.clauseId === entryId &&
      capability.topic === intent.topic.value &&
      capability.matter === intent.matter.value &&
      intent.objects.every((object) => capability.objects.includes(object.value)) &&
      capability.requires.every((required) =>
        intent.conditions.some(
          (condition) =>
            condition.value.key === required.key && condition.value.value === required.value
        )
      )
  );
}

/** 替身只从本轮候选中逐字引用，并把实际入模候选交回评测器核对。 */
export function createEvaluationGenerator(onCall: (candidateIds: readonly string[]) => void): DeepSeekGenerator {
  return {
    generate: async ({ candidates }) => {
      const ids = candidates.map((candidate) => candidate.faqId);
      onCall(ids);
      const first = candidates[0];
      if (!first) {
        return { status: 'insufficient_evidence' as const };
      }
      return {
        status: 'answered' as const,
        faqId: first.faqId,
        evidenceQuote: first.excerpt,
        answer: first.excerpt
      };
    }
  };
}

/** 影子生成也走正式链路的出入站脱敏，真实模型接入前先收敛文本。 */
function redactGeneration(generation: DeepSeekGeneration): DeepSeekGeneration {
  if (generation.status !== 'answered') {
    return generation;
  }
  return {
    ...generation,
    answer: redactPii(generation.answer),
    evidenceQuote: redactPii(generation.evidenceQuote)
  };
}

/**
 * 影子侧用本轮保留候选真实调用生成器，再走与线上同一份校验与适用性判据。
 * 这里产出的是实测答复，不根据回退资格或原因码推算。
 */
export async function runShadowSideAnswer(input: {
  question: string;
  verdict?: ShadowVerdict;
  /** frozen 保持旧影子；simplified 只按硬过滤候选和已确认条件核对引用。 */
  profile?: 'frozen' | 'simplified';
  /** 简化影子用回答调用实际收到的保护名单，旧影子沿用 verdict 名单。 */
  protectedCandidateIds?: readonly string[];
  /** 影子不适用时沿用现有链路的实际答复，不再额外调用生成器。 */
  baselineResponse: ShadowResponse;
  generate: DeepSeekGenerator;
  onCall?: (candidateIds: readonly string[]) => void;
}): Promise<{ response: ShadowResponse; modelInputCandidateIds: string[] }> {
  const verdict = input.verdict;
  const simplified = input.profile === 'simplified';
  const insufficient: ShadowResponse = { status: 'insufficient_evidence', message: '证据不足。' };

  // 现有链路已经因上游故障返回错误时，影子侧不能再用替身造出答案掩盖失败。
  if (input.baselineResponse.status === 'error') {
    return { response: input.baselineResponse, modelInputCandidateIds: [] };
  }

  // 冻结影子保留字面范围门禁；简化影子不再因规则未命中而跳过生成：
  // 只要本轮有原问重排保留的候选，就交给模型结合原问与证据判断。
  const simplifiedCandidates = input.protectedCandidateIds ?? verdict?.retainedCandidateIds ?? [];
  if (!verdict || (!simplified && (verdict.status === 'skipped' || verdict.reasonCode === 'out_of_scope'))) {
    return { response: input.baselineResponse, modelInputCandidateIds: [] };
  }
  if (simplified && simplifiedCandidates.length === 0) {
    // 没有任何可交证据时不能凭空调用模型，沿用现有链路答复。
    return { response: input.baselineResponse, modelInputCandidateIds: [] };
  }
  if (verdict.status === 'rejected' || (!simplified && verdict.reasonCode)) {
    return { response: insufficient, modelInputCandidateIds: [] };
  }

  const modelInputCandidateIds = [
    ...(simplified ? simplifiedCandidates : verdict.retainedCandidateIds)
  ];
  input.onCall?.(modelInputCandidateIds);
  const candidates = modelInputCandidateIds
    .map((id) => FAQ_CORPUS.find((entry) => entry.id === id))
    .filter((entry) => !!entry);
  let generation;
  try {
    generation = await input.generate.generate({
      question: redactAddressInfo(redactPii(input.question)),
      candidates: candidates.map((entry) => ({
        faqId: entry.id,
        title: entry.title,
        questionExamples: [...entry.questions],
        excerpt: entry.excerpt
      }))
    });
  } catch {
    // 生成超时或上游异常必须收敛成可统计的失败，不能中断评测。
    return {
      response: { status: 'error', message: '生成超时或失败。' },
      modelInputCandidateIds
    };
  }
  if (
    simplified &&
    generation.status === 'insufficient_evidence' &&
    generation.reason === 'policy_detail_not_specified'
  ) {
    return { response: policyDetailNotSpecified(), modelInputCandidateIds };
  }
  // 冻结旧影子按能力事项与对象核对；简化影子只用规则确认的适用条件，
  // 关键词、标签或无法通判的自由措辞不能单独否决真实引用。
  const allowedEntryIds = candidates
    .filter((entry) =>
      simplified
        ? confirmedConditionsAllow(entry, verdict.plan?.verified)
        : capabilityAllows(verdict.plan?.verified.intent, entry.id) &&
          entryAppliesToQuestion(input.question, entry, FAQ_CORPUS)
    )
    .map((entry) => entry.id);
  const validation = validateGeneration(redactGeneration(generation), candidates, allowedEntryIds);
  if (validation.ok) {
    return {
      response: {
        status: 'answered',
        answer: redactPii(validation.answer),
        source: validation.source,
        mode: 'generated'
      },
      modelInputCandidateIds
    };
  }

  // 生成器拒答或输出不合规时，只有影子判定确认可回退且已绑定能力条款，
  // 才用该条款的确定性结论作答；否则保持证据不足。
  const planIntent = verdict.plan?.verified.intent;
  const capability = POLICY_CAPABILITIES.find((item) => item.clauseId === verdict.capabilityId);
  const fallbackConsistent =
    !!capability &&
    planIntent?.state === 'resolved' &&
    capability.topic === planIntent.topic.value &&
    capability.matter === planIntent.matter.value &&
    !!verdict.capabilityId &&
    verdict.retainedCandidateIds.includes(verdict.capabilityId);
  const fallbackEntry = verdict.fallbackEligible && fallbackConsistent
    ? FAQ_CORPUS.find((entry) => entry.id === verdict.capabilityId)
    : undefined;
  if (!fallbackEntry?.answer) {
    return { response: insufficient, modelInputCandidateIds };
  }
  // 旧影子冻结原行为；简化影子发送前再核对文案是否覆盖所问对象。
  const built = simplified
    ? buildVerifiedFallbackAnswer(fallbackEntry, verdict.plan?.verified)
    : {
        answer: fallbackEntry.answer,
        source: {
          id: fallbackEntry.id,
          title: fallbackEntry.title,
          excerpt: fallbackEntry.excerpt,
          version: FAQ_CORPUS_VERSION
        }
      };
  if (!built) {
    return { response: insufficient, modelInputCandidateIds };
  }
  return {
    response: {
      status: 'answered',
      answer: redactPii(built.answer),
      source: built.source,
      mode: 'fallback'
    },
    modelInputCandidateIds
  };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const dataset = await loadShadowDataset(options.datasetPath);
  let routes: Array<{
    route: Parameters<import('../../src/server/chat/retrieval-route.js').RouteObserver>[0]['route'];
    degraded: boolean;
    requested: Parameters<import('../../src/server/chat/retrieval-route.js').RouteObserver>[0]['requested'];
    candidates: string[];
    retrievalMs: number;
  }> = [];
  let verdicts: ShadowVerdict[] = [];
  let baselineInputs: string[][] = [];
  let shadowHttpInputs: string[][] = [];

  const baselineApp = buildApp({
    config: SHADOW_EVAL_CONFIG,
    generate: createEvaluationGenerator((ids) => baselineInputs.push([...ids])),
    observeRoute: (observation) => {
      routes.push({
        route: observation.route,
        degraded: observation.degraded,
        requested: observation.requested,
        candidates: [...observation.candidates],
        retrievalMs: observation.retrievalMs
      });
    },
    rateLimit: { limit: 100_000, windowMs: 60_000 }
  });
  const shadowApp = buildApp({
    config: SHADOW_EVAL_CONFIG,
    generate: createEvaluationGenerator((ids) => shadowHttpInputs.push([...ids])),
    observeRoute: (observation) => {
      routes.push({
        route: observation.route,
        degraded: observation.degraded,
        requested: observation.requested,
        candidates: [...observation.candidates],
        retrievalMs: observation.retrievalMs
      });
    },
    observePolicyCandidates: createShadowIntentObserver({
      enabled: true,
      observe: (verdict) => verdicts.push(verdict)
    }),
    rateLimit: { limit: 100_000, windowMs: 60_000 }
  });

  const shadowSideGenerator = createEvaluationGenerator(() => undefined);
  try {
    // 首请求包含路由初始化与延迟加载，预热后再计时，两边同样处理。
    for (const app of [baselineApp, shadowApp]) {
      await app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: { host: HOST, origin: ORIGIN },
        payload: { question: dataset.samples[0]!.question }
      });
    }
    routes = [];
    verdicts = [];
    baselineInputs = [];
    shadowHttpInputs = [];
    const comparison = await runShadowComparison({
      dataset,
      subset: options.subset,
      budgetMs: options.budgetMs,
      warmupRequests: 1,
      answer: async (sample: ShadowSample, mode): Promise<ShadowAnswer> => {
        routes = [];
        verdicts = [];
        baselineInputs = [];
        shadowHttpInputs = [];
        const started = performance.now();
        let baselineResponse: ShadowResponse;
        try {
          const response = await (mode === 'baseline' ? baselineApp : shadowApp).inject({
            method: 'POST',
            url: '/api/chat',
            headers: { host: HOST, origin: ORIGIN },
            payload: { question: sample.question }
          });
          baselineResponse = shadowResponseFromHttp(response.statusCode, response.json());
        } catch {
          baselineResponse = { status: 'error', message: 'HTTP 请求失败。' };
        }
        const verdict = verdicts[0];
        const shadowStarted = performance.now();
        let shadowSide: Awaited<ReturnType<typeof runShadowSideAnswer>> | undefined;
        try {
          shadowSide =
            mode === 'shadow'
              ? await runShadowSideAnswer({
                  question: sample.question,
                  verdict,
                  baselineResponse,
                  generate: shadowSideGenerator
                })
              : undefined;
        } catch {
          shadowSide = {
            response: { status: 'error', message: '影子侧生成失败。' },
            modelInputCandidateIds: []
          };
        }
        // 开启影子的请求耗时必须覆盖影子侧生成，不再止于 HTTP 返回。
        const latencyMs = performance.now() - started;
        return {
          response: baselineResponse,
          observation: {
            route: routes[0]?.route ?? 'rrf-rerank',
            degraded: routes[0]?.degraded ?? false,
            requested: routes[0]?.requested ?? 'rrf-rerank',
            candidates: routes[0]?.candidates ?? [],
            retrievalMs: routes[0]?.retrievalMs ?? 0
          },
          ...(mode === 'shadow' ? { shadow: verdict } : {}),
          modelInputCandidateIds: mode === 'baseline' ? baselineInputs[0] ?? [] : shadowHttpInputs[0] ?? [],
          ...(shadowSide
            ? {
                shadowResponse: shadowSide.response,
                shadowModelInputCandidateIds: shadowSide.modelInputCandidateIds,
                shadowGenerationMs: performance.now() - shadowStarted
              }
            : {}),
          latencyMs
        };
      }
    });
    comparison.run.corpusVersion = FAQ_CORPUS_VERSION;
    comparison.run.codeVersion = process.env.GIT_SHA?.trim() || 'local';

    mkdirSync(resolve(options.outputDir), { recursive: true });
    const jsonPath = resolve(options.outputDir, 'shadow-comparison.json');
    const markdownPath = resolve(options.outputDir, 'shadow-comparison.md');
    writeFileSync(jsonPath, `${JSON.stringify(comparison, null, 2)}\n`);
    writeFileSync(markdownPath, `${formatShadowMarkdown(comparison)}\n`);
    process.stdout.write(`${formatShadowMarkdown(comparison)}\n`);
    process.stdout.write(`聚合报告：${jsonPath}\n`);
  } finally {
    await Promise.all([baselineApp.close(), shadowApp.close()]);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`影子评测失败：${message}\n`);
    process.exitCode = 1;
  });
}
