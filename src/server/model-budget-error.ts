/** 本地预算在提交供应商请求前拒绝。调用端据此记录零出站，保留原业务错误契约。 */
export class ModelBudgetExhaustedError extends Error {
  readonly code = 'model_budget_exhausted';

  constructor() {
    super('model_budget_exhausted');
    this.name = 'ModelBudgetExhaustedError';
  }
}
