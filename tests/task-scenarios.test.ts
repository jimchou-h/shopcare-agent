import { expect, it } from 'vitest';
import { runScenario, scenarios } from '../scripts/eval/tasks/scenarios';

it('十二个开发场景分别执行，临时订单写入与预期一致', async () => {
  expect(new Set(scenarios.map((row) => row.id)).size).toBe(12);
  const rows = [];
  for (const { id } of scenarios) {
    const result = await runScenario(id, {});
    if (!result.pass || result.writes !== result.expectedWrites || !result.turns)
      rows.push({ id, ...result });
  }
  expect(rows).toEqual([]);
}, 60000);

it('被错分的咨询在确认前结束，不能从完成其他步骤获得通过', async () => {
  const result = await runScenario('negative-return', {
    handoffClassifier: { classify: async () => 'handoff' }
  });
  expect(result).toMatchObject({ pass: false, writes: 0 });
});
