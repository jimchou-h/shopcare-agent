import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { DEEPSEEK_ENDPOINT } from '../../../src/server/deepseek/client.js';
import {
  authorizeExternalPlan,
  createBudgetedFetch,
  ExternalCallAuthorizationError,
  ExternalCallBudget,
  externalPlanDigest,
  type ExternalCallPlan
} from '../external-call-guard.js';
import { loadJudgeReplay } from './judge-replay.js';
import { calibrationOutcome, planReview, scoreReview, type ReviewSet } from './judge-review.js';
import { createRubricJudge, isJudgeModel, RUBRIC_VERSION } from './judge-rubric.js';

const cliSchema = z.object({
  'run-id': z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/),
  set: z.enum(['review','calibration-v1']),
  'judge-model': z.string().refine(isJudgeModel).optional(),
  'approve-digest': z.string().regex(/^[a-f0-9]{64}$/).optional(),
  'confirm-digest': z.string().regex(/^[a-f0-9]{24}$/).optional(),
  'max-calls': z.string().regex(/^[1-9]\d{0,6}$/).optional(),
  'confirm-judge-budget': z.boolean().optional(),
  'confirm-labels': z.boolean().optional()
});
class JudgeError extends Error {}

function parse(argv: string[]) {
  try {
    const { values, tokens } = parseArgs({ args: argv,
tokens: true,
options: {
      'run-id': { type: 'string' },
set: { type: 'string' },
'judge-model': { type: 'string' },
      'approve-digest': { type: 'string' },
      'confirm-digest': { type: 'string' },
      'max-calls': { type: 'string' },
      'confirm-judge-budget': { type: 'boolean' },
'confirm-labels': { type: 'boolean' }
    } });
    if (tokens.length !== Object.keys(values).length) throw new Error();
    return cliSchema.parse(values);
  } catch {
    throw new JudgeError('invalid_judge_arguments');
  }
}

// 采用依据来自本机受控目录里的最近一次校准。重新计算判据，不能只读一个通过标记。
function calibrated(path: string, model: string) {
  try {
    const receipt = z.object({
      model: z.literal(model),
rubric: z.literal(RUBRIC_VERSION),
set: z.literal('calibration-v1'),
      calls: z.literal(28),
rows: z.array(z.object({
        sampleId: z.string(), human: z.boolean(), pass: z.boolean(), calls: z.literal(1)
      })).length(28)
    }).parse(JSON.parse(readFileSync(path,'utf8')));
    return calibrationOutcome(receipt.rows).adopt;
  } catch {
    return false;
  }
}

interface JudgeDeps {
  load?: typeof loadJudgeReplay;
  apiKey?: string;
  fetchImpl?: typeof fetch;
  root?: string;
}

/**
 * 裁判统一外呼计划：预览摘要冻结公开运行、拟议标签、模型与判据，预算单列。
 * 授权确认必须同时给出该计划摘要，改变预算或复核内容后旧确认失效。
 */
export function buildJudgeExternalPlan(input: {
  runId: string;
  set: ReviewSet;
  model: string;
  plan: ReturnType<typeof planReview>;
  maxCalls: number;
}): ExternalCallPlan {
  return {
    entry: 'eval:judge',
    suite: `judge:${input.set}`,
    steps: ['judge'],
    candidates: [input.runId],
    providers: ['deepseek'],
    models: [input.model],
    datasetDigest: input.plan.digest,
    maxCalls: input.maxCalls,
    minRequiredCalls: input.plan.items.length
  };
}

// 静态用量假设仅用于批准前估算，不能当作供应商账单或金额上限。
function estimate(model: string, count: number) {
  let rates: readonly [number, number] | null = null;
  if (model === 'deepseek-v4-pro') rates = [1.32, 3.96];
  else if (['deepseek-flash', 'deepseek-v4-flash'].includes(model)) rates = [0.30, 1.20];
  return {
    pricingChecked: '2026-12-20',
    estimatedUsd: rates ? Number((count * (1500 * rates[0] + 200 * rates[1]) / 1e6).toFixed(6)) : null,
    assumptions: rates ? '按每题输入 1500、输出 200 token，高峰未命中缓存估算，非金额上限'
      : '未指定模型或无对应价格快照，预计费用未知'
  };
}

