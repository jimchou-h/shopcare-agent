import { useCallback, useEffect, useRef, useState } from 'react';
import {
  chatErrorResponseSchema,
  chatResponseSchema,
  type ChatResponse,
  type AddressFlowAction,
  type ExchangeFlowAction
} from '../../shared/chat';
import { FEEDBACK_TOKEN_HEADER, feedbackTokenSchema } from '../../shared/feedback';
import type { ReturnFlowAction } from '../../shared/returns';
import { isPurchaseAction, type AfterSalesSwitchAction, type PurchaseAction } from '../../shared/purchases';
import {
  CHAT_ANSWER_STREAM_HEADER,
  CHAT_STREAM_ACCEPT,
  TRACE_HEADER,
  type ChatStreamEvent
} from '../../shared/chat-stream';
import {
  decodeStreamEvents,
  mergeTurnProcess,
  type TurnProcess
} from './stream-decoder';
import { chatContextHeaders, noteChatContextState } from './context-client';

export type ChatFlowAction =
  | ExchangeFlowAction
  | AddressFlowAction
  | ReturnFlowAction
  | PurchaseAction
  | AfterSalesSwitchAction;

/** 一次请求要么是文本问题，要么是绑定当前步骤的结构化动作。 */
export type ChatRequestPayload =
  | { question: string; policyResponseVersion?: 2 }
  | { action: ChatFlowAction };

/** 会话区按消息顺序展示；失败消息保留原请求，便于只重试这一轮。 */
export type ChatMessage =
  | { id: number; role: 'user'; text: string }
  | {
      id: number;
      role: 'assistant';
      question: string;
      /** 终态到达前同一条消息先占位；只有已通过校验的响应才写入 response。 */
      response?: ChatResponse;
      /** 同一页面只把首次可见的切换结果作为草稿生命周期的起点。 */
      switchTransition?: boolean;
      decidedProposalId?: string;
      feedbackToken?: string;
      streamedAnswer?: string;
      draftRevision?: number;
      process?: TurnProcess;
    }
  | {
      id: number;
      role: 'failure';
      question: string;
      payload: ChatRequestPayload;
      message: string;
      partialAnswer?: string;
      draftRevision?: number;
      process?: TurnProcess;
      /** 已知字段校验失败：只能在原卡片修正，不允许重放被拒原文。 */
      fieldError?: boolean;
      /** 已知失效的动作（无效请求、被替代、过期）：结果明确，不提供重试。 */
      knownInvalid?: boolean;
    }
  | { id: number; role: 'cancelled'; question: string; process: TurnProcess };

export type ChatStatus = 'idle' | 'invalid' | 'pending';

const DEFAULT_FAILURE_MESSAGE = '问答服务暂时不可用，请稍后重试。';

/** 只携带服务端应用文案，避免把网络异常等技术细节直接展示给顾客。 */
class ChatRequestError extends Error {
  constructor(message: string, readonly status?: string) {
    super(message);
  }
}

