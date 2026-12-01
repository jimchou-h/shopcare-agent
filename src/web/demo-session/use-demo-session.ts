import { useEffect, useRef, useState } from 'react';
import {
  demoSessionErrorSchema,
  demoSessionResponseSchema,
  type DemoOrder
} from '../../shared/orders';

export type DemoSessionState =
  | { kind: 'idle' }
  | { kind: 'pending' }
  | { kind: 'claimed'; order: DemoOrder }
  | { kind: 'failed'; message: string };

const DEFAULT_FAILURE_MESSAGE = '领取示例订单失败，请稍后重试。';

/** 只携带服务端应用文案，避免把网络异常等技术细节直接展示给顾客。 */
class DemoSessionRequestError extends Error {}

/**
 * 领取或复用当前浏览器的演示会话。
 *
 * Cookie 由服务端通过响应头下发，页面不读取令牌；重复领取同一有效会话会得到
 * 同一笔订单。请求进行中禁止再次触发，失败时保留可重试的提示。
 */
export function useDemoSession() {
  const [state, setState] = useState<DemoSessionState>({ kind: 'idle' });
  // 并发控制：activeRequest 保存当前领取请求的中止器，新请求开始前先取消上一轮。
  const activeRequest = useRef<AbortController | null>(null);

  // 卸载中止：组件销毁时取消在途领取，避免对已卸载组件更新状态。
  useEffect(() => () => activeRequest.current?.abort(), []);

  async function claimOrder() {
    // 防重：领取进行中直接返回，避免重复点击触发多次领取。
    if (state.kind === 'pending') {
      return;
    }

    // 中止旧请求：新一轮开始前取消上一轮，保证只采纳最后一次领取的结果。
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    // 状态：进入 pending 让按钮显示加载并禁止再次点击。
    setState({ kind: 'pending' });

    try {
      // 领取请求：POST /api/demo/session，Cookie 由服务端响应头下发，页面不读取令牌。
      const response = await fetch('/api/demo/session', {
        method: 'POST',
        // 显式发送 JSON，避免代理或客户端附加其他 Content-Type 时被服务端拒绝。
        headers: { 'content-type': 'application/json' },
        body: '{}',
        signal: controller.signal
      });

      // 失败响应：非 2xx 时优先展示服务端文案，不把网络异常等技术细节透给顾客。
      if (!response.ok) {
        let message = DEFAULT_FAILURE_MESSAGE;
        try {
          // 错误解析：demoSessionErrorSchema 按约定结构提取应用文案，结构不符时沿用通用文案。
          const error = demoSessionErrorSchema.safeParse(await response.json());
          // 命中：结构合法时采用服务端文案，否则维持上面的通用兜底文案。
          if (error.success) {
            message = error.data.message;
          }
        } catch {
          // 响应体不是约定的错误结构时保留通用文案。
        }
        throw new DemoSessionRequestError(message);
      }

      // 响应校验：demoSessionResponseSchema.parse 确保订单结构完整后再写入状态，
      // 异常结构直接走失败分支。
      const parsed = demoSessionResponseSchema.parse(await response.json());
      // 竞态保护：被中止的旧请求不更新状态，只保留最后一次领取的订单。
      if (!controller.signal.aborted) {
        setState({ kind: 'claimed', order: parsed.order });
      }
    } catch (error) {
      // 失败兜底：未中止的请求记录 failed 提示，供用户点击重试领取。
      if (!controller.signal.aborted) {
        setState({
          kind: 'failed',
          message:
            error instanceof DemoSessionRequestError ? error.message : DEFAULT_FAILURE_MESSAGE
        });
      }
    } finally {
      // 清理：仅当当前请求仍是自己时才清空引用，避免误清新请求的中止器。
      if (activeRequest.current === controller) {
        activeRequest.current = null;
      }
    }
  }

  return {
    state,
    // 领取：对外入口，触发一次领取流程，结果通过 state 暴露给界面。
    claim() {
      void claimOrder();
    }
  };
}
