import { useEffect, useRef, useState } from 'react';
import {
  chatErrorResponseSchema,
  chatResponseSchema,
  type ChatResponse,
  type ExchangeFlowAction
} from '../../shared/chat';

/** 一次请求要么是文本问题，要么是绑定当前步骤的结构化动作。 */
export type ChatRequestPayload =
  | { question: string }
  | { action: ExchangeFlowAction };

/** 会话区按消息顺序展示；失败消息保留原请求，便于只重试这一轮。 */
export type ChatMessage =
  | { id: number; role: 'user'; text: string }
  | { id: number; role: 'assistant'; question: string; response: ChatResponse }
  | {
      id: number;
      role: 'failure';
      question: string;
      payload: ChatRequestPayload;
      message: string;
    };

export type ChatStatus = 'idle' | 'invalid' | 'pending';

const DEFAULT_FAILURE_MESSAGE = '问答服务暂时不可用，请稍后重试。';

/** 只携带服务端应用文案，避免把网络异常等技术细节直接展示给顾客。 */
class ChatRequestError extends Error {}

/** 提交、编辑草稿、发送快捷回复和重试是独立操作，结果始终与实际提交的问题对应。 */
/** 每轮请求独占一个中止器，旧请求的结果不会写回到更新后的会话里。 */
export function useChat() {
  const [draft, setDraft] = useState('');
  const [status, setStatus] = useState<ChatStatus>('idle');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  // 并发控制：activeRequest 保存当前请求的中止器，新请求开始前先取消上一轮。
  const activeRequest = useRef<AbortController | null>(null);
  // 序号：nextId 统一分配消息 id，保证后追加的消息排在会话末尾。
  const nextId = useRef(0);

  // 卸载中止：组件销毁时取消在途请求，避免对已卸载组件更新状态。
  useEffect(() => () => activeRequest.current?.abort(), []);

  async function ask(
    payload: ChatRequestPayload,
    display: string,
    options: { appendUser: boolean }
  ) {
    const submittedQuestion = display.trim();
    // 空问题：显示文本为空时进入 invalid 让输入框报错，不发起网络请求。
    if (!submittedQuestion) {
      setStatus('invalid');
      return;
    }

    // 中止旧请求：新一轮开始前取消上一轮，防止迟到的旧响应把消息追加到新会话后面。
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;

    // 用户消息：只有用户主动发起的轮次才追加气泡，重试沿用原问题不重复追加。
    if (options.appendUser) {
      nextId.current += 1;
      const id = nextId.current;
      setMessages((current) => [...current, { id, role: 'user', text: submittedQuestion }]);
    }
    // 状态：进入 pending 让界面显示加载提示并禁用提交按钮。
    setStatus('pending');

    try {
      // 提交请求：POST 到同源 /api/chat，携带本轮 payload 与中止信号。
      const response = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal
      });
      // 失败响应：非 2xx 时优先展示服务端文案，不把网络异常等技术细节透给顾客。
      if (!response.ok) {
        let message = DEFAULT_FAILURE_MESSAGE;
        try {
          // 错误解析：chatErrorResponseSchema 按约定结构提取应用文案，结构不符时沿用通用文案。
          const error = chatErrorResponseSchema.safeParse(await response.json());
          // 命中：结构合法时采用服务端文案，否则维持上面的通用兜底文案。
          if (error.success) {
            message = error.data.message;
          }
        } catch {
          // 响应体不是约定的错误结构时保留通用文案。
        }
        throw new ChatRequestError(message);
      }

      // 响应校验：chatResponseSchema.parse 在渲染前校验服务端响应，结构异常直接走失败分支，
      // 不会让出处或换货摘要渲染出残缺内容。
      const parsed = chatResponseSchema.parse(await response.json());
      // 竞态保护：即使旧请求忽略了中止信号，也不能追加到后一次提交之后。
      if (!controller.signal.aborted) {
        nextId.current += 1;
        const id = nextId.current;
        setMessages((current) => [
          ...current,
          { id, role: 'assistant', question: submittedQuestion, response: parsed }
        ]);
        setStatus('idle');
      }
    } catch (error) {
      // 失败兜底：未中止的请求追加 failure 消息，保存原 payload 供重试，并恢复 idle。
      if (!controller.signal.aborted) {
        nextId.current += 1;
        const id = nextId.current;
        setMessages((current) => [
          ...current,
          {
            id,
            role: 'failure',
            question: submittedQuestion,
            payload,
            message: error instanceof ChatRequestError ? error.message : DEFAULT_FAILURE_MESSAGE
          }
        ]);
        setStatus('idle');
      }
    } finally {
      // 清理：仅当当前请求仍是自己时才清空引用，避免误清新提交请求的中止器。
      if (activeRequest.current === controller) {
        activeRequest.current = null;
      }
    }
  }

  return {
    draft,
    setDraft,
    status,
    messages,
    // 提交：读取草稿，空值进入 invalid，否则以文本问题发起请求并追加用户气泡。
    submit() {
      const question = draft.trim();
      if (!question) {
        setStatus('invalid');
        return;
      }
      void ask({ question }, question, { appendUser: true });
    },
    /** 文本快捷回复直接作为下一轮问题提交，不覆盖输入框中的草稿。 */
    send(question: string) {
      void ask({ question }, question, { appendUser: true });
    },
    /** 步骤按钮提交结构化动作；显示文本只用于会话记录。 */
    sendAction(action: ExchangeFlowAction, label: string) {
      void ask({ action }, label, { appendUser: true });
    },
    // 重试：找到最后一条失败消息，移除它后按原 payload 重新发起，不重复追加用户气泡。
    retry() {
      const failure = [...messages]
        .reverse()
        .find((message): message is Extract<ChatMessage, { role: 'failure' }> =>
          message.role === 'failure'
        );
      // 无可重试项：会话里没有失败消息时直接返回，不产生空请求。
      if (!failure) {
        return;
      }
      setMessages((current) => current.filter((message) => message.id !== failure.id));
      void ask(failure.payload, failure.question, { appendUser: false });
    }
  };
}
