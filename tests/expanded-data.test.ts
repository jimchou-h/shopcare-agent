import { expect, it } from 'vitest';
import { validatePublicRows } from '../scripts/eval/promptfoo/expanded-data.js';

it('合法公开样本与错行混合时准确定位全部问题，不泄露题干', () => {
  const policy = (id: string, evidence = 'faq-return-window') => ({
    id,
    category: 'window',
    subset: 'dev',
    kind: 'policy',
    question: `公开题干${id}`,
    expectation: { response: 'answered', evidenceIds: [evidence], keyFacts: ['签收'] }
  });
  const valid = [policy('policy-a'), policy('policy-b')];
  expect(validatePublicRows(valid)).toEqual([]);
  const issues = validatePublicRows([...valid, policy('policy-a'), policy('policy-c', 'unknown')]).join(' ');
  expect(issues).toMatch(/3.*id.*1/);
  expect(issues).toMatch(/4.*evidenceIds/);
  expect(issues).not.toContain('公开题干');
});

it('拒绝非开发子集并保留首个重复来源', () => {
  const row = { id: 'intent-x', subset: 'test', question: 'a' };
  expect(validatePublicRows([row, row, row]).join(' ')).toMatch(/subset.*3.*id.*1/);
});
