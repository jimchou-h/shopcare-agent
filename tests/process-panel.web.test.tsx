// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/web/App';
import { ProcessPanel } from '../src/web/chat/process-panel';
import { TRACE_HEADER } from '../src/shared/chat-stream';

const traceId = 'c'.repeat(32);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** 只发一个已完成阶段，然后等 abort；模拟浏览器里被取消的 SSE 连接。 */
function pendingSseResponse(signal?: AbortSignal): Response {
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(startController) {
      controller = startController;
      startController.enqueue(
        encoder.encode(
          `data: ${JSON.stringify({
            type: 'stage',
            sequence: 0,
            stage: 'chat.guardrail',
            status: 'completed',
            traceId,
            durationMs: 2,
            attributes: { decision: 'allow' }
          })}\n\n`
        )
      );
    },
    cancel() {
      controller = undefined;
    }
  });
  signal?.addEventListener('abort', () => {
    try {
      controller?.error(new DOMException('Aborted', 'AbortError'));
    } catch {
      // 已关闭的流无需再次报错。
    }
  });
  return {
    ok: true,
    status: 200,
    body: stream,
    headers: new Headers({ [TRACE_HEADER]: traceId }),
    json: async () => undefined
  } as unknown as Response;
}

describe('处理流程显示', () => {
  it('宽屏在右栏直接展示本轮阶段，按实际耗时比例绘制', () => {
    const { container } = render(<ProcessPanel
      rail
      process={{ traceId,
stages: [
      { sequence: 0, stage: 'chat.guardrail', status: 'completed', label: '输入检查', durationMs: 2 },
      { sequence: 1, stage: 'generation.answer', status: 'completed', label: '生成答复', durationMs: 8 }
    ] }}
    />);
    expect(screen.getByRole('button', { name: '收起处理流程' })).toHaveAttribute('aria-expanded', 'true');
    expect(Array.from(container.querySelectorAll<HTMLElement>('.stage-time i'), (el) => el.style.width)).toEqual(['25%', '100%']);
  });

  it('手机端通过抽屉访问原有订单和模拟坐席入口', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(max-width: 860px)',
media: query,
      addEventListener: vi.fn(),
removeEventListener: vi.fn(),
addListener: vi.fn(),
removeListener: vi.fn()
    }));
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 401 })));
    render(<App />);
    expect(screen.queryByRole('link', { name: '模拟坐席' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '打开服务台导航' }));
    expect(await screen.findByRole('link', { name: '模拟坐席' })).toHaveAttribute('href', '/agent');
    expect(screen.getByRole('button', { name: '领取示例订单' })).toBeEnabled();
  });

  it('宽屏进行中的请求只在会话上下文展示一次真实阶段', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(min-width: 1181px)',
media: query,
      addEventListener: vi.fn(),
removeEventListener: vi.fn(),
addListener: vi.fn(),
removeListener: vi.fn()
    }));
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => pendingSseResponse(init?.signal ?? undefined)));
    render(<App />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('你的问题'), '换货期限是多久？');
    await user.click(screen.getByRole('button', { name: '查询' }));
    const stages = await screen.findByTestId('process-stages');
    expect(screen.getByLabelText('会话上下文')).toContainElement(stages);
    expect(stages).toHaveTextContent('输入检查');
    expect(screen.getAllByTestId('process-panel')).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: '取消' }));
  });

  it('取消请求后保留已完成阶段可回看', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => pendingSseResponse(init?.signal ?? undefined))
    );
    render(<App />);
    const user = userEvent.setup();

    await user.type(screen.getByLabelText('你的问题'), '换货期限是多久？');
    await user.click(screen.getByRole('button', { name: '查询' }));
    expect(await screen.findByText('正在生成回复…')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '取消' }));

    expect(await screen.findByTestId('request-cancelled')).toBeInTheDocument();
    expect(screen.getByTestId('cancelled-question')).toHaveTextContent('换货期限是多久？');
    expect(screen.getByTestId('process-status')).toHaveTextContent('已取消');
    await user.click(screen.getByRole('button', { name: /查看处理流程/ }));
    expect(screen.getByTestId('process-stages')).toHaveTextContent('输入检查');
  });

  it.each([true, false])('右栏和消息内使用相同的标题、状态与耗时条（默认展开 %s）', async (rail) => {
    render(
      <ProcessPanel
        rail={rail}
        process={{
          traceId,
          stages: [
            {
              sequence: 0,
              stage: 'generation.answer',
              status: 'failed',
              label: '生成答复',
              durationMs: 5,
              fallback: true
            }
          ],
          endedStatus: 'completed'
        }}
      />
    );
    const user = userEvent.setup();
    if (!rail) await user.click(screen.getByRole('button', { name: '查看处理流程' }));
    expect(screen.getByRole('button', { name: '收起处理流程' })).toHaveTextContent('处理流程');
    expect(screen.getByText('失败')).toBeVisible();
    expect(screen.getByTestId('process-stages').querySelector('.stage-time i')).toHaveStyle({ width: '100%' });
    expect(screen.getByText('回退')).toBeInTheDocument();
    expect(screen.queryByText(/总耗时/)).not.toBeInTheDocument();
    expect(screen.getAllByText('5 ms')).toHaveLength(1);
  });

  it('展开只显示可单独计时的步骤，总耗时只出现一次', async () => {
    render(
      <ProcessPanel process={{
        traceId,
        endedStatus: 'completed',
        totalMs: 2000,
        firstTokenMs: 1400,
        stages: [
          { sequence: 0, stage: 'chat.intent_route', status: 'completed', label: '意图分流', durationMs: 97 },
          { sequence: 1, stage: 'chat.route', status: 'completed', label: '能力路由', durationMs: 2000 },
          { sequence: 2, stage: 'generation.answer', status: 'completed', label: '生成答复', durationMs: 1582 }
        ]
      }}
      />
    );
    expect(screen.getByText('总耗时 2.00 s')).toBeVisible();
    await userEvent.setup().click(screen.getByRole('button', { name: /查看处理流程/ }));
    expect(screen.getByText('意图分流')).toBeVisible();
    expect(screen.getByText('生成答复')).toBeVisible();
    expect(screen.getByText('首字 1.40 s')).toBeVisible();
    expect(screen.getByTestId('trace-id')).toHaveTextContent(traceId);
    expect(screen.queryByText('能力路由')).not.toBeInTheDocument();
    expect(screen.queryByText('整轮 2.00 s')).not.toBeInTheDocument();
    expect(screen.getAllByText('总耗时 2.00 s')).toHaveLength(1);
    const steps = screen.getAllByRole('listitem');
    expect(steps).toHaveLength(2);
    expect(steps[0]).toHaveTextContent('意图分流');
    expect(steps[1]).toHaveTextContent('生成答复');
  });
});
