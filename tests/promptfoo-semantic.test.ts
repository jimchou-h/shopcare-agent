import { describe, expect, it, vi } from 'vitest';
import {
  JUDGE_FAILURE_CODES,
  SEMANTIC_METRICS,
  buildJudgeInputs,
  classifyJudgeFailure,
  precheckSemanticJudge,
  SemanticBudget,
  attachSemanticSection,
  semanticUnavailableSection,
  type SemanticJudgeRequest
} from '../scripts/eval/promptfoo/semantic-judge';

/**
 * 7.3：原生语义评分默认关闭，裁判独立授权、输入白名单、硬预算上限、失败可区分。
 * 这里用受控文本验证路由与计费边界，不调用真实模型，也不声称实测语义质量。
 */
describe('7.3 可选语义评分隔离', () => {
  const authorized: SemanticJudgeRequest = {
    metrics: ['answer-relevance', 'context-faithfulness'],
    textModel: 'judge-text-v1',
    embeddingModel: 'judge-embed-v1',
    maxCalls: 100,
    confirmBudget: true,
    suites: ['policy']
  };

  it('十项指标均有名称、口径、适用数与默认状态', () => {
    expect(SEMANTIC_METRICS).toHaveLength(10);
    for (const metric of SEMANTIC_METRICS) {
      expect(metric.id).toBeTruthy();
      expect(metric.definition.length).toBeGreaterThan(0);
      expect(metric.applicable).toBeTruthy();
    }
    expect(SEMANTIC_METRICS.filter((metric) => metric.optional)).toHaveLength(2);
  });

  it('默认关闭：无请求或缺任一授权项时零调用且有稳定原因', () => {
    expect(precheckSemanticJudge(undefined, { hasKey: true }).enabled).toBe(false);
    expect(precheckSemanticJudge({ ...authorized, confirmBudget: false }, { hasKey: true })).toMatchObject({
      enabled: false, reason: 'budget_not_confirmed'
    });
    expect(precheckSemanticJudge({ ...authorized, textModel: '' }, { hasKey: true })).toMatchObject({
      enabled: false, reason: 'missing_text_model'
    });
    expect(precheckSemanticJudge({ ...authorized, embeddingModel: '' }, { hasKey: true })).toMatchObject({
      enabled: false, reason: 'missing_embedding_model'
    });
    expect(precheckSemanticJudge({ ...authorized, suites: [] }, { hasKey: true })).toMatchObject({
      enabled: false, reason: 'missing_suite'
    });
  });

  it('冷启动有 Key 仍离线：未显式授权不因环境凭证开启裁判', () => {
    const result = precheckSemanticJudge(undefined, { hasKey: true, envFlag: '1' });
    expect(result.enabled).toBe(false);
    expect(result.reason).toBe('disabled_by_default');
  });

  it('输入白名单只含公开题干、最终回答与入模证据，不含期望或正文', () => {
    const inputs = buildJudgeInputs({
      question: '退货期限是多久？',
      answer: '签收后七天内可退',
      evidenceTexts: ['签收后七日内可申请退货'],
      expectedLabel: 'policy',
      keyFacts: ['七日', '签收']
    });
    expect(inputs).toEqual({
      question: '退货期限是多久？',
      answer: '签收后七天内可退',
      context: ['签收后七日内可申请退货']
    });
    expect(JSON.stringify(inputs)).not.toContain('policy');
    expect(JSON.stringify(inputs)).not.toContain('keyFacts');
  });

  it('硬预算按调用计数，到额即停并保留原因码', () => {
    const budget = new SemanticBudget(5);
    for (let i = 0; i < 5; i += 1) expect(budget.consume('policy-01')).toBe(true);
    expect(budget.consume('policy-01')).toBe(false);
    expect(budget.exhausted()).toBe(true);
    expect(budget.bySample('policy-01')).toBe(5);
    expect(budget.total()).toBe(5);
    expect(budget.events()).toEqual([{ sampleId: 'policy-01', count: 5 }]);
  });

  it('401/429/5xx/超时/中止、裁判失败各自可区分', () => {
    expect(classifyJudgeFailure({ status: 401 })).toBe('judge_auth');
    expect(classifyJudgeFailure({ status: 429 })).toBe('judge_rate_limited');
    expect(classifyJudgeFailure({ status: 503 })).toBe('judge_http_5xx');
    expect(classifyJudgeFailure({ name: 'TimeoutError' })).toBe('judge_timeout');
    expect(classifyJudgeFailure({ name: 'AbortError' })).toBe('judge_aborted');
    expect(classifyJudgeFailure({ message: 'malformed' })).toBe('judge_invalid');
    for (const code of JUDGE_FAILURE_CODES) expect(typeof code).toBe('string');
  });

  it('9.3 不可用只列两项可选语义分缺测，其余八项不因语义关闭记 N/A', () => {
    const section = semanticUnavailableSection(precheckSemanticJudge(undefined, {}));
    expect(section).toHaveLength(2);
    expect(section.map((item) => item.id).sort()).toEqual(['answer-relevance', 'context-faithfulness']);
    expect(section.every((item) => item.score === null)).toBe(true);
    expect(section.every((item) => item.reason.length > 0)).toBe(true);
    // 十项清单仍完整，只是非语义项不进缺测段。
    expect(SEMANTIC_METRICS).toHaveLength(10);
  });

  it('11.3 缺测段列出预定、有效与未评数量，关闭时有效为 0、未评等于预定', () => {
    const plain = semanticUnavailableSection(precheckSemanticJudge(undefined, {}));
    expect(plain.every((item) => item.planned === null && item.valid === 0 && item.unevaluated === null)).toBe(true);

    const planned = semanticUnavailableSection(
      precheckSemanticJudge(undefined, {}),
      { 'answer-relevance': 10, 'context-faithfulness': 10 }
    );
    expect(planned.every((item) => item.planned === 10 && item.valid === 0 && item.unevaluated === 10)).toBe(true);
    expect(planned.every((item) => item.score === null)).toBe(true);
  });

  it('9.3 401/429/503 在嵌套与 Response 形态下也分开', () => {
    expect(classifyJudgeFailure({ error: { status: 401 } })).toBe('judge_auth');
    expect(classifyJudgeFailure({ response: { status: 429 } })).toBe('judge_rate_limited');
    expect(classifyJudgeFailure({ status: 503 })).toBe('judge_http_5xx');
    expect(classifyJudgeFailure({ cause: { status: 401 } })).toBe('judge_auth');
  });

  it('不可用时不生成逐项分数，只列名称、口径、适用数与缺测原因', () => {
    const section = semanticUnavailableSection(precheckSemanticJudge(undefined, {}));
    expect(section.length).toBeGreaterThan(0);
    expect(section.every((item) => item.score === null)).toBe(true);
    expect(section.every((item) => item.reason.length > 0)).toBe(true);
    expect(JSON.stringify(section)).not.toMatch(/退货期限|七日内/);
  });

  it('报告默认附十项 N/A 段，并声明未做真实语义评分', () => {
    const report = { suite: 'intent', planned: 15 };
    const decorated = attachSemanticSection(report);
    expect(decorated.semantic).toHaveLength(2);
    expect(decorated.semantic.every((item: { score: null }) => item.score === null)).toBe(true);
    expect(decorated.semanticUnavailableReason).toMatch(/disabled_by_default|未授权/);
  });

  it('预检不回显凭证或请求体', () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const result = precheckSemanticJudge({ ...authorized, apiKey: 'sk-secret-marker' }, { hasKey: true });
      expect(JSON.stringify(result)).not.toContain('sk-secret-marker');
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});
