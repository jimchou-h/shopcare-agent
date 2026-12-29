import type { ChatResponse } from '../../shared/chat.js';

/** 当前访客在办理中的会话归属，原始令牌已在路由层转换为摘要。 */
export interface FlowSession {
  visitorId: string;
  orderId: string;
}

/**
 * 运行器看到的办理进度最小视图。
 *
 * 业务字段（换货原因、申报、地址等）留在各自用例中解释；运行器只依赖
 * 步骤、交互标识和挂起态信息来推进顺序与校验动作。
 */
export interface FlowProgress {
  visitorId: string;
  orderId: string;
  step: string;
  interactionId: string | null;
  confirmationId: string | null;
  expiresAt: number | null;
  revision?: string;
}

/** 办理进度的持久化能力；由业务仓储适配，运行器不接触具体表结构。 */
export interface FlowProgressStore {
  /** 从当前步骤重新开始，返回新步骤的交互标识。 */
  start: (input: { visitorId: string; orderId: string; now: number }) => string;
  /** 读取当前访客的进度；不存在时返回 null。 */
  find: (visitorId: string) => FlowProgress | null;
  /** 轮换当前步骤的交互标识；没有进度时返回 null。 */
  rotateInteraction: (visitorId: string, now: number, progress: FlowProgress) => string | null;
  /** 只删除办理进度，不影响业务摘要或申请。 */
  clear: (visitorId: string, expected?: FlowProgress) => void;
  /** 撤销未提交的摘要并删除进度，返回是否存在可取消的办理。 */
  cancel: (visitorId: string, now: number, progress: FlowProgress) => boolean;
}

/** 运行器识别的整句命令；confirm 交给业务用例按当前步骤处理。 */
export type FlowIntent = 'start' | 'resume' | 'cancel' | 'confirm' | null;

/** 被本流程认领的结构化动作及其携带的交互标识。 */
export interface FlowActionRef {
  type: string;
  interactionId: string;
  /** 仅挂在待确认摘要上的动作可用；运行器不解释其业务含义。 */
  confirmationId?: string;
}

/** 交给业务用例的运行时上下文；进度已由运行器按访客读取。 */
export interface FlowContext {
  session: FlowSession;
  progress: FlowProgress;
  tokenHash?: string;
  now: number;
  intent: FlowIntent;
}

/**
 * 流程定义：声明步骤、动作映射与业务处理。
 *
 * 运行器只负责会话校验、生命周期分派、动作匹配与挂起恢复，资格判断、
 * 写入与摘要展示都通过这里的回调绑定到注册的业务用例。
 */
export interface FlowDefinition {
  /** 流程标识，便于日志与排查区分。 */
  readonly type: string;
  /** 新办理进入的第一步。 */
  readonly initialStep: string;
  /** 本流程声明的步骤集合。 */
  readonly steps: readonly string[];
  /** 每种结构化动作允许出现的步骤；未列出的动作不认领。 */
  readonly actionSteps: Readonly<Record<string, readonly string[]>>;
  /** 整句文本识别为命令；null 表示不是命令。 */
  detectIntent: (question: string) => FlowIntent;
  /** 认领结构化动作并返回交互标识；null 表示不属于本流程。 */
  claimAction: (action: unknown) => FlowActionRef | null;
  /** 当前步骤是否处于等待外部确认的挂起态。 */
  isSuspended: (step: string) => boolean;
  /**
   * 挂起态是否允许某类动作继续处理；默认全部挡住，只有业务显式声明的
   * 撤销类动作可以穿过挂起检查，运行器仍按下面的动作匹配规则校验标识。
   */
  allowsActionWhileSuspended?: (type: string) => boolean;
  /**
   * 自定义动作与当前进度的匹配规则；缺省按允许步骤与交互标识比较。
   * 摘要上的动作以确认标识绑定，由业务定义自行声明，运行器不认识业务字段。
   */
  matchesAction?: (ref: FlowActionRef, progress: FlowProgress) => boolean | undefined;
  /** 文本应交给查单或政策问答，而不是推进本流程。 */
  yieldsToOtherCapability: (question: string) => boolean;
  /** 办理中的补问与其他补问流程冲突，需要提示先结束当前办理。 */
  isConflictingQuery: (question: string) => boolean;
  /** 已完成的业务回执；有回执时不再推进办理。intent 供业务区分发起、恢复等路径。 */
  findCompleted: (session: FlowSession, intent: FlowIntent) => ChatResponse | null;
  /** 发起办理后的首步响应。 */
  onStart: (ctx: FlowContext) => ChatResponse;
  /** 恢复时可重新展示的结果（如摘要）；null 表示按当前步骤重问。 */
  resumeResponse: (ctx: FlowContext) => ChatResponse | null;
  /** 取消办理的响应。 */
  onCancel: (ctx: FlowContext) => ChatResponse;
  /** 交互标识或步骤不匹配时重问当前步骤。 */
  reprompt: (ctx: FlowContext) => ChatResponse;
  /** 动作匹配后交给业务处理。 */
  onAction: (action: unknown, ctx: FlowContext) => ChatResponse;
  /** 普通文本按当前步骤处理。 */
  onText: (question: string, ctx: FlowContext) => ChatResponse;
  /** 各生命周期的统一提示文案。 */
  readonly messages: {
    sessionRequired: () => ChatResponse;
    noActiveFlow: () => ChatResponse;
    conflict: () => ChatResponse;
    confirmHint: () => ChatResponse;
  };
}