/** 提交、编辑草稿、发送快捷回复和重试是独立操作，结果始终与实际提交的问题对应。 */
/** 每轮请求独占一个中止器，旧请求的结果不会写回到更新后的会话里。 */
export function useChat() {
  const [editor, setEditor] = useState({ text: '', revision: 0 });
  const [status, setStatus] = useState<ChatStatus>('idle');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [purchaseCardId, setPurchaseCardId] = useState<number>();
  const invalidatePurchaseCard = useCallback(() => setPurchaseCardId(undefined), []);
  // 并发控制：activeRequest 保存当前请求的中止器，新请求开始前先取消上一轮。
  const activeRequest = useRef<AbortController | null>(null);
  // 取消入口直接落库已到阶段，不依赖 fetch 替身是否立即拒绝 reader。
  const cancelCurrent = useRef<(() => void) | null>(null);
  // 序号：nextId 统一分配消息 id，保证后追加的消息排在会话末尾。
  const nextId = useRef(0);
  const visibleSwitches = useRef(new Set<string>());

  // 卸载中止：组件销毁时取消在途请求，避免对已卸载组件更新状态。
  useEffect(() => () => activeRequest.current?.abort(), []);

  const clearSubmittedDraft = useCallback((revision?: number) => {
    if (revision === undefined) return;
    setEditor((current) => (current.revision === revision && current.text ? { ...current, text: '' } : current));
  }, []);

  async function ask(
    payload: ChatRequestPayload,
    display: string,
    options: { appendUser: boolean; draftRevision?: number }
  ) {
    // 同页同一时刻只发一次：第二次点击卡片、回车或重试直接忽略，
    // 不中止正在 streaming 的上一轮，也不排队发送。
    if (activeRequest.current) {
      return;
    }
    const submittedQuestion = display.trim();
    // 空问题：显示文本为空时进入 invalid 让输入框报错，不发起网络请求。
    if (!submittedQuestion) {
      setStatus('invalid');
      return;
    }

    // 已由上面的互斥保证没有在途请求，这里直接建立本轮唯一的中止器。
    const controller = new AbortController();
    activeRequest.current = controller;
    const action = 'action' in payload ? payload.action : undefined;
    const purchaseAction = isPurchaseAction(action) ? action : undefined;
    const decidedProposalId = action?.type === 'after_sales_switch_confirm' || action?.type === 'after_sales_switch_keep'
      ? action.proposalId
      : undefined;
    if (!purchaseAction) invalidatePurchaseCard();

    // 用户消息：只有用户主动发起的轮次才追加气泡，重试沿用原问题不重复追加。
    if (options.appendUser) {
      nextId.current += 1;
      const id = nextId.current;
      setMessages((current) => [...current, { id, role: 'user', text: submittedQuestion }]);
    }
    // 本轮助手消息从提交起就占位：阶段事件更新这条消息，终态也写回同一位置。
    nextId.current += 1;
    const pendingId = nextId.current;
    setMessages((current) => [
      ...current,
      { id: pendingId, role: 'assistant', question: submittedQuestion }
    ]);
    setStatus('pending');

    const sentAt = performance.now();
    let process: TurnProcess | undefined;
    let firstTokenMs: number | undefined;
    let streamedAnswer = '';

    function complete(response: ChatResponse, finalProcess?: TurnProcess, token?: string | null): void {
      if (controller.signal.aborted) return;
      if ((response.status === 'answered' && response.purchaseAction) ||
          (response.status === 'order_query' && response.outcome === 'found' && response.purchaseInteractionId) ||
          (response.status === 'purchase_query' && response.outcome === 'matches')) {
        setPurchaseCardId(pendingId);
      } else if (purchaseAction?.type === 'purchase_select' &&
          ((response.status === 'after_sales_switch' && ['proposal', 'unavailable'].includes(response.outcome)) ||
            ((response.status === 'return_flow' || response.status === 'exchange_flow') &&
              ['step', 'summary', 'pending'].includes(response.outcome)))) {
        invalidatePurchaseCard();
      }
      // 有正文流时等最后一段字显示完，其他终态随结果立即清除本轮输入。
      const waitForText = Boolean(streamedAnswer) &&
        (response.status === 'answered' || response.status === 'multi_policy');
      const eligible = token && feedbackTokenSchema.safeParse(token).success &&
        ['answered', 'multi_policy', 'insufficient_evidence'].includes(response.status);
      let progress: ChatResponse | undefined;
      let switchTransition = false;
      if (response.status === 'after_sales_switch' && response.outcome === 'switched' &&
          !visibleSwitches.current.has(response.proposalId)) {
        visibleSwitches.current.add(response.proposalId);
        progress = response.progress;
        switchTransition = response.firstWrite || progress !== undefined;
      }
      const next: ChatMessage[] = progress ? [{
        id: ++nextId.current, role: 'assistant', question: submittedQuestion, response: progress
      }] : [];
      setMessages((current) => [
        ...current.map((item) => (
          item.id === pendingId && item.role === 'assistant'
            ? {
              ...item,
              response,
              ...(eligible ? { feedbackToken: token } : {}),
              ...(switchTransition ? { switchTransition } : {}),
              ...(decidedProposalId ? { decidedProposalId } : {}),
              process: finalProcess,
              draftRevision: waitForText ? options.draftRevision : undefined
            }
            : item
        )),
        ...next
      ]);
      if (!waitForText) clearSubmittedDraft(options.draftRevision);
      setStatus('idle');
    }

    // 取消不是丢弃：把已经抵达的阶段落进一条消息，标记为已取消，
    // 让页面仍可展开回看。被新请求取代的旧请求不写回，避免串线。
    const persistCancellation = (): void => {
      if (activeRequest.current !== controller) {
        return;
      }
      // fetch 尚未返回时 process 可能还没建立；仍要把占位消息落为已取消。
      const base = process ?? mergeTurnProcess(undefined, [], 'cancelled');
      const cancelled: TurnProcess = {
        ...base,
        stages: [...base.stages],
        endedStatus: 'cancelled'
      };
      process = cancelled;
      setMessages((current) =>
        current.map((item) =>
          (item.id === pendingId
            ? { id: pendingId, role: 'cancelled', question: submittedQuestion, process: cancelled }
            : item)));
      setStatus('idle');
      // 先摘掉当前请求：迟到的 catch 再调用时也满足守卫，不会重复写消息。
      activeRequest.current = null;
      cancelCurrent.current = null;
    };
    cancelCurrent.current = persistCancellation;

    try {
      // 咨询句柄：首问最多等初始化约 800ms；没有句柄时按单轮契约照常提问。
      const contextHeaders = await chatContextHeaders();
      // 正文片段与阶段共用同一条连接；终态补齐出处、失败原因和整轮状态。
      const response = await fetch('/api/chat/stream', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: CHAT_STREAM_ACCEPT,
          [CHAT_ANSWER_STREAM_HEADER]: '1',
          ...contextHeaders
        },
        body: JSON.stringify(payload),
        signal: controller.signal
      });
      // 句柄失效时本轮仍按原句作答，只是下一轮要重建句柄；本票不追加可见文案。
      noteChatContextState(response.headers);

      // 兼容只提供 JSON 入口的部署：SSE 不可用时回退到同源 JSON 问答，
      // 行为与既有页面一致，只是没有阶段流程。
      // 没有可读流但带 JSON 响应体时，直接按 JSON 入口消费（兼容旧部署与测试替身）。
      if (!response.body && response.ok && typeof response.json === 'function') {
        complete(chatResponseSchema.parse(await response.json()), undefined, response.headers?.get(FEEDBACK_TOKEN_HEADER));
        return;
      }
      if (!response.ok || !response.body) {
        if (!response.ok && response.status !== 404 && response.status !== 405) {
          let message = DEFAULT_FAILURE_MESSAGE;
          let failureStatus: string | undefined;
          try {
            const error = chatErrorResponseSchema.safeParse(await response.json());
            if (error.success) {
              message = error.data.message;
              failureStatus = error.data.status;
            }
          } catch {
            // 响应体不是约定的错误结构时保留通用文案。
          }
          throw new ChatRequestError(message, failureStatus);
        }
        const fallback = await fetch('/api/chat', {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...contextHeaders },
          body: JSON.stringify(payload),
          signal: controller.signal
        });
        noteChatContextState(fallback.headers);
        if (!fallback.ok) {
          throw new ChatRequestError(DEFAULT_FAILURE_MESSAGE);
        }
        complete(chatResponseSchema.parse(await fallback.json()), undefined, fallback.headers?.get(FEEDBACK_TOKEN_HEADER));
        return;
      }

      const traceId = response.headers.get(TRACE_HEADER) ?? 'a'.repeat(32);
      process = mergeTurnProcess(undefined, [], traceId);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let finalResponse: ChatResponse | undefined;
      let finalToken: string | undefined;
      let streamError: string | undefined;
      let streamErrorStatus: string | undefined;

      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        const boundary = buffer.lastIndexOf('\n\n');
        if (boundary < 0) {
          continue;
        }
        const chunk = buffer.slice(0, boundary + 2);
        buffer = buffer.slice(boundary + 2);
        const events: ChatStreamEvent[] = decodeStreamEvents(chunk);
        const turnEvents = events.filter((event) => event.traceId === traceId);
        process = mergeTurnProcess(process, turnEvents, traceId);
        for (const event of turnEvents) {
          if (finalResponse || streamError) {
            break;
          }
          if (event.type === 'final') {
            finalResponse = event.response;
            finalToken = event.feedbackToken;
            if (event.totalMs !== undefined) {
              process.totalMs = event.totalMs;
            }
            if (firstTokenMs === undefined && ['answered', 'multi_policy'].includes(event.response.status)) {
              firstTokenMs = performance.now() - sentAt;
            }
          } else if (event.type === 'answer_delta') {
            firstTokenMs ??= performance.now() - sentAt;
            streamedAnswer += event.text;
          } else if (event.type === 'error') {
            streamError = event.error.message;
            // SSE 也带稳定错误码：invalid_request 属于已知失效，不进可重放入口。
            streamErrorStatus = event.error.status;
          }
        }
        process.firstTokenMs = firstTokenMs;
        if (!controller.signal.aborted) {
          const currentProcess = { ...process, stages: [...process.stages] };
          const currentAnswer = streamedAnswer;
          setMessages((current) =>
            current.map((item) =>
              (item.id === pendingId && item.role === 'assistant'
                ? { ...item, process: currentProcess, streamedAnswer: currentAnswer }
                : item)));
        }
      }

      // 连接提前断开：保留已收到的阶段，明确标记断连，不推断服务端已取消。
      if (!finalResponse && !streamError && !controller.signal.aborted) {
        process.endedStatus = 'disconnected';
        throw new ChatRequestError('连接中断，请重试。');
      }
      if (streamError) {
        process.endedStatus = 'failed';
        throw new ChatRequestError(streamError, streamErrorStatus);
      }
      if (!finalResponse) {
        if (controller.signal.aborted) {
          persistCancellation();
        } else {
          process.endedStatus = 'failed';
        }
        return;
      }

      const parsed = chatResponseSchema.parse(finalResponse);
      process.firstTokenMs = firstTokenMs;
      process.endedStatus = 'completed';
      complete(parsed, process, finalToken);
    } catch (error) {
      // 中止的请求不写回，但要恢复输入可用；其余失败追加可重试消息。
      if (controller.signal.aborted) {
        // 被新请求取代时不恢复状态，避免旧请求的迟到 catch 把新请求的 pending 覆盖。
        persistCancellation();
      } else {
        if (purchaseAction && error instanceof ChatRequestError && error.status === 'invalid_request') {
          invalidatePurchaseCard();
        }
        if (process) {
          process.endedStatus = process.endedStatus ?? 'failed';
        }
        setMessages((current) =>
          current.map((item) =>
            (item.id === pendingId
              ? {
                  id: pendingId,
                  role: 'failure' as const,
                  question: submittedQuestion,
                  payload,
                  draftRevision: options.draftRevision,
                  message: error instanceof ChatRequestError ? error.message : DEFAULT_FAILURE_MESSAGE,
                  ...(streamedAnswer ? { partialAnswer: streamedAnswer } : {}),
                  ...(process ? { process } : {}),
                  // 字段校验被拒：不进可重放的失败气泡，改在原卡片提示修正。
                  ...(error instanceof ChatRequestError && error.status === 'invalid_request' &&
                    'action' in payload && payload.action.type === 'exchange_reason'
                    ? { fieldError: true } : {}),
                  // 其它已知失效请求同样关闭重试，避免旧按钮反复重放。
                  ...(error instanceof ChatRequestError && error.status === 'invalid_request'
                    ? { knownInvalid: true } : {})
                }
              : item)));
        setStatus('idle');
      }
    } finally {
      if (activeRequest.current === controller) {
        activeRequest.current = null;
      }
      if (cancelCurrent.current === persistCancellation) {
        cancelCurrent.current = null;
      }
    }
  }

  /** 换货确认等消息内动作把新阶段写回同一条助手消息，避免另起一份流程。 */
  function updateMessageProcess(
    id: number,
    updater: (current: TurnProcess | undefined) => TurnProcess
  ): void {
    setMessages((current) =>
      current.map((item) =>
        (item.id === id && item.role === 'assistant'
          ? { ...item, process: updater(item.process) }
          : item)));
  }

  function purchaseFailureStale(failure: Extract<ChatMessage, { role: 'failure' }>): boolean {
    if (!('action' in failure.payload) || !isPurchaseAction(failure.payload.action)) return false;
    const { action } = failure.payload;
    const card = messages.find((message) => message.id === purchaseCardId);
    const response = card?.role === 'assistant' ? card.response : undefined;
    if (action.type === 'purchase_lookup') {
      return response?.status !== 'answered' || response.purchaseAction?.actionId !== action.actionId;
    }
    if (response?.status === 'order_query' && response.outcome === 'found') {
      return response.purchaseInteractionId !== action.interactionId;
    }
    return response?.status !== 'purchase_query' || response.outcome !== 'matches' ||
      response.interactionId !== action.interactionId;
  }

  return {
    draft: editor.text,
    setDraft(text: string) {
      setEditor((current) => ({ text, revision: current.revision + 1 }));
    },
    clearSubmittedDraft,
    status,
    messages,
    purchaseCardId,
    purchaseFailureStale,
    invalidatePurchaseCard,
    updateMessageProcess,
    showResponse(response: ChatResponse) {
      nextId.current += 1;
      const id = nextId.current;
      setMessages((current) => [...current, { id, role: 'assistant', question: '继续原办理', response }]);
    },
    cancel() {
      // 取消当前请求：已到阶段立即落到本轮消息，输入区同步恢复。
      activeRequest.current?.abort();
      cancelCurrent.current?.();
      setStatus('idle');
    },
    // 提交：读取草稿，空值进入 invalid，否则以文本问题发起请求并追加用户气泡。
    submit() {
      const question = editor.text.trim();
      if (!question) {
        setStatus('invalid');
        return;
      }
      ask({ question, policyResponseVersion: 2 }, question, {
        appendUser: true, draftRevision: editor.revision
      });
    },
    /** 文本快捷回复直接作为下一轮问题提交，不覆盖输入框中的草稿。 */
    send(question: string) {
      ask({ question, policyResponseVersion: 2 }, question, { appendUser: true });
    },
    /** 步骤按钮提交结构化动作；显示文本只用于会话记录。 */
    sendAction(action: ChatFlowAction, label: string) {
      ask({ action }, label, { appendUser: true });
    },
    /**
     * 只重试顾客点击的那一条失败消息：按消息 id 取回发送时保存的原载荷，
     * 不读最新草稿、不替换交互标识，也不重复追加用户气泡。
     *
     * canRetry 由页面传入，点击时再次核对动作指向的换货卡是否仍有效：
     * 结果未知且目标卡仍在时保留合法幂等重试；卡已被替代/取消/完成时拒绝重放。
     */
    retry(
      id?: number,
      canRetry?: (failure: Extract<ChatMessage, { role: 'failure' }>) => boolean
    ) {
      const failure = id === undefined
        ? [...messages].reverse().find((message): message is Extract<ChatMessage, { role: 'failure' }> =>
          message.role === 'failure')
        : messages.find((message): message is Extract<ChatMessage, { role: 'failure' }> =>
          message.id === id && message.role === 'failure');
      // 无可重试项：找不到对应失败消息，或结果已知失效时都不产生空请求。
      // 点击时再问一次页面：渲染之后目标卡可能已被新卡替代或取消。
      if (!failure || failure.fieldError || failure.knownInvalid || purchaseFailureStale(failure) ||
          (canRetry && !canRetry(failure))) {
        return;
      }
      setMessages((current) => current.filter((message) => message.id !== failure.id));
      ask(failure.payload, failure.question, {
        appendUser: false, draftRevision: failure.draftRevision
      });
    }
  };
}
