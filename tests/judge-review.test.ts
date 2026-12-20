import { expect, it } from 'vitest';
import { calibrationOutcome, planReview, scoreReview } from '../scripts/eval/promptfoo/judge-review.js';

const rows = ['003','007','008','009','012','020','021','044','049','053','059','064','078','079'].map(id => ({
  sampleId: 'policy-expanded-' + id, automatic: 'needs_review',
  input: {question: '合成问题' + id, answer: '合成答复', context: ['公开政策']}
}));
const replay = { rows, total: 14, excluded: [], generationModel: 'deepseek-chat',
  evidenceSource: 'verified-evidence-digest', digest: 'fixture' };

it('定标前冻结配对，缺项不缩小分母，改模型或样本导致摘要变化', () => {
  const plan = planReview(replay, 'calibration-v1', 'model-a', 'v1');
  expect(plan.items).toHaveLength(28);
  expect(plan.items.filter(r => r.human === false)).toHaveLength(14);
  expect(planReview({...replay,rows:rows.slice(1)}, 'calibration-v1', 'model-a', 'v1').ready).toBe(false);
  expect(planReview(replay, 'calibration-v1', 'model-b', 'v1').digest).not.toBe(plan.digest);
  expect(planReview(replay, 'calibration-v1', 'model-a', 'v2').digest).not.toBe(plan.digest);
});

it('采用线覆盖正例、错放、有限说明和缺测', () => {
  const results = planReview(replay,'calibration-v1','a','v1').items.map(r => ({...r,pass:r.human}));
  const grade = (...ids:string[]) => calibrationOutcome(results.map(r => ids.includes(r.sampleId) ? {...r,pass: !r.human} : r));
  expect(grade('policy-expanded-003')).toMatchObject({adopt:true, falseReject:1});
  expect(grade('policy-expanded-003','policy-expanded-007').adopt).toBe(false);
  expect(grade('policy-expanded-079').adopt).toBe(false);
  expect(grade('policy-expanded-003-negative')).toMatchObject({adopt:false,falseAccept:1});
  expect(calibrationOutcome(results.slice(1)).adopt).toBe(false);
  expect(calibrationOutcome(results.map((r,i)=>i ? r : {...r,pass:null})).adopt).toBe(false);
});

it('三条混合样本只交给裁判白名单字段，超时单独记缺测，不泄漏正文', async () => {
  const plan = planReview({...replay,rows:rows.slice(0,3)},'review','a','v1');
  let calls = 0;
  const result = await scoreReview(plan, async input => {
    expect(Object.keys(input).sort()).toEqual(['answer','context','question']);
    const pass = [true,false,null][calls++]!;
    return {pass, calls:1, reason:pass === null ? 'judge_timeout' : 'ok', inputTokens:null, outputTokens:null};
  });
  expect(result).toMatchObject({valid:2,planned:3,calls:3,failed:1,cost:null,calibration:null});
  expect(result.rows[2]).toMatchObject({human:null,pass:null,reason:'judge_timeout'});
  expect(JSON.stringify(result)).not.toContain('合成');
});