export interface RunFlowDeps {
  store: FlowProgressStore;
  tokenHash?: string;
  now: number;
  findSession: () => FlowSession | null;
}

export interface RunFlowInput {
  question?: string;
  action?: unknown;
  /** 路由校验过的生命周期操作，例如无需旧交互标识的开始入口。 */
  intent?: Exclude<FlowIntent, null>;
}

function context(
  session: FlowSession,
  progress: FlowProgress,
  deps: RunFlowDeps,
  intent: FlowIntent
): FlowContext {
  return {
    session,
    progress,
    tokenHash: deps.tokenHash,
    now: deps.now,
    intent
  };
}

/**
 * 用同一套生命周期执行已注册的客服流程。
 *
 * 返回 null 表示本轮输入与本流程无关，路由应继续交给查单或问答。
 * 运行器不读取文本之外的外部输入，也不执行任何业务写入：写入只发生在
 * 业务用例的 onAction / onText 回调，或进度存储的生命周期方法中。
 */
export function runFlow(
  input: RunFlowInput,
  deps: RunFlowDeps,
  definition: FlowDefinition
): ChatResponse | null {
  // 会话识别：findSession 只返回当前访客的有效会话，缺失时多数分支会引导先领取订单。
  const session = deps.findSession();

  // 结构化动作不看文本：先由流程认领动作类型，再用当前步骤与交互标识判定是否推进。
  if (input.action !== undefined) {
    // 动作认领：claimAction 判断按钮属于哪条流程并取出交互标识；不属于本流程就返回 null 让给别的流程。
    const ref = definition.claimAction(input.action);
    if (!ref) {
      return null;
    }
    // 无会话时按钮无从校验归属，提示先领取订单。
    if (!session) {
      return definition.messages.sessionRequired();
    }

    // 已完成：有业务回执时清掉遗留进度并直接返回回执，不重复办理。
    const observed = deps.store.find(session.visitorId);
    const completed = definition.findCompleted(session, null);
    if (completed) {
      deps.store.clear(session.visitorId, observed ?? undefined);
      return completed;
    }

    // 读进度：按访客取出当前步骤；没有进度说明按钮来路不明。
    if (!observed) {
      return definition.messages.noActiveFlow();
    }

    const ctx = context(session, observed, deps, null);
    // 挂起步骤只展示可恢复的结果；业务显式允许的撤销动作可以重新核对并退回。
    if (
      definition.isSuspended(observed.step) &&
      !definition.allowsActionWhileSuspended?.(ref.type)
    ) {
      return definition.resumeResponse(ctx) ?? definition.messages.confirmHint();
    }

    // 动作匹配：类型必须允许在当前步骤出现，默认用交互标识校验本轮按钮。
    // 不匹配就只重问当前步骤，不推进、不写入，防止旧按钮或乱序点击改错数据。
    const allowedSteps = definition.actionSteps[ref.type] ?? [];
    const matches = definition.matchesAction?.(ref, observed) ?? (
      allowedSteps.includes(observed.step) && observed.interactionId === ref.interactionId
    );
    if (!matches) {
      return definition.reprompt(ctx);
    }
    // 匹配才交给业务回调，写入只发生在业务用例里。
    return definition.onAction(input.action, ctx);
  }

  // 文本为空且没有动作：本流程无事可做，交回路由。
  const question = input.question ?? '';
  if (!question && !input.intent) {
    return null;
  }

  // 命令识别：只有整句命令才算开始/恢复/取消/确认，普通文本留给当前步骤处理。
  const intent = input.intent ?? definition.detectIntent(question);

  // 发起办理：有会话且未完成时建新进度，从首步开始。
  if (intent === 'start') {
    if (!session) {
      return definition.messages.sessionRequired();
    }
    const completed = definition.findCompleted(session, intent);
    if (completed) {
      return completed;
    }

    // 建进度：store.start 落库并返回新步骤的交互标识，供下一步按钮携带。
    const interactionId = deps.store.start({
      visitorId: session.visitorId,
      orderId: session.orderId,
      now: deps.now
    });
    if (!interactionId) return definition.messages.conflict();
    const fresh: FlowProgress = {
      visitorId: session.visitorId,
      orderId: session.orderId,
      step: definition.initialStep,
      interactionId,
      confirmationId: null,
      expiresAt: null
    };
    // 首步的文案和选项由业务定义决定。
    return definition.onStart(context(session, fresh, deps, intent));
  }

  // 恢复/取消：都要求已有进行中的进度；已完成时同样先返回回执。
  if (intent === 'resume' || intent === 'cancel') {
    if (!session) {
      return definition.messages.sessionRequired();
    }
    const progress = deps.store.find(session.visitorId);
    const completed = definition.findCompleted(session, intent);
    if (completed) {
      deps.store.clear(session.visitorId, progress ?? undefined);
      return completed;
    }

    if (!progress) {
      return definition.messages.noActiveFlow();
    }

    const ctx = context(session, progress, deps, intent);
    // 取消：store.cancel 撤销未提交的摘要并删除进度，业务只负责回执文案。
    if (intent === 'cancel') {
      if (deps.store.cancel(session.visitorId, deps.now, progress)) return definition.onCancel(ctx);
      const current = deps.store.find(session.visitorId);
      return current ? definition.reprompt(context(session, current, deps, intent)) : definition.messages.noActiveFlow();
    }

    // 恢复：能重新展示的结果（如摘要）优先展示，不再重复问当前步骤。
    const resumed = definition.resumeResponse(ctx);
    if (resumed) {
      return resumed;
    }
    // 恢复步骤时轮换交互标识，刷新前留在页面上的旧按钮随之失效。
    const rotated = deps.store.rotateInteraction(session.visitorId, deps.now, progress);
    const current = rotated ? { ...progress, interactionId: rotated } : deps.store.find(session.visitorId);
    return current ? definition.reprompt(context(session, current, deps, intent)) : definition.messages.noActiveFlow();
  }

  // 普通文本没有会话：只有确认命令需要提示领取，其它交回路由（可能是政策问题）。
  if (!session) {
    return intent === 'confirm' ? definition.messages.sessionRequired() : null;
  }

  // 没有进行中的进度：本流程不认领这轮输入，交回查单或问答。
  const progress = deps.store.find(session.visitorId);
  if (!progress) {
    return null;
  }

  const ctx = context(session, progress, deps, intent);
  // 补问冲突：办理中又发起缺单号的查单时提示先结束当前办理，避免两个补问争抢下一轮输入。
  if (definition.isConflictingQuery(question)) {
    return definition.messages.conflict();
  }
  // 让路：政策等其它能力的问题返回 null，由路由继续分发；进度不动，下轮接着办。
  if (definition.yieldsToOtherCapability(question)) {
    return null;
  }
  // 普通文本：交给业务按当前步骤解析，例如记录原因或申报。
  return definition.onText(question, ctx);
}
