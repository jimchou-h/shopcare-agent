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
  it('取消请求后保留已完成阶段可回看', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => pendingSseResponse(init?.signal ?? undefined))
    );
    render(<App />);
    const user = userEvent.setup();

    await user.type(screen.getByLabelText('你的问题'), '换货期限是多久？');
    await user.click(screen.getByRole('button', { name: '查询' }));
    expect(await screen.findByText(/输入检查/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '取消' }));

    expect(await screen.findByTestId('request-cancelled')).toBeInTheDocument();
    expect(screen.getByTestId('cancelled-question')).toHaveTextContent('换货期限是多久？');
    expect(screen.getByTestId('process-status')).toHaveTextContent('已取消');
    await user.click(screen.getByRole('button', { name: /查看处理流程/ }));
    expect(screen.getByTestId('process-stages')).toHaveTextContent('输入检查');
  });

  it('回退阶段显示回退标记', async () => {
    render(
      <ProcessPanel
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
    await user.click(screen.getByRole('button', { name: /查看处理流程/ }));
    expect(screen.getByText('回退')).toBeInTheDocument();
  });
});
