import { createHash } from 'node:crypto';

/**
 * 统一外部调用授权与额度账本。
 *
 * 设计约束：
 * - 默认离线；环境中存在凭证本身不构成授权。
 * - 一次授权绑定入口、套件、步骤、候选、供应商、模型、数据摘要与调用上限；
 *   任一计划字段变化都会改变摘要，旧确认不能复用。
 * - 已知最低需求高于额度时在创建客户端或执行索引准备前拒绝。
 * - 额度在真正发出请求的出口占用，失败与超时同样计数；子进程异常无法对账时
 *   停止继续发送，不重置额度。事件只记录稳定原因与序号，不记录凭证或正文。
 */

export type ExternalProvider = 'deepseek' | 'siliconflow';

export interface ExternalCallPlan {
  /** 入口标识，例如 `eval:contextual-compare:real` 或 `suite:security`。 */
  entry: string;
  suite: string;
  /** 执行步骤，按计划顺序保留；顺序影响触顶时停在哪一步。 */
  steps: readonly string[];
  /** 候选按执行顺序保留，不同候选共享同一额度。 */
  candidates: readonly string[];
  providers: readonly ExternalProvider[];
  /** 只登记模型标识，禁止传入凭证或任意自由文本。 */
  models: readonly string[];
  /** 冻结题集/判据的内容摘要（sha256 前 16 位或完整值）。 */
  datasetDigest: string;
  maxCalls: number;
  /** 入口已知的最低计划调用数；计划请求（含索引准备）也计入。 */
  minRequiredCalls: number;
}

export interface ConfirmArgs {
  confirmBudget: boolean;
  confirmDigest?: string;
}

export interface ExternalAuthorization {
  plan: ExternalCallPlan;
  digest: string;
  maxCalls: number;
}

export class ExternalCallAuthorizationError extends Error {
  constructor(
    readonly code:
      | 'confirm_budget_required'
      | 'confirm_digest_required'
      | 'confirm_digest_mismatch'
      | 'budget_invalid'
      | 'budget_insufficient'
      | 'plan_invalid',
    message: string
  ) {
    super(message);
    this.name = 'ExternalCallAuthorizationError';
  }
}

