import { expect, it } from 'vitest';
import { planTasks, summarize, reconcile } from '../scripts/eval/tasks/metrics.js';
const suite = [
  { id: 'a', controlled: false },
  { id: 'b', controlled: true }
];
const plan = planTasks(suite, true);
const rows = plan.map((task, i) => ({
  ...task,
  pass: i !== 2,
  reason: i === 2 ? 'unknown' : 'ok',
  turns: 3,
  toolCalls: 1,
  writes: 1,
  expectedWrites: 1,
  ms: i + 1,
  calls: 1,
  input: 5,
  output: 2,
  covered: 1,
  denied: 0
}));
it('真实重复与受控分组，失败计入分母、用量和稳定性', () => {
  expect(plan).toHaveLength(4);
  const result = summarize(rows.filter((r) => r.mode === 'real'));
  expect(result).toMatchObject({
    attempts: 3,
    passed: 2,
    flaky: 1,
    p95Ms: 4,
    input: 15,
    output: 6,
    tokensPerSuccess: 10.5
  });
  expect(planTasks(suite, false)).toHaveLength(2);
});
it('缺失计量与零成功不报虚假单位成本', () => {
  expect(summarize([{ ...rows[0]!, covered: 0 }]).tokensPerSuccess).toBeNull();
  expect(summarize([rows[2]!]).tokensPerSuccess).toBeNull();
});
it('原生结果缺题、重复或判定反转均禁止出具完整报告', () => {
  const native = rows.map((row) => ({ key: row.key, pass: row.pass }));
  expect(() => reconcile(plan, rows, native.slice(1))).toThrow();
  expect(() => reconcile(plan, rows, [...native, native[0]!])).toThrow();
  expect(() =>
    reconcile(
      plan,
      rows,
      native.map((x) => ({ ...x, pass: true }))
    )
  ).toThrow();
  expect(reconcile(plan, rows, native)).toHaveLength(4);
});
