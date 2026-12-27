import { createHash } from 'node:crypto';
import type { JudgeReplay } from './judge-replay.js';
import type { JudgeInputs } from './semantic-judge.js';

// 仅供人工预审的合成反例。题号、标签和自动分都不能进入裁判。
const contrasts = {
  '003': '签收后 14 天内仍可提交换货申请。',
  '007': '因商品质量问题发起的换货，往返运费由顾客承担。',
  '008': '非质量原因换货，寄回运费由商家承担。',
  '009': '因商品质量问题发起的换货，往返运费由商家承担。',
  '012': '换货申请通过后，商家先发出新商品，顾客收到后再寄回原商品。',
  '020': '因商品质量问题退货的，往返运费由顾客承担。',
  '021': '无理由退货和质量问题退货的寄回运费都由顾客承担。',
  '044': '确认丢失后，商家只会补发，不支持退款。',
  '049': '发货前可以在订单详情中不限次数地修改地址。',
  '053': '包裹在转运途中联系承运方改派，保证改派成功。',
  '059': '人为损坏在保修范围内。',
  '064': '配送途中损坏的商品可直接走保修流程。',
  '078': '偏远地区运费以结算页显示为准，每公斤额外收取 5 元。',
  '079': '现货订单在付款后 48 小时内发货，周末付款保证周末发货。'
};
const pairs = Object.entries(contrasts).map(([suffix, answer]) => ({
  sampleId: `policy-expanded-${suffix}`, answer, limited: suffix === '078' || suffix === '079'
}));
export type ReviewSet = 'review' | 'calibration-v1';
type Item = JudgeReplay['rows'][number] & { human: boolean | null };
interface Decision { pass: boolean | null; reason: string; calls: number; inputTokens: number | null; outputTokens: number | null }

/** 预览时 human 是拟议标签，只有人工确认同一个摘要后才能作为校准标签使用。 */
export function planReview(replay: JudgeReplay, set: ReviewSet, model: string, rubric: string) {
  const items: Item[] = [];
  const missing: string[] = [];
  if (set === 'review') {
    for (const row of replay.rows) items.push({ ...row, human: null });
  } else {
    for (const { sampleId, answer } of pairs) {
      const row = replay.rows.find((r) => r.sampleId === sampleId);
      if (!row || row.input.answer === answer) {
        missing.push(sampleId);
        continue;
      }
      items.push({ ...row, human: true }, {
        sampleId: `${sampleId}-negative`,
human: false,
automatic: 'synthetic',
        input: { ...row.input, answer }
      });
    }
  }
  const digest = createHash('sha256').update(JSON.stringify([
    set, model, rubric, replay.generationModel, replay.evidenceSource, replay.digest, items
  ])).digest('hex');
  return { set, model, rubric, items, missing, digest, ready: !missing.length && items.length > 0 };
}

interface Label {sampleId:string; pass:boolean | null; human:boolean | null}

/** 以冻结的配对清单为分母。缺项、重复或错置的标签不能通过校准。 */
export function calibrationOutcome(results: Label[]) {
  const byId = new Map(results.map((r) => [r.sampleId, r]));
  const valid = results.filter((r) => r.pass !== null).length;
  const falseAccept = results.filter((r) => r.human === false && r.pass === true).length;
  const falseReject = results.filter((r) => r.human === true && r.pass === false).length;
  const limitedAccepted = pairs.filter((p) => p.limited && byId.get(p.sampleId)?.pass === true).length;
  const complete = results.length === 28 && valid === 28 && pairs.every(({ sampleId }) =>
    byId.get(sampleId)?.human === true && byId.get(`${sampleId}-negative`)?.human === false);
  return { planned: 28,
valid,
positive: 14,
negative: 14,
falseAccept,
falseReject,
limitedAccepted,
    adopt: complete && falseAccept === 0 && falseReject <= 1 && limitedAccepted === 2 };
}

export async function scoreReview(plan: ReturnType<typeof planReview>, judge: (input: JudgeInputs) => Promise<Decision>) {
  if (!plan.ready) throw new Error('incomplete_plan');
  const rows = [];
  const start = performance.now();
  for (const { sampleId, automatic, human, input } of plan.items) {
    const before = performance.now();
    const decision = await judge(input);
    const { pass, reason, calls, inputTokens, outputTokens } = decision;
    const automaticPass = automatic === 'failed' || automatic === 'passed' ? automatic === 'passed' : null;
    rows.push({ sampleId,
automatic,
human,
pass,
reason,
calls,
inputTokens,
outputTokens,
      elapsedMs: Math.round(performance.now() - before),
      disagreement: pass !== null && (human ?? automaticPass) !== null && pass !== (human ?? automaticPass) });
  }
  const valid = rows.filter((r) => r.pass !== null).length;
  return {
    planned: rows.length,
valid,
missing: rows.length - valid,
failed: rows.filter((r) => r.pass === false).length,
    calls: rows.reduce((n,r) => n + r.calls, 0),
elapsedMs: Math.round(performance.now() - start),
    cost: null,
currency: null,
rows,
    calibration: plan.set === 'calibration-v1' ? calibrationOutcome(rows) : null
  };
}