export class ExternalCallBudgetError extends Error {
  constructor(
    readonly code: 'budget_exhausted' | 'budget_halted' | 'unreconciled',
    message: string
  ) {
    super(message);
    this.name = 'ExternalCallBudgetError';
  }
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
    .join(',')}}`;
}

function planForDigest(plan: ExternalCallPlan) {
  return {
    entry: plan.entry,
    suite: plan.suite,
    steps: [...plan.steps],
    candidates: [...plan.candidates],
    providers: [...plan.providers],
    models: [...plan.models],
    datasetDigest: plan.datasetDigest,
    maxCalls: plan.maxCalls
  };
}

/** 计划确认摘要：只由非敏感计划字段派生，可展示给维护者放入 `--confirm-digest`。 */
export function externalPlanDigest(plan: ExternalCallPlan): string {
  return createHash('sha256').update(canonical(planForDigest(plan))).digest('hex').slice(0, 24);
}

/** 从通用命令行参数读取确认字段；未知字段由各入口沿用原有解析拒绝。 */
export function parseConfirmArgs(argv: readonly string[]): ConfirmArgs {
  const confirmBudget = argv.includes('--confirm-budget');
  const digestArgs = argv.filter((arg) => arg.startsWith('--confirm-digest='));
  if (digestArgs.length > 1) {
    throw new ExternalCallAuthorizationError('plan_invalid', '重复指定 --confirm-digest（已脱敏）');
  }
  const confirmDigest = digestArgs[0]?.slice('--confirm-digest='.length);
  if (confirmDigest !== undefined && !/^[0-9a-f]{24}$/.test(confirmDigest)) {
    throw new ExternalCallAuthorizationError('confirm_digest_mismatch', '确认摘要格式无效（已脱敏）');
  }
  return { confirmBudget, ...(confirmDigest ? { confirmDigest } : {}) };
}

function validatePlan(plan: ExternalCallPlan): void {
  if (!plan.entry.trim() || !plan.suite.trim()) {
    throw new ExternalCallAuthorizationError('plan_invalid', '外呼计划缺少入口或套件标识');
  }
  if (plan.steps.length === 0 || plan.candidates.length === 0 || plan.models.length === 0) {
    throw new ExternalCallAuthorizationError('plan_invalid', '外呼计划缺少步骤、候选或模型');
  }
  if (plan.providers.length === 0) {
    throw new ExternalCallAuthorizationError('plan_invalid', '外呼计划缺少供应商');
  }
  const invalidModel = plan.models.some((model) => !/^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,95}$/.test(model));
  const secretLike = plan.models.some((model) => /secret|token|password|bearer|^sk[-_]/i.test(model));
  if (invalidModel || secretLike) {
    throw new ExternalCallAuthorizationError('plan_invalid', '模型标识格式无效（已脱敏）');
  }
  if (!/^[0-9a-f]{12,64}$/.test(plan.datasetDigest)) {
    throw new ExternalCallAuthorizationError('plan_invalid', '数据摘要格式无效（已脱敏）');
  }
  if (!Number.isSafeInteger(plan.maxCalls) || plan.maxCalls < 1) {
    throw new ExternalCallAuthorizationError('budget_invalid', '调用上限必须是正整数');
  }
  if (!Number.isSafeInteger(plan.minRequiredCalls) || plan.minRequiredCalls < 0) {
    throw new ExternalCallAuthorizationError('budget_invalid', '最低计划调用数必须是非负整数');
  }
}

/**
 * 校验并冻结一次外呼授权。调用方必须在创建客户端、读取私有数据或执行索引准备前调用。
 * 错误信息只说明缺失条件或期望摘要，不输出凭证。
 */
export function authorizeExternalPlan(plan: ExternalCallPlan, args: ConfirmArgs): ExternalAuthorization {
  validatePlan(plan);
  const digest = externalPlanDigest(plan);
  if (plan.minRequiredCalls > plan.maxCalls) {
    throw new ExternalCallAuthorizationError(
      'budget_insufficient',
      `预算不足：计划至少需要 ${plan.minRequiredCalls} 次外部调用，当前仅允许 ${plan.maxCalls} 次；未发出任何请求`
    );
  }
  if (!args.confirmBudget) {
    throw new ExternalCallAuthorizationError(
      'confirm_budget_required',
      `请先确认 ${plan.maxCalls} 次外部调用预算，并显式传入 --confirm-budget 与 --confirm-digest=${digest}`
    );
  }
  if (!args.confirmDigest) {
    throw new ExternalCallAuthorizationError(
      'confirm_digest_required',
      `缺少 --confirm-digest=${digest}；已配置凭证不视为授权，未发出任何请求`
    );
  }
  if (args.confirmDigest !== digest) {
    throw new ExternalCallAuthorizationError(
      'confirm_digest_mismatch',
      `确认摘要与当前计划不一致（预算或数据摘要已变更）；请重新核对并改用 --confirm-digest=${digest}`
    );
  }
  return { plan, digest, maxCalls: plan.maxCalls };
}

export type BudgetEventKind = 'reserved' | 'rejected_exhausted' | 'halted' | 'reconciled';

export interface BudgetEvent {
  kind: BudgetEventKind;
  /** 单调序号，仅用于本地排查，不包含调用参数或内容。 */
  seq: number;
  reason?: string;
}

export interface BudgetSnapshot {
  maxCalls: number;
  calls: number;
  remaining: number;
  exhausted: boolean;
  halted: boolean;
  haltReason?: string;
  rejected: number;
  events: BudgetEvent[];
}

/**
 * 一次运行的共享额度账本。所有候选、步骤与重试都在出口处占用同一份额度；
 * 份额只在确认授权后由 `reserve` 占用，失败不返还，避免“成功才计数”。
 */
export class ExternalCallBudget {
  private calls = 0;
  private rejected = 0;
  private halted = false;
  private haltReason: string | undefined;
  private readonly events: BudgetEvent[] = [];

  constructor(readonly maxCalls: number) {
    if (!Number.isSafeInteger(maxCalls) || maxCalls < 0) {
      throw new ExternalCallBudgetError('unreconciled', '额度上限无效');
    }
  }

  private event(kind: BudgetEventKind, reason?: string): void {
    this.events.push({ kind, seq: this.events.length + 1, ...(reason ? { reason } : {}) });
  }

  get remaining(): number {
    return Math.max(0, this.maxCalls - this.calls);
  }

  get exhausted(): boolean {
    return this.remaining === 0;
  }

  get isHalted(): boolean {
    return this.halted;
  }

  /** 在发出请求前占用最后一次额度；成功返回后才允许调用底层传输。 */
  reserve(): number {
    if (this.halted) {
      this.rejected += 1;
      this.event('halted', this.haltReason);
      throw new ExternalCallBudgetError('budget_halted', `额度已停止分配：${this.haltReason ?? 'unreconciled'}`);
    }
    if (this.calls >= this.maxCalls) {
      this.rejected += 1;
      this.event('rejected_exhausted');
      throw new ExternalCallBudgetError('budget_exhausted', '外部调用预算已耗尽，未再发出请求');
    }
    this.calls += 1;
    this.event('reserved');
    return this.calls;
  }

  /** 停止新增请求；已发出的请求仍计入，剩余额度不再重新分配。 */
  halt(reason: string): void {
    if (!this.halted) {
      this.halted = true;
      this.haltReason = reason;
      this.event('halted', reason);
    }
  }

  /**
   * 父进程为隔离子进程串行分配一段额度。分配在启动子进程前立即从父账本扣除，
   * 使并发或后续候选无法重复使用同一份剩余额度；不足时停止分配而不是放宽额度。
   */
  allocateChildCalls(reservation: number): number {
    if (!Number.isSafeInteger(reservation) || reservation < 1) {
      throw new ExternalCallBudgetError('unreconciled', '子进程额度必须为正整数');
    }
    if (this.halted || this.remaining < reservation) {
      this.rejected += 1;
      this.event('rejected_exhausted', 'child_budget_insufficient');
      this.halt('child_budget_insufficient');
      throw new ExternalCallBudgetError('budget_exhausted', '父额度不足，未启动子进程');
    }
    for (let index = 0; index < reservation; index += 1) {
      this.calls += 1;
      this.event('reserved');
    }
    return reservation;
  }

  /**
   * 子进程退出后对账：只有正常退出、报告了实际调用数且不超过已分配额度时才退回未用额度。
   * 异常、超时、缺报告或超报都停止父账本新增请求，保留剩余未执行项，不重新发满额。
   */
  settleChildCalls(reservation: number, outcome: { ok: boolean; reportedCalls?: number }): void {
    const reported = outcome.reportedCalls;
    if (
      !outcome.ok ||
      typeof reported !== 'number' ||
      !Number.isSafeInteger(reported) ||
      reported < 0 ||
      reported > reservation
    ) {
      this.halt('subprocess_unreconciled');
      return;
    }
    const unused = reservation - reported;
    if (unused > 0) this.calls = Math.max(0, this.calls - unused);
    this.event('reconciled');
  }

  snapshot(): BudgetSnapshot {
    return {
      maxCalls: this.maxCalls,
      calls: this.calls,
      remaining: this.remaining,
      exhausted: this.exhausted,
      halted: this.halted,
      ...(this.haltReason ? { haltReason: this.haltReason } : {}),
      rejected: this.rejected,
      events: this.events.map((event) => ({ ...event }))
    };
  }
}

export interface AuthorizedFetchOptions {
  budget: ExternalCallBudget;
  provider: ExternalProvider;
  model: string;
  /** 允许的官方 HTTPS 端点；不在名单内的目的地不发送且不占额度。 */
  endpoints: readonly string[];
  fetchImpl?: typeof fetch;
}

/**
 * 在真实 HTTP 客户端出口套上目的地、模型与共享额度约束。
 * 只有通过全部校验并占用额度后才交给底层 fetch；失败、超时与重试都已计数。
 * 拒绝只抛出稳定码，不回显 URL 查询参数、请求体或鉴权头。
 */
export function createAuthorizedFetch(options: AuthorizedFetchOptions): typeof fetch {
  return createBudgetedFetch({
    budget: options.budget,
    routes: [{ provider: options.provider, model: options.model, endpoints: options.endpoints }],
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {})
  });
}

export interface BudgetRoute {
  provider: ExternalProvider;
  model: string;
  endpoints: readonly string[];
}

export interface BudgetedFetchOptions {
  budget: ExternalCallBudget;
  /** 允许的端点与模型组合；一个入口内多供应商/多模型共用同一额度账本。 */
  routes: readonly BudgetRoute[];
  fetchImpl?: typeof fetch;
}

/**
 * 多个真实客户端共享一个出口账本时的统一 fetch 包装。
 * 先确认目的地、方法与请求模型都落在授权计划的路由表内，再占用额度并发往底层。
 */
export function createBudgetedFetch(options: BudgetedFetchOptions): typeof fetch {
  const underlying = options.fetchImpl ?? fetch;
  return async (input, init) => {
    let raw: string;
    if (typeof input === 'string') {
      raw = input;
    } else if (input instanceof URL) {
      raw = input.href;
    } else {
      raw = input.url;
    }
    const endpointRoutes = options.routes.filter((route) => route.endpoints.includes(raw));
    if (endpointRoutes.length === 0) throw new Error('blocked_destination');
    if (init?.method && init.method !== 'POST') throw new Error('invalid_request');
    let body: unknown;
    try {
      body = JSON.parse(String(init?.body ?? ''));
    } catch {
      throw new Error('invalid_request');
    }
    const model = (body as { model?: unknown } | null)?.model;
    if (!endpointRoutes.some((route) => route.model === model)) {
      throw new Error('model_mismatch');
    }
    options.budget.reserve();
    return underlying(input, init);
  };
}