/** 只允许按已核对的公开运行 ID 复核。预览无凭证依赖，不输出输入正文。 */
export async function runJudge(argv:string[], deps:JudgeDeps = {}) {
  const args = parse(argv);
  const runId = args['run-id'];
  const model = args['judge-model'] ?? '';
  const replay = (deps.load ?? loadJudgeReplay)(runId);
  const plan = planReview(replay,args.set,model,RUBRIC_VERSION);
  const dir = join(deps.root ?? 'reports/eval/promptfoo-judge',model);
  const receipt = join(dir,'latest-calibration.json');
  const calibration = args.set === 'calibration-v1';
  const summary = {
    runId,
set: args.set,
model: model || null,
rubric: RUBRIC_VERSION,
digest: plan.digest,
    generationModel: replay.generationModel,
evidenceSource: replay.evidenceSource,
    total: replay.total,
planned: plan.items.length,
missingIds: plan.missing,
    excluded: replay.excluded,
fields: ['question','answer','context'],
    cost: null,
pricing: 'https://api-docs.deepseek.com/quick_start/pricing/',
    ...estimate(model,plan.items.length),
    note: '费用按实际 token 结算。同系列模型可能有共同偏差。'
  };
  if (!args['confirm-judge-budget']) {
    // 预览若同时给出预算上限，就列出执行所需的统一计划确认摘要，便于人工核对。
    const previewMaxCalls = Number(args['max-calls']);
    const confirmDigest =
      model && plan.ready && Number.isSafeInteger(previewMaxCalls) && previewMaxCalls >= plan.items.length
        ? externalPlanDigest(
            buildJudgeExternalPlan({ runId, set: args.set, model, plan, maxCalls: previewMaxCalls })
          )
        : null;
    return { ...summary,
calls: 0,
preview: true,
confirmDigest,
ready: plan.ready && !!model && (calibration || calibrated(receipt,model)),
      selected: plan.items.map(({ sampleId,human }) => ({ sampleId,proposedLabel: human })) };
  }
  if (!model || !plan.ready) throw new JudgeError('incomplete_judge_plan');
  if (args['approve-digest'] !== plan.digest) throw new JudgeError('preview_digest_required');
  if (calibration && !args['confirm-labels']) throw new JudgeError('confirm_labels_required');
  if (!calibration && !calibrated(receipt,model)) throw new JudgeError('not_calibrated');
  const maxCalls = Number(args['max-calls']);
  if (!Number.isSafeInteger(maxCalls) || maxCalls < plan.items.length) throw new JudgeError('insufficient_budget');
  let authorization: ReturnType<typeof authorizeExternalPlan>;
  try {
    authorization = authorizeExternalPlan(
      buildJudgeExternalPlan({ runId, set: args.set, model, plan, maxCalls }),
      {
        confirmBudget: true,
        ...(args['confirm-digest'] ? { confirmDigest: args['confirm-digest'] } : {})
      }
    );
  } catch (error) {
    if (error instanceof ExternalCallAuthorizationError) {
      throw new JudgeError(`${error.code}: ${error.message}`);
    }
    throw error;
  }
  const apiKey = (deps.apiKey ?? process.env.DEEPSEEK_API_KEY)?.trim();
  if (!apiKey) throw new JudgeError('missing_api_key');
  mkdirSync(dir,{ recursive: true });
  const budget = new ExternalCallBudget(authorization.maxCalls);
  const judgeFetch = createBudgetedFetch({
    budget,
    routes: [{ provider: 'deepseek', model, endpoints: [DEEPSEEK_ENDPOINT] }],
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {})
  });
  const judge = createRubricJudge({
    model,
    apiKey,
    confirmBudget: true,
    maxCalls,
    fetchImpl: judgeFetch
  });
  try {
    const result = await scoreReview(plan, judge);
    const file = join(dir,`${runId}-${randomUUID()}.json`);
    const report = {
      ...summary,
      ...result,
      confirmDigest: authorization.digest,
      createdAt: new Date().toISOString()
    };
    const content = `${JSON.stringify(report,null,2)}\n`;
    writeFileSync(file,content,{ flag: 'wx',mode: 0o600 });
    if (calibration) {
      const temp = `${file}.tmp`;
      writeFileSync(temp,content,{ flag: 'wx',mode: 0o600 });
      renameSync(temp,receipt);
    }
    return { ...report, file, preview: false };
  } finally {
    await judge.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runJudge(process.argv.slice(2)).then((result) => {
    // 逐题排除原因保留在返回值/报告，终端只汇总数量。
    const { excluded,...summary } = result;
    const counts: Record<string,number> = {};
    for (const { reason } of excluded) counts[reason] = (counts[reason] ?? 0) + 1;
    console.log(JSON.stringify({ ...summary,excluded: counts },null,2));
  }).catch((error:unknown) => {
    console.error(error instanceof JudgeError ? error.message : 'judge_run_failed');
    process.exitCode = 1;
  });
}
