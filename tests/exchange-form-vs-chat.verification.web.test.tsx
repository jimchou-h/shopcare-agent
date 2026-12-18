// @vitest-environment jsdom
// 3.1 跨步骤验收的页面侧证据：同一页同次办理在每个状态下可操作卡片数 <= 1，
// 暂停与已提交时为 0。用固定响应渲染 ExchangeFlowMessage，受控、可复跑。
import { cleanup, render } from '@testing-library/react';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatResponse } from '../src/shared/chat';
import { ExchangeFlowMessage, type ExchangeNoteInteraction } from '../src/web/exchange/exchange-flow-message';

type ExchangeFlow = Extract<ChatResponse, { status: 'exchange_flow' }>;

const ORDER = 'SC-AB12CD34EF56';
const VERSION = '2026-11-26.1';
const sources = [
  { id: 'faq-exchange-shipping', title: '运费', excerpt: '非质量原因寄回运费由顾客承担', version: VERSION }
];

const reasonStep: ExchangeFlow = {
  status: 'exchange_flow', outcome: 'step', step: 'reason',
  orderId: ORDER, interactionId: 'i-reason',
  message: '请选择换货原因', options: ['质量问题', '其他原因']
} as unknown as ExchangeFlow;

const declarationStep: ExchangeFlow = {
  ...reasonStep, outcome: 'step', step: 'declaration', interactionId: 'i-declaration',
  reason: 'other', reasonNote: '帮我申请退货',
  message: '请选择商品现状', options: ['齐全', '不齐全']
} as unknown as ExchangeFlow;

const summary: ExchangeFlow = {
  status: 'exchange_flow', outcome: 'summary',
  confirmationId: 'confirm-abcdefghijklmnop', expiresAt: 1_700_000_000_000,
  summary: {
    orderId: ORDER, productName: '轻量通勤双肩包', reason: 'other', reasonLabel: '其他原因',
    reasonNote: '帮我申请退货',
    shipping: { borneBy: 'customer', note: '寄回运费由顾客承担' }, sources
  }
} as unknown as ExchangeFlow;

const submitted: ExchangeFlow = {
  status: 'exchange_flow', outcome: 'already_submitted',
  application: { applicationId: 'EX-AB12CD34EF56', status: 'submitted', reasonNote: '帮我申请退货' },
  message: '本次办理已完成'
} as unknown as ExchangeFlow;

const ADVANCING = new Set(['质量问题', '其他原因', '齐全', '不齐全', '下一步', '确认提交', '返回修改原因']);

/** 统计页面上真正能推进/确认办理的可操作卡片数（定位链接、详情开关不计）。 */
function actionableCardCount(): number {
  const cards = Array.from(document.querySelectorAll(
    '[data-testid="exchange-step"],[data-testid="exchange-summary"]'
  ));
  let count = 0;
  for (const card of cards) {
    const enabledAdvancing = Array.from(card.querySelectorAll('button')).some((button) => {
      const el = button as HTMLButtonElement;
      return !el.disabled && ADVANCING.has((el.textContent ?? '').trim());
    });
    if (enabledAdvancing) count += 1;
  }
  return count;
}

function noteInteraction(overrides: Partial<ExchangeNoteInteraction> = {}): ExchangeNoteInteraction {
  return {
    draft: '', expanded: false, onChange: vi.fn(), onToggle: vi.fn(),
    submitting: false, actionsLocked: false, current: true,
    onLocateLatest: vi.fn(), ...overrides
  };
}

function renderState(
  response: ExchangeFlow,
  options: { actionsLocked?: boolean; stepSuperseded?: boolean; note?: ExchangeNoteInteraction } = {}
) {
  return render(
    <ExchangeFlowMessage
      response={response}
      onSend={vi.fn()}
      onAction={vi.fn()}
      onClaim={vi.fn()}
      claimPending={false}
      traceId={'a'.repeat(32)}
      onProcess={vi.fn()}
      actionsLocked={options.actionsLocked}
      stepSuperseded={options.stepSuperseded}
      note={options.note ?? noteInteraction()}
    />
  );
}

const WEB_RECORD: Record<string, number> = {};

afterEach(() => cleanup());

describe('3.1 可操作卡片数跨步骤验收', () => {
  it.each([
    ['reason', reasonStep, 1],
    ['declaration', declarationStep, 1],
    ['confirmation', summary, 1],
    ['submitted', submitted, 0]
  ] as const)('%s 状态可操作卡片数 = %i', (state, response, expected) => {
    renderState(response);
    const count = actionableCardCount();
    WEB_RECORD[state] = count;
    expect(count).toBe(expected);
    expect(count).toBeLessThanOrEqual(1);
  });

  it('paused（人工接管，操作锁定）状态可操作卡片数 = 0', () => {
    renderState(summary, { actionsLocked: true });
    const count = actionableCardCount();
    WEB_RECORD.paused = count;
    expect(count).toBe(0);
  });

  it('被替代卡只读：两张展示卡中只有一张可操作', () => {
    const { rerender } = renderState(reasonStep, {
      note: noteInteraction(), stepSuperseded: true
    });
    expect(actionableCardCount()).toBe(0);
    // 同一页同时保留旧卡（只读）与当前卡（可操作）：只有当前卡计入。
    rerender(
      <>
        <ExchangeFlowMessage
          response={reasonStep} onSend={vi.fn()} onAction={vi.fn()} onClaim={vi.fn()}
          claimPending={false} traceId={'a'.repeat(32)} onProcess={vi.fn()} stepSuperseded
          note={noteInteraction()}
        />
        <ExchangeFlowMessage
          response={{ ...reasonStep, interactionId: 'i-reason-2' } as unknown as ExchangeFlow}
          onSend={vi.fn()} onAction={vi.fn()} onClaim={vi.fn()} claimPending={false}
          traceId={'a'.repeat(32)} onProcess={vi.fn()} note={noteInteraction({ current: true })}
        />
      </>
    );
    expect(actionableCardCount()).toBe(1);
    WEB_RECORD.superseded = actionableCardCount();
  });
});

afterAll(() => {
  process.stdout.write(`\n[3.1 WEB ACTIONABLE CARDS] ${JSON.stringify(WEB_RECORD)}\n`);
});
