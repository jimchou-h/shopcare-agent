import { describe, expect, it, vi } from 'vitest';
import type { ChatResponse } from '../src/shared/chat';
import {
  runFlow,
  type FlowActionRef,
  type FlowDefinition,
  type FlowProgress,
  type FlowProgressStore,
  type FlowSession
} from '../src/server/flows/runner';

const SESSION: FlowSession = { visitorId: 'visitor_1', orderId: 'SC-000000000001' };

function notice(message: string): ChatResponse {
  return { status: 'exchange_flow', outcome: 'notice', message };
}

function makeProgress(overrides: Partial<FlowProgress> = {}): FlowProgress {
  return {
    visitorId: SESSION.visitorId,
    orderId: SESSION.orderId,
    step: 'first',
    interactionId: 'int-1',
    confirmationId: null,
    expiresAt: null,
    ...overrides
  };
}

function makeStore(current: FlowProgress | null = null) {
  return {
    find: vi.fn(() => current),
    start: vi.fn(() => 'int-start'),
    rotateInteraction: vi.fn(() => 'int-rotated'),
    clear: vi.fn(),
    cancel: vi.fn(() => true)
  };
}

type TestStore = ReturnType<typeof makeStore>;

function makeDefinition(overrides: Partial<FlowDefinition> = {}): FlowDefinition {
  return {
    type: 'test',
    initialStep: 'first',
    steps: ['first', 'second', 'confirmation'],
    actionSteps: { choose: ['first'] },
    detectIntent: () => null,
    claimAction: () => null,
    isSuspended: () => false,
    yieldsToOtherCapability: () => false,
    isConflictingQuery: () => false,
    findCompleted: () => null,
    onStart: () => notice('started'),
    resumeResponse: () => null,
    onCancel: () => notice('cancelled'),
    reprompt: () => notice('reprompt'),
    onAction: () => notice('acted'),
    onText: () => notice('text'),
    messages: {
      sessionRequired: () => notice('session'),
      noActiveFlow: () => notice('none'),
      conflict: () => notice('conflict'),
      confirmHint: () => notice('hint')
    },
    ...overrides
  };
}

function makeDeps(currentStore: TestStore, session: FlowSession | null = SESSION) {
  return {
    store: currentStore as FlowProgressStore,
    tokenHash: 'hash',
    now: 1000,
    findSession: () => session
  };
}

describe('通用客服流程运行器', () => {
  it('无会话时发起办理只给会话提示，不写进度', () => {
    const currentStore = makeStore();
    const definition = makeDefinition({
      detectIntent: (question) => (question === '开始' ? 'start' : null)
    });

    const result = runFlow(
      { question: '开始' },
      makeDeps(currentStore, null),
      definition
    );

    expect(result).toMatchObject({ outcome: 'notice', message: 'session' });
    expect(currentStore.start).not.toHaveBeenCalled();
  });

  it('有会话时发起办理写入当前访客进度并返回第一步', () => {
    const currentStore = makeStore();
    const onStart = vi.fn(() => notice('started'));
    const definition = makeDefinition({
      detectIntent: (question) => (question === '开始' ? 'start' : null),
      onStart
    });

    const result = runFlow({ question: '开始' }, makeDeps(currentStore), definition);

    expect(result).toMatchObject({ message: 'started' });
    expect(currentStore.start).toHaveBeenCalledWith({
      visitorId: SESSION.visitorId,
      orderId: SESSION.orderId,
      now: 1000
    });
    expect(onStart).toHaveBeenCalledOnce();
  });

  it('恢复时若业务给出可展示结果则直接返回，不轮换交互标识', () => {
    const currentStore = makeStore(makeProgress({ step: 'confirmation' }));
    const resumeResponse = vi.fn(() => notice('summary'));
    const definition = makeDefinition({
      detectIntent: (question) => (question === '恢复' ? 'resume' : null),
      resumeResponse
    });

    const result = runFlow({ question: '恢复' }, makeDeps(currentStore), definition);

    expect(result).toMatchObject({ message: 'summary' });
    expect(currentStore.rotateInteraction).not.toHaveBeenCalled();
  });

  it('恢复时没有可展示结果则轮换交互标识并重问当前步骤', () => {
    const progress = makeProgress({ step: 'second', interactionId: 'old', revision: 'original-revision' });
    const currentStore = makeStore(progress);
    const reprompt = vi.fn(() => notice('reprompt'));
    const definition = makeDefinition({
      detectIntent: (question) => (question === '恢复' ? 'resume' : null),
      reprompt
    });

    const result = runFlow({ question: '恢复' }, makeDeps(currentStore), definition);

    expect(result).toMatchObject({ message: 'reprompt' });
    expect(currentStore.rotateInteraction).toHaveBeenCalledWith(SESSION.visitorId, 1000, progress);
    expect(reprompt).toHaveBeenCalledWith(
      expect.objectContaining({
        progress: expect.objectContaining({ interactionId: 'int-rotated' })
      })
    );
  });

  it('恢复或取消但没有进行中的办理时给出统一提示', () => {
    const currentStore = makeStore(null);
    const definition = makeDefinition({
      detectIntent: (question) => {
        if (question === '恢复') return 'resume';
        return question === '取消' ? 'cancel' : null;
      }
    });

    expect(runFlow({ question: '恢复' }, makeDeps(currentStore), definition)).toMatchObject({
      message: 'none'
    });
    expect(runFlow({ question: '取消' }, makeDeps(currentStore), definition)).toMatchObject({
      message: 'none'
    });
    expect(currentStore.cancel).not.toHaveBeenCalled();
  });

  it('取消办理时清理进度并返回取消响应', () => {
    const currentStore = makeStore(makeProgress());
    const onCancel = vi.fn(() => notice('cancelled'));
    const definition = makeDefinition({
      detectIntent: (question) => (question === '取消' ? 'cancel' : null),
      onCancel
    });

    const result = runFlow({ question: '取消' }, makeDeps(currentStore), definition);

    expect(result).toMatchObject({ message: 'cancelled' });
    expect(currentStore.cancel).toHaveBeenCalledWith(SESSION.visitorId, 1000, makeProgress());
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it('发起请求读回已有回执时保留另一笔办理的进度', () => {
    const currentStore = makeStore(makeProgress({ orderId: 'SC-000000000002', revision: 'another-flow-revision' }));
    const definition = makeDefinition({
      detectIntent: (question) => (question === '开始' ? 'start' : null),
      findCompleted: () => notice('receipt')
    });

    const result = runFlow({ question: '开始' }, makeDeps(currentStore), definition);

    expect(result).toMatchObject({ message: 'receipt' });
    expect(currentStore.start).not.toHaveBeenCalled();
    expect(currentStore.clear).not.toHaveBeenCalled();
  });

  it('恢复已完成的办理时只清理本轮读取到的进度', () => {
    const progress = makeProgress({ step: 'confirmation', revision: 'completed-revision' });
    const currentStore = makeStore(progress);
    const definition = makeDefinition({
      detectIntent: (question) => (question === '恢复' ? 'resume' : null),
      findCompleted: () => notice('receipt')
    });

    expect(runFlow({ question: '恢复' }, makeDeps(currentStore), definition))
      .toMatchObject({ message: 'receipt' });
    expect(currentStore.clear).toHaveBeenCalledWith(SESSION.visitorId, progress);
  });

  it('不属于本流程的结构化动作交回分发链', () => {
    const result = runFlow(
      { action: { type: 'other', interactionId: 'x' } },
      makeDeps(makeStore()),
      makeDefinition()
    );
    expect(result).toBeNull();
  });

  it('动作步骤或交互标识与当前进度不符时只重问，不推进业务', () => {
    const cases = [
      { progress: makeProgress({ step: 'second' }), action: { type: 'choose', interactionId: 'int-1' } },
      { progress: makeProgress({ step: 'first' }), action: { type: 'choose', interactionId: 'stale' } }
    ];
    for (const item of cases) {
      const currentStore = makeStore(item.progress);
      const onAction = vi.fn(() => notice('acted'));
      const definition = makeDefinition({
        claimAction: (action): FlowActionRef | null => {
          const value = action as { type: string; interactionId: string };
          return value.type === 'choose' ? { type: 'choose', interactionId: value.interactionId } : null;
        },
        onAction
      });

      const result = runFlow(
        { action: item.action },
        makeDeps(currentStore),
        definition
      );

      expect(result).toMatchObject({ message: 'reprompt' });
      expect(onAction).not.toHaveBeenCalled();
    }
  });

  it('动作与当前步骤及交互标识匹配时交给业务处理', () => {
    const currentStore = makeStore(makeProgress({ step: 'first', interactionId: 'int-1' }));
    const onAction = vi.fn(() => notice('acted'));
    const definition = makeDefinition({
      claimAction: (action): FlowActionRef | null => {
        const value = action as { type: string; interactionId: string };
        return value.type === 'choose' ? { type: 'choose', interactionId: value.interactionId } : null;
      },
      onAction
    });

    const result = runFlow(
      { action: { type: 'choose', interactionId: 'int-1' } },
      makeDeps(currentStore),
      definition
    );

    expect(result).toMatchObject({ message: 'acted' });
    expect(onAction).toHaveBeenCalledOnce();
  });

  it('挂起步骤的动作只展示可恢复结果，不推进业务', () => {
    const currentStore = makeStore(makeProgress({ step: 'confirmation' }));
    const resumeResponse = vi.fn(() => notice('summary'));
    const onAction = vi.fn(() => notice('acted'));
    const definition = makeDefinition({
      claimAction: (action): FlowActionRef | null => {
        const value = action as { type: string; interactionId: string };
        return value.type === 'choose' ? { type: 'choose', interactionId: value.interactionId } : null;
      },
      isSuspended: (step) => step === 'confirmation',
      resumeResponse,
      onAction
    });

    const result = runFlow(
      { action: { type: 'choose', interactionId: 'whatever' } },
      makeDeps(currentStore),
      definition
    );

    expect(result).toMatchObject({ message: 'summary' });
    expect(onAction).not.toHaveBeenCalled();
  });

  it('办理中的插问让位给问答，冲突的补问给出冲突提示', () => {
    const currentStore = makeStore(makeProgress());
    const definition = makeDefinition({
      yieldsToOtherCapability: (question) => question.includes('政策'),
      isConflictingQuery: (question) => question.includes('查订单')
    });

    expect(
      runFlow({ question: '换货政策' }, makeDeps(currentStore), definition)
    ).toBeNull();
    expect(
      runFlow({ question: '查订单' }, makeDeps(currentStore), definition)
    ).toMatchObject({ message: 'conflict' });
  });

  it('没有进行中的办理时普通文本不认领', () => {
    const result = runFlow(
      { question: '随便聊聊' },
      makeDeps(makeStore(null)),
      makeDefinition()
    );
    expect(result).toBeNull();
  });

  it('进度始终按当前访客读取，不与其他会话共享', () => {
    const currentStore = makeStore(makeProgress({ visitorId: 'visitor_other' }));
    const onText = vi.fn(() => notice('text'));
    const definition = makeDefinition({ onText });

    runFlow({ question: '补充' }, makeDeps(currentStore), definition);

    expect(currentStore.find).toHaveBeenCalledWith(SESSION.visitorId);
  });
});
