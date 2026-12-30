import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { Alert, Drawer, Button, Input, Tag } from 'antd';
import type { ChatResponse } from '../../shared/chat';
import { handoffResumeResponseSchema } from '../../shared/chat';
import { handoffActionResponseSchema } from '../../shared/handoff';
import { useChat, type ChatFlowAction, type ChatMessage } from './use-chat';
import type { ExchangeNoteInteraction , ExchangeCardState, ExchangeSubmissionStatus } from '../exchange/exchange-flow-message';

import { clearChatContext, resetChatContext, startChatContext, subscribeChatContextReset } from './context-client';
import { ChatIcon } from './chat-icon';
import { AssistantMessage } from './assistant-message';
import { FailureMessage } from './failure-message';
import { ProcessPanel } from './process-panel';
import { useDemoSession } from '../demo-session/use-demo-session';
import { submitHandoffAction } from '../handoff/handoff-client';
import { HandoffComposer } from '../handoff/handoff-composer';
import { HandoffHistory } from '../handoff/handoff-history';
import { handoffStateLabels } from '../handoff/handoff-labels';
import { HandoffTranscript } from '../handoff/handoff-transcript';
import { useHandoffConversation } from '../handoff/use-handoff-conversation';
import { useHandoffMessageScroll } from '../handoff/use-handoff-message-scroll';
import type { ReturnSubmissionStatus } from '../returns/return-summary-card';

const EXAMPLE_QUESTIONS = ['换货期限是多久？', '我收到货以后几天内还能申请换货？'];

function useMedia(query: string) {
  const [matches, setMatches] = useState(() => window.matchMedia?.(query).matches ?? false);
  useEffect(() => {
    const media = window.matchMedia?.(query);
    if (!media) return;
    const update = () => setMatches(media.matches);
    update();
    media.addEventListener?.('change', update);
    return () => media.removeEventListener?.('change', update);
  }, [query]);
  return matches;
}

export function CustomerChat() {
  const mobile = useMedia('(max-width: 860px)');
  const wide = useMedia('(min-width: 1181px)');
  const [menuOpen, setMenuOpen] = useState(false);
  // 会话：useChat 管理草稿、消息列表、请求状态以及提交/重试等入口。
  const {
    draft, setDraft, status, messages, submit, retry, send, sendAction,
    clearSubmittedDraft, cancel, updateMessageProcess, showResponse,
    purchaseCardId, purchaseFailureStale, invalidatePurchaseCard
  } = useChat();
  // 原因说明草稿只放页面内存，按交互标识归属卡片；与聊天框草稿完全独立。
  const [noteDrafts, setNoteDrafts] = useState<Record<string, string>>({});
  const [expandedReasons, setExpandedReasons] = useState<Record<string, boolean>>({});
  // 已迁移的 A→B 关系只处理一次，重复渲染或同标识重问不再搬动草稿。
  const [migratedPairs, setMigratedPairs] = useState(() => new Set<string>());
  // 正在提交的卡片标识：只锁这张卡，聊天草稿与其它卡仍可编辑。
  const [submittingStepId, setSubmittingStepId] = useState<string>();
  // 摘要确认状态由卡片上报到页面：确认在途时聊天与所有换货卡都必须暂停。
  const [exchangeSubmissions, setExchangeSubmissions] = useState<Record<number, ExchangeSubmissionStatus>>({});
  const handleExchangeSubmissionChange = useCallback((messageId: number, submission: ExchangeSubmissionStatus) => {
    setExchangeSubmissions((current) => (current[messageId] === submission ? current : { ...current, [messageId]: submission }));
  }, []);
  const exchangeSubmitting = Object.values(exchangeSubmissions).includes('submitting');
  const conversationRef = useRef<HTMLDivElement>(null);
  const scrollToLatest = useCallback(() => {
    const conversation = conversationRef.current;
    if (conversation) conversation.scrollTop = conversation.scrollHeight;
  }, []);
  // 演示会话：useDemoSession 负责领取示例订单并暴露领取入口与当前状态。
  const demoSession = useDemoSession();
  // 已领取订单：只有 claimed 状态才取出订单，用于查单快捷入口与信息展示。
  const claimedOrder = demoSession.state.kind === 'claimed' ? demoSession.state.order : null;
  const {
    ticket: currentTicket, messages: humanMessages, closeConfirmed, loadFailed: ticketError, reconnecting,
    refresh: refreshTicket, applyTicketAction, acceptMessage
  } = useHandoffConversation();
  const handoffClosed = currentTicket?.state === 'closed';
  const handoffActive = Boolean(currentTicket && !handoffClosed);
  useEffect(() => {
    if (handoffActive) invalidatePurchaseCard();
  }, [handoffActive, invalidatePurchaseCard]);
  const QuestionInput = handoffClosed ? Input.TextArea : Input;
  const [handoffAnchor, setHandoffAnchor] = useState<{ ticketId: string; afterMessageId: number } | null>(null);
  const displayTicketId = currentTicket?.ticketId;
  const displayedTicket = useRef(displayTicketId);
  const lastChatMessageId = messages.at(-1)?.id ?? 0;
  useLayoutEffect(() => {
    displayedTicket.current = displayTicketId;
  }, [displayTicketId]);
  // 工单暂不可见时保留边界，已进入人工接待的历史退货卡片继续只读。
  if (displayTicketId && handoffAnchor?.ticketId !== displayTicketId) {
    setHandoffAnchor({ ticketId: displayTicketId, afterMessageId: lastChatMessageId });
  }
  const handoffBeforeIndex = handoffAnchor ? messages.findIndex((message) => message.id > handoffAnchor.afterMessageId) : -1;
  const humanScroll = useHandoffMessageScroll(conversationRef, displayTicketId, humanMessages.at(-1)?.sequence);
  const handoffTranscript = (
    <>
      {currentTicket && (
        <>
          <HandoffHistory
            currentTicketId={currentTicket.ticketId}
            onSessionExpired={refreshTicket}
            onReadHistory={humanScroll.holdPosition}
          />
          <HandoffTranscript
            ticketId={currentTicket.ticketId}
            liveMessages={humanMessages}
            onSessionExpired={refreshTicket}
            onReadHistory={humanScroll.holdPosition}
          />
        </>
      )}
      {closeConfirmed && (
        <p className="handoff-end-receipt">
          {currentTicket?.closeReason === 'visitor_withdrew'
            ? '已撤回模拟交接，可以继续使用助手。'
            : '模拟交接已结束，可以返回助手继续咨询。'}
        </p>
      )}
    </>
  );
  useLayoutEffect(scrollToLatest, [messages, scrollToLatest]);
  const [pendingTicketActionId, setPendingTicketActionId] = useState<string>();
  const ticketActionPending = pendingTicketActionId !== undefined && pendingTicketActionId === displayTicketId;
  const [ticketActionFeedback, setTicketActionFeedback] = useState<{ ticketId: string; message: string } | null>(null);
  const [invalidSummaryThrough, setInvalidSummaryThrough] = useState(0);
  const [returnSubmission, setReturnSubmission] = useState<{ messageId: number; status: ReturnSubmissionStatus }>();
  useEffect(() => {
    // 领取可能把无效 Cookie 换成新会话，需重新订阅该访客的事件。
    if (claimedOrder) refreshTicket();
  }, [refreshTicket, claimedOrder]);
  const carryDraft = useCallback((text: string) => {
    setDraft(draft.trim() ? `${draft}\n\n${text}` : text);
  }, [draft, setDraft]);

  const withdrawTicket = () => { actOnTicket('withdraw'); };
  const resumeTicket = () => { actOnTicket('resume'); };

  async function actOnTicket(action: 'withdraw' | 'resume') {
    if (!currentTicket || ticketActionPending) return;
    const { ticketId } = currentTicket;
    const isCurrentTicket = () => displayedTicket.current === ticketId;
    setPendingTicketActionId(ticketId);
    try {
      const response = await submitHandoffAction(ticketId, action);
      if (!isCurrentTicket()) return;
      if (response.status === 409) {
        setTicketActionFeedback({ ticketId, message: '工单状态已变化，请查看刷新后的状态。' });
      } else {
        if (!response.ok) throw new Error('unavailable');
        if (action === 'resume') {
          const result = handoffResumeResponseSchema.parse(await response.json());
          if (!isCurrentTicket()) return;
          if (result.outcome === 'resumed') {
            // 接管时作废的页面句柄不能再为恢复卡签发切换提议。
            resetChatContext();
            startChatContext();
            showResponse(result.response);
          } else setInvalidSummaryThrough(Math.max(0, ...messages.map((message) => message.id)));
          setTicketActionFeedback({ ticketId, message: result.message });
        } else {
          const result = handoffActionResponseSchema.parse(await response.json());
          if (!isCurrentTicket()) return;
          applyTicketAction(result.ticket);
          setTicketActionFeedback(null);
        }
      }
      if (response.status === 409) refreshTicket();
    } catch {
      if (!isCurrentTicket()) return;
      setTicketActionFeedback({ ticketId, message: '操作暂时无法完成，请刷新状态后重试。' });
      refreshTicket();
    } finally {
      setPendingTicketActionId((current) => (current === ticketId ? undefined : current));
    }
  }
  // 领取中：pending 状态让领取按钮显示加载并禁止重复点击。
  const claimPending = demoSession.state.kind === 'pending';
  // 插问政策和普通提示保留退货步骤，新步骤与终态替换历史消息中的办理按钮。
  const lastSwitchId = [...messages].reverse().find((message) => message.role === 'assistant' &&
    message.switchTransition)?.id ?? 0;
  const currentReturnMessage = [...messages].reverse().find((message) =>
    message.id > lastSwitchId && message.role === 'assistant' &&
    message.response?.status === 'return_flow' && message.response.outcome !== 'notice');
  let currentSwitchProposal: { messageId: number; proposalId: string } | undefined;
  for (const message of messages) {
    if (message.role !== 'assistant' || !message.response) continue;
    const { response } = message;
    if (response.status === 'after_sales_switch') {
      if (response.outcome === 'proposal') {
        currentSwitchProposal = { messageId: message.id, proposalId: response.proposalId };
      } else if (response.outcome === 'pending' || currentSwitchProposal?.proposalId === message.decidedProposalId) {
        currentSwitchProposal = undefined;
      }
    } else if (response.status === 'handoff' ||
        ((response.status === 'return_flow' || response.status === 'exchange_flow') && response.outcome !== 'notice')) {
      currentSwitchProposal = undefined;
    }
  }
  const currentSubmissionStatus = returnSubmission?.messageId === currentReturnMessage?.id
    ? returnSubmission?.status
    : undefined;
  // 等本页的确认回包后再恢复，避免迟到的回执显示在更新的待核对卡片之前。
  const returnSubmitting = currentSubmissionStatus === 'submitting';
  const returnStartLocked = returnSubmitting || currentSubmissionStatus === 'result_unknown' ||
    (currentSubmissionStatus === undefined && currentReturnMessage?.role === 'assistant' &&
      currentReturnMessage.response?.status === 'return_flow' && currentReturnMessage.response.outcome === 'pending');

  // 右侧上下文：取最近一条带出处的答复，避免重复渲染测试选择器。
  let lastAnswer: Extract<ChatResponse, { status: 'answered' }> | undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === 'assistant' && message.response?.status === 'answered') {
      lastAnswer = message.response;
      break;
    }
  }
  const answeredCount = messages.filter(
    (message) => message.role === 'assistant' && message.response?.status === 'answered'
  ).length;

  // 同一次办理在本页只有一个可操作卡：服务端给出 replacesInteractionId 指向被替代的
  // 上一卡；同一标识的重问（如旧按钮触发）也只保留最新一张。
  const stepCards = useMemo(() => {
    const cards: Array<{ id: number; interactionId: string; replaces?: string; step: string; orderId: string }> = [];
    for (const message of messages) {
      const response = message.role === 'assistant' ? message.response : undefined;
      if (response?.status === 'exchange_flow' && response.outcome === 'step') {
        cards.push({
          id: message.id,
          interactionId: response.interactionId,
          step: response.step,
          orderId: response.orderId,
          ...(response.replacesInteractionId ? { replaces: response.replacesInteractionId } : {})
        });
      }
    }
    return cards;
  }, [messages]);
  const supersededStepIds = new Set<number>();
  // 被新卡明确替代的上一卡，以及同一标识重问里除最后一张以外的旧卡，一律只读。
  const replacedIds = new Set(stepCards.map((card) => card.replaces).filter(Boolean) as string[]);
  const lastById = new Map<string, number>();
  const lastStepByOrder = new Map<string, number>();
  stepCards.forEach((card, index) => {
    lastById.set(card.interactionId, index);
    // 已进入下一步的旧卡（例如原因提交后的原因卡）同样只读，不能再补填或改写。
    lastStepByOrder.set(card.orderId, index);
  });
  stepCards.forEach((card, index) => {
    if (
      replacedIds.has(card.interactionId) ||
      lastById.get(card.interactionId) !== index ||
      lastStepByOrder.get(card.orderId) !== index
    ) {
      supersededStepIds.add(card.id);
    }
  });
  const currentStep = [...stepCards].reverse().find((card) => card.id > lastSwitchId && !supersededStepIds.has(card.id));

  // 整页生命周期：按完整消息时间顺序聚合全部换货卡，而不是只看 outcome=step。
  // 插问等非换货消息不顶替当前卡；新步骤/摘要、终态提示和本地确认结果共同决定唯一入口。
  const exchangeCardStates = useMemo(() => {
    const states = new Map<number, ExchangeCardState>();
    let lifetime: number[] = [];
    const endLifetime = (state: ExchangeCardState) => {
      for (const id of lifetime) states.set(id, state);
      lifetime = [];
    };
    for (const message of messages) {
      if (message.role !== 'assistant') continue;
      const { response } = message;
      if (message.switchTransition) endLifetime('superseded');
      if (!response || response.status !== 'exchange_flow') continue;
      if (response.outcome === 'step' || response.outcome === 'summary') {
        // 同一办理中的新卡替代上一张；重复摘要即使确认标识相同也只保留最新一张。
        for (const id of lifetime) states.set(id, 'superseded');
        lifetime = [message.id];
        states.set(message.id, 'active');
        continue;
      }
      if (
        response.outcome === 'cancelled' || response.outcome === 'ineligible' ||
        response.outcome === 'session_required' ||
        (response.outcome === 'notice' && response.lifecycleReason === 'expired')
      ) {
        endLifetime('expired');
        continue;
      }
      if (response.outcome === 'already_submitted') {
        endLifetime('completed');
        continue;
      }
      // 普通 notice（如提示点击确认按钮）不替换当前卡。
    }
    // 本地确认结果：成功与已知失效结束本次办理；结果未知时只保留原卡的重试。
    for (const [key, submission] of Object.entries(exchangeSubmissions)) {
      const id = Number(key);
      if (!states.has(id)) continue;
      if (submission === 'submitting') states.set(id, 'submitting');
      else if (submission === 'submitted') states.set(id, 'completed');
      else if (submission === 'invalid') states.set(id, 'expired');
    }
    // 聊天在途、人工接管或确认在途时，所有可操作卡统一暂停；草稿仍保持可编辑。
    if (status === 'pending' || handoffActive || exchangeSubmitting) {
      for (const [id, state] of states) {
        if (state === 'active') states.set(id, 'paused');
      }
    }
    return states;
  }, [messages, exchangeSubmissions, status, handoffActive, exchangeSubmitting]);

  // 失败消息里保存的结构化动作只有在其目标卡仍可操作时才可重放：
  // 目标被新卡替代、取消、完成或过期后，旧说明不能再发出（服务端也会拒绝）。
  // 用 exchangeCardStates 复核，而非只看失败消息自身的错误标志。
  function exchangeFailureStale(failure: Extract<ChatMessage, { role: 'failure' }>): boolean {
    if (!('action' in failure.payload)) return false;
    const { action } = failure.payload;
    if (!action.type.startsWith('exchange_')) return false;
    // 申报卡与摘要卡分别以交互标识、确认标识标识；两者都可能是修改动作的撤销目标。
    const target = 'interactionId' in action ? action.interactionId : undefined;
    const confirmation = 'confirmationId' in action ? action.confirmationId : undefined;
    const stale = (id: string | undefined): boolean => {
      if (!id) return true;
      for (const [messageId, state] of exchangeCardStates) {
        if (state !== 'active' && state !== 'submitting') continue;
        const message = messages.find((item) => item.id === messageId);
        const response = message?.role === 'assistant' ? message.response : undefined;
        if (response?.status !== 'exchange_flow') continue;
        if (response.outcome === 'step' && response.interactionId === id) return false;
        if (response.outcome === 'summary' && confirmation !== undefined && response.confirmationId === id) return false;
      }
      return true;
    };
    if (confirmation !== undefined) return stale(confirmation);
    return stale(target);
  }

  // 草稿迁移：只在同页、同订单、同一步且服务端明确给出替换关系时，从 A 移交 B 一次。
  // 取消重开、换单、换访客和刷新都不带 replacesInteractionId，自然不会迁移。
  const nextPairs = new Set(migratedPairs);
  const moves: Array<{ from: string; to: string }> = [];
  for (const card of stepCards) {
    if (!card.replaces || card.step !== 'reason') continue;
    const previous = stepCards.find((item) =>
      item.interactionId === card.replaces &&
      item.step === card.step && item.orderId === card.orderId);
    if (!previous) continue;
    const key = `${card.replaces}->${card.interactionId}`;
    if (nextPairs.has(key)) continue;
    nextPairs.add(key);
    if (noteDrafts[card.replaces] !== undefined || expandedReasons[card.replaces]) {
      moves.push({ from: card.replaces, to: card.interactionId });
    }
  }
  if (nextPairs.size !== migratedPairs.size) setMigratedPairs(nextPairs);
  if (moves.length) {
    const drafts = { ...noteDrafts };
    const expanded = { ...expandedReasons };
    for (const { from, to } of moves) {
      if (drafts[to] === undefined) drafts[to] = drafts[from] ?? '';
      delete drafts[from];
      // 保留旧卡的展开态，便于顾客看出草稿已迁走。
      if (expandedReasons[from]) expanded[to] = true;
    }
    setNoteDrafts(drafts);
    setExpandedReasons(expanded);
  }

  // 明确取消办理：清除本页未提交的全部说明草稿与展开态，重开时不携带旧值。
  const lastClearedCancelId = useRef(0);
  useEffect(() => {
    const cancelled = messages.find((message) =>
      message.id > lastClearedCancelId.current && message.role === 'assistant' &&
      ((message.response?.status === 'exchange_flow' && message.response.outcome === 'cancelled') ||
        message.switchTransition));
    if (cancelled) {
      lastClearedCancelId.current = cancelled.id;
      setNoteDrafts({});
      setExpandedReasons({});
    }
  }, [messages]);

  // 字段错误按交互标识回到原卡；失败气泡只显示服务端文案，不重放被拒说明。
  const stepFieldErrors = new Map<string, string>();
  for (const message of messages) {
    if (message.role === 'failure' && message.fieldError && 'action' in message.payload &&
      'interactionId' in message.payload.action &&
      typeof message.payload.action.interactionId === 'string') {
      // 修改动作的确认标识不带交互标识，字段错误只归属有标识的步骤卡。
      stepFieldErrors.set(message.payload.action.interactionId, message.message);
    }
  }

  // 按消息绑定步骤交互：说明框只在原因步骤渲染，但当前卡标记与锁定适用于所有步骤。
  function stepInteraction(message: ChatMessage): ExchangeNoteInteraction | undefined {
    const response = message.role === 'assistant' ? message.response : undefined;
    if (response?.status !== 'exchange_flow' || response.outcome !== 'step') {
      return undefined;
    }
    const id = response.interactionId;
    return {
      draft: noteDrafts[id] ?? '',
      expanded: Boolean(expandedReasons[id]),
      onChange: (text) => setNoteDrafts((current) => ({ ...current, [id]: text })),
      onToggle: () => setExpandedReasons((current) => ({ ...current, [id]: !current[id] })),
      submitting: submittingStepId === id,
      // 人工接管期间原卡、说明框与确认入口全部暂停。
      actionsLocked: status === 'pending' || handoffActive,
      fieldError: stepFieldErrors.get(id),
      current: currentStep?.id === message.id,
      onLocateLatest: locateLatestStep
    };
  }

  // 历史卡上的导航入口：把焦点交给当前卡的提交控件，窄屏也能键盘定位。
  const locateLatestStep = useCallback(() => {
    const card = document.querySelector<HTMLElement>('[data-current-step="true"]');
    if (typeof card?.scrollIntoView === 'function') card.scrollIntoView({ block: 'nearest' });
    // 优先聚焦说明输入框，让顾客直接续填；没有说明框时聚焦首个可用按钮。
    const target = card?.querySelector<HTMLElement>('textarea:not(:disabled)') ??
      card?.querySelector<HTMLElement>('button:not(:disabled)');
    target?.focus();
  }, []);

  // 卡片动作与聊天发送互斥：聊天或确认在途时不再发送第二次，也不中止正在回复的上一轮。
  const handleFlowAction = useCallback((action: ChatFlowAction, label: string) => {
    if (status === 'pending' || exchangeSubmitting) return;
    if (action.type === 'exchange_reason' || action.type === 'exchange_declaration') {
      setSubmittingStepId(action.interactionId);
    }
    sendAction(action, label);
  }, [sendAction, status, exchangeSubmitting]);
  // 旧客户端卡片没有交互标识时回退文本发送，同样受在途互斥保护。
  const handleCardSend = useCallback((question: string) => {
    if (status === 'pending' || exchangeSubmitting) return;
    send(question);
  }, [send, status, exchangeSubmitting]);

  // 提交结束（成功/失败/取消）后解除本卡锁定；聊天草稿不受影响。
  const previousStatus = useRef(status);
  useEffect(() => {
    if (previousStatus.current === 'pending' && status !== 'pending') setSubmittingStepId(undefined);
    previousStatus.current = status;
  }, [status]);

  useEffect(() => {
    try {
      // 旧版凭证只按名称移除，迁移过程无需读取它的值。
      window.localStorage.removeItem('shopcare:deepseek-key');
    } catch {
      // 禁用浏览器存储的环境也能正常使用预置问答。
    }
  }, []);

  // 咨询上下文：顾客页挂载时申请一次同页句柄，供后续连续咨询复用。
  // 失败只是没有记忆，不阻塞任何提问，useChat 会按无记忆继续。
  useEffect(() => {
    startChatContext();
  }, []);
  const claimedOrderId = claimedOrder?.orderId;
  const lastClaimedOrder = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!claimedOrderId || lastClaimedOrder.current === claimedOrderId) return;
    lastClaimedOrder.current = claimedOrderId;
    // 首次领取或换领后以当前访客重建页面绑定，下一次咨询即可使用商品动作。
    invalidatePurchaseCard();
    resetChatContext();
    startChatContext();
  }, [claimedOrderId, invalidatePurchaseCard]);

  // 清除咨询记忆：只重置本页的商品追问，历史消息、草稿与办理进度都不受影响。
  const [clearingMemory, setClearingMemory] = useState(false);
  const [memoryNotice, setMemoryNotice] = useState<{ kind: 'expired' | 'clear'; text: string }>();
  // 服务端判定句柄失效时说明本轮未续记：完整问句仍会按原意作答，
  // 但下一轮需要重新说明型号，不能静默假装旧型号仍在。
  useEffect(
    () =>
      subscribeChatContextReset(() => {
        invalidatePurchaseCard();
        setMemoryNotice({ kind: 'expired', text: '咨询记忆已过期，如需继续咨询同一商品，请重新提供型号。' });
      }),
    [invalidatePurchaseCard]
  );
  // 再次过期时重新计时，手动清除的结果不受旧计时器影响。
  useEffect(() => {
    if (memoryNotice?.kind !== 'expired') return;
    const timer = window.setTimeout(() => setMemoryNotice(undefined), 5000);
    return () => window.clearTimeout(timer);
  }, [memoryNotice]);

  // 页面内的清除结果按状态展示：只声明实际范围，不把失败说成服务端已删除。
  async function clearMemory() {
    if (clearingMemory) return;
    setClearingMemory(true);
    try {
      const outcome = await clearChatContext();
      setMemoryNotice({
        kind: 'clear',
        text: outcome === 'cleared'
          ? '已清除本页咨询记忆，历史消息与办理进度已保留。'
          : '本页已重置咨询记忆；服务端未确认清除，旧记录会在 30 分钟内自然过期。'
      });
    } finally {
      invalidatePurchaseCard();
      setClearingMemory(false);
    }
  }

  // 表单提交：阻止默认刷新，把草稿交给 useChat 的 submit 发起问答。
  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // 确认在途时禁止另起聊天；草稿保持原样，等待确认结果后由顾客决定。
    if (status === 'pending' || exchangeSubmitting) return;
    submit();
  }

  // 按钮文案：按领取状态显示领取中、重试领取、再次领取或默认文案。
  let claimLabel = '领取示例订单';
  if (claimPending) claimLabel = '领取中…';
  else if (demoSession.state.kind === 'failed') claimLabel = '重试领取';
  else if (demoSession.state.kind === 'claimed') claimLabel = '再次领取';

  // 宽屏只把最新一轮放在右栏，历史轮次保留就近查看入口。
  const latest = messages.at(-1);
  const railProcess = wide && latest && 'process' in latest ? latest.process : undefined;
  const navigation = (
    <aside className="workbench-rail" aria-label="服务台导航">
      <div className="rail-brand">
        <span className="brand__mark" aria-hidden="true"><ChatIcon name="bag" size={28} /></span>
        <span className="rail-brand__text">
          <strong>ShopCare</strong>
          <small>售后工作台</small>
        </span>
      </div>

      <div className="rail-section">
        <span className="rail-section__label">可用服务</span>
        <ul className="capability-list">
          <li>
            <ChatIcon name="book" size={20} />
            <span>政策问答</span>
            <small>结论附原文依据</small>
          </li>
          <li>
            <ChatIcon name="box" size={20} />
            <span>订单查询</span>
            <small>仅当前访客订单</small>
          </li>
          <li>
            <ChatIcon name="swap" size={20} />
            <span>换货办理</span>
            <small>确认后提交</small>
          </li>
          <li>
            <ChatIcon name="pin" size={20} />
            <span>改地址</span>
            <small>掩码展示联系方式</small>
          </li>
        </ul>
      </div>

      <div className="rail-section rail-section--session">
        <span className="rail-section__label">演示订单</span>
        {claimedOrder ? (
          <div className="rail-order">
            <strong className="mono">{claimedOrder.orderId}</strong>
            <span>{claimedOrder.productName}</span>
            <span className="rail-order__status">{claimedOrder.status}</span>
          </div>
        ) : (
          <p className="rail-hint">领取后可在同一对话查询订单并办理售后。</p>
        )}
        <Button type="primary" block onClick={demoSession.claim} loading={claimPending}>
          {claimLabel}
        </Button>
        {claimedOrder && (
          <Button block onClick={() => { setDraft(`查订单 ${claimedOrder.orderId}`); setMenuOpen(false); }}>
            查询示例订单
          </Button>
        )}
        {demoSession.state.kind === 'failed' && (
          <Alert className="rail-error" type="error" showIcon title={demoSession.state.message} />
        )}
      </div>

      <div className="rail-footnote">
        <a href="/agent" target="_blank" rel="noopener">模拟坐席<span aria-hidden="true"> ↗</span></a> · 合成演示数据
      </div>
    </aside>
  );

  return (
    <div className="chat-page" data-testid="chat-page">
      {/* 手机端在抽屉中复用相同的服务与订单入口。 */}
      {mobile ? (
        <Drawer
          open={menuOpen}
          placement="left"
          title="服务台导航"
          onClose={() => setMenuOpen(false)}
          styles={{ body: { padding: 0, background: '#0a423c' } }}
        >
          {navigation}
        </Drawer>
        ) : navigation}

      {/* 中间会话区：消息列表与输入区同属会话区，输入区始终是最后一个子元素。 */}
      <main className="workbench-main">
        <header className="chat-header">
          <div className="chat-header__inner">
            <div className="conversation-title">
              {mobile && <Button type="text" aria-label="打开服务台导航" onClick={() => setMenuOpen(true)}><ChatIcon name="menu" /></Button>}
              <h1>售后咨询</h1>
              {!reconnecting && !ticketError && <span className="chat-online"><i />在线</span>}
            </div>
            <div className="chat-header__meta">
              <Button
                type="text"
                size="small"
                icon={<ChatIcon name="history" size={16} />}
                title="清除本页记住的商品，只影响后续追问"
                loading={clearingMemory}
                disabled={clearingMemory}
                onClick={() => { clearMemory(); }}
              >
                清除咨询记忆
              </Button>
              {memoryNotice && (
              <p role="status" className={memoryNotice.kind === 'expired' ? 'memory-toast' : 'rail-hint'} data-testid="chat-memory-notice">
                {memoryNotice.text}
              </p>
                )}
            </div>
          </div>
        </header>

        {(currentTicket || ticketError || reconnecting) && (
        <section className="handoff-current" aria-label="人工交接" data-testid="handoff-current">
          <div className="handoff-current__detail">
            {currentTicket && <p aria-live="polite"><strong>人工工单</strong> <span className="mono">{currentTicket.ticketId}</span> <Tag>{handoffStateLabels[currentTicket.state]}</Tag></p>}
            {ticketActionFeedback && ticketActionFeedback.ticketId === currentTicket?.ticketId && (
            <p role="status">{ticketActionFeedback.message}</p>
                )}
            {reconnecting && <p role="status">正在重新连接人工会话…</p>}
            {ticketError && <p>工单状态暂时无法读取，请重试。</p>}
          </div>
          <div className="handoff-current__actions">
            {currentTicket && currentTicket.state !== 'closed' && (
              <Button size="small" loading={ticketActionPending} onClick={withdrawTicket}>撤回交接</Button>
            )}
            {currentTicket?.state === 'closed' && (
              <Button size="small" loading={ticketActionPending} onClick={resumeTicket}>继续原办理</Button>
            )}
            <Button size="small" disabled={ticketActionPending} onClick={refreshTicket}>刷新状态</Button>
          </div>
        </section>
          )}

        <div className="chat-body">
          <div className="chat-sheet">
            {humanScroll.showNewMessages && <Button size="small" onClick={humanScroll.jumpToLatest}>跳到最新消息</Button>}
            <div
              className="chat-messages"
              ref={conversationRef}
              onScroll={humanScroll.onScroll}
              data-testid="conversation"
              role="log"
              aria-live="polite"
            >
              {/* 空会话：用可行动的引导替代默认空图标，示例问题只在输入区出现一次。 */}
              {messages.length === 0 && !currentTicket && status === 'idle' && (
              <div className="welcome">
                <span className="welcome__eyebrow">售后柜台 · 在线</span>
                <h2>有售后问题？直接问。</h2>
                <p>回答会附上政策依据。查单与办理需先领取示例订单。</p>
                <span className="welcome__rule" aria-hidden="true" />
              </div>
                )}
              {/* 消息列表：按角色分别渲染用户气泡、助手回答和失败重试卡片。 */}
              {messages.map((message, index) => (
                <Fragment key={message.id}>
                  {index === handoffBeforeIndex && handoffTranscript}
                  <div className={`msg-row${message.role === 'user' ? ' msg-row--user' : ''}`}>
                    {/* 助手：非用户消息显示助手标记。 */}
                    {message.role !== 'user' && (
                      <span className="msg-avatar"><ChatIcon name="bag" size={21} /></span>
                    )}
                    <div className="msg-content">
                      {message.role !== 'user' && <strong className="msg-author">ShopCare 助手</strong>}
                      {/* 用户：渲染用户问题气泡。 */}
                      {message.role === 'user' && (
                        <div className="msg-bubble" data-testid="user-message">
                          {message.text}
                        </div>
                      )}
                      {/* 助手：AssistantMessage 按响应状态渲染答案、出处或换货引导。 */}
                      {message.role === 'assistant' && (
                        <>
                          {message.id <= invalidSummaryThrough && message.response &&
                            (message.response.status === 'exchange_flow' || message.response.status === 'address_flow' ||
                              message.response.status === 'return_flow') &&
                            message.response.outcome === 'summary' ? (
                              <Alert type="warning" title="原摘要已失效，请重新核对办理信息。" />
                          ) : <AssistantMessage
                            feedbackToken={message.feedbackToken}
                            response={message.response}
                            streamedAnswer={message.streamedAnswer}
                            draftRevision={message.draftRevision}
                            onClearDraft={clearSubmittedDraft}
                            onScrollToLatest={scrollToLatest}
                            onCancel={cancel}
                            onSend={handleCardSend}
                            onAction={handleFlowAction}
                            onClaim={demoSession.claim}
                            claimPending={claimPending}
                            returnCurrent={!handoffActive && message.id === currentReturnMessage?.id &&
                              message.id > (handoffAnchor?.afterMessageId ?? 0)}
                            returnPending={status === 'pending'}
                            onReturnSubmissionStatusChange={(submissionStatus) => setReturnSubmission((previous) =>
                              // 旧摘要的迟到结果不改变后续退货消息的入口状态。
                              (previous && previous.messageId > message.id ? previous : { messageId: message.id, status: submissionStatus }))}
                            exchangeStepSuperseded={supersededStepIds.has(message.id)}
                            exchangeActionsLocked={handoffActive}
                            purchaseActionsLocked={
                              message.id !== purchaseCardId || status === 'pending' ||
                              clearingMemory || claimPending || handoffActive ||
                              exchangeSubmitting || returnSubmitting
                            }
                            switchProposalCurrent={message.id === currentSwitchProposal?.messageId}
                            switchSourceLocked={message.id <= (handoffAnchor?.afterMessageId ?? 0) ||
                              exchangeSubmissions[message.id] !== undefined ||
                              (returnSubmission?.messageId === message.id && currentSubmissionStatus !== undefined)}
                            switchActionsLocked={status === 'pending' || handoffActive || exchangeSubmitting || returnSubmitting}
                            exchangeNote={stepInteraction(message)}
                            exchangeCardState={exchangeCardStates.get(message.id)}
                            messageId={message.id}
                            onExchangeSubmissionChange={handleExchangeSubmissionChange}
                            traceId={message.process?.traceId}
                            onProcess={(updater) => updateMessageProcess(message.id, updater)}
                          />}

                        </>
                      )}
                      {/* 失败：FailureMessage 展示未完成问题与只重试这一轮的入口。 */}
                      {message.role === 'failure' && (
                        <>
                          <FailureMessage
                            message={message}
                            // 点击时再次核对目标卡是否仍有效，防止渲染后在途期间旧动作被重放。
                            onRetry={(id) => retry(id, (failure) => !exchangeFailureStale(failure))}
                            retryable={!message.fieldError && !message.knownInvalid}
                            retryDisabled={status === 'pending' || exchangeSubmitting || exchangeFailureStale(message) || purchaseFailureStale(message)}
                            stale={exchangeFailureStale(message) || purchaseFailureStale(message)}
                          />

                        </>
                      )}
                      {/* 取消：保留已收到阶段，用户仍可展开回看本轮做到哪一步。 */}
                      {message.role === 'cancelled' && (
                        <>
                          <Alert
                            className="notice-card notice-card--info"
                            type="info"
                            showIcon
                            data-testid="request-cancelled"
                            title="本轮请求已取消"
                            description={<span data-testid="cancelled-question">{message.question}</span>}
                          />
                        </>
                      )}
                      {'process' in message && message.process && !(railProcess && latest === message) && (
                        <ProcessPanel process={message.process} />
                      )}
                    </div>
                  </div>
                </Fragment>
                ))}
              {handoffBeforeIndex < 0 && handoffTranscript}
            </div>

            <div className="chat-composer" data-testid="composer">
              {currentTicket && (
              <HandoffComposer
                key={currentTicket.ticketId}
                sender="customer"
                ticketId={currentTicket.ticketId}
                state={currentTicket.state}
                onSent={acceptMessage}
                onTicketChanged={refreshTicket}
                onCarryDraft={carryDraft}
              />
                )}
              {!handoffActive && (
                <form onSubmit={handleSubmit} aria-label="售后问题表单">
                  {handoffClosed && <label className="handoff-composer__label" htmlFor="question">发给 AI</label>}
                  <div className="composer-hints">
                    {/* 快捷示例：点击把示例问题填入草稿，用户可修改后再提交。 */}
                    {EXAMPLE_QUESTIONS.map((example) => (
                      <Button
                        key={example}
                        size="small"
                        className="prompt-chip"
                        onClick={() => setDraft(example)}
                      >
                        {example}
                      </Button>
                    ))}
                    <Button
                      size="small"
                      className="prompt-chip"
                      disabled={status === 'pending' || exchangeSubmitting || returnStartLocked}
                      onClick={() => sendAction({ type: 'return_start' }, '发起退货')}
                    >
                      <ChatIcon name="back" size={16} />发起退货
                    </Button>
                    <Button
                      size="small"
                      className="prompt-chip"
                      disabled={status === 'pending' || exchangeSubmitting || returnSubmitting}
                      onClick={() => sendAction({ type: 'return_resume' }, '继续退货')}
                    >
                      继续退货
                    </Button>
                  </div>
                  <div className="composer-row">
                    {/* 校验：status 为 invalid 时输入框标红并关联下方错误提示。 */}
                    <QuestionInput
                      id="question"
                      name="question"
                      aria-label={handoffClosed ? undefined : '你的问题'}
                      value={draft}
                      onChange={(event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
                        setDraft(event.target.value);
                      }}
                      placeholder="输入你想咨询的售后问题…"
                      autoComplete="off"
                      className={handoffClosed ? 'composer-input handoff-ai-input' : 'composer-input'}
                      status={status === 'invalid' ? 'error' : undefined}
                      aria-describedby={status === 'invalid' ? 'question-error' : undefined}
                    />
                    {!handoffClosed && <small>Enter 发送</small>}
                    <Button
                      type="primary"
                      htmlType="submit"
                      className="composer-submit"
                      aria-label={handoffClosed ? '发送' : '查询'}
                      title="发送"
                      loading={status === 'pending' || exchangeSubmitting}
                      disabled={status === 'pending' || exchangeSubmitting}
                    >
                      <ChatIcon name="send" size={21} />
                    </Button>
                  </div>
                  {/* 校验提示：status 为 invalid 时提示用户输入售后问题。 */}
                  {status === 'invalid' && (
                    <Alert
                      className="composer-error"
                      type="error"
                      showIcon
                      id="question-error"
                      title="请输入售后问题。"
                    />
                  )}
                  <small className="composer-note">AI 生成的内容仅供参考，请以政策原文为准</small>
                </form>
              )}
            </div>
          </div>
        </div>
      </main>

      {/* 右侧上下文：展示当前会话的可核对信息，流程只展示服务端实际返回的阶段。 */}
      <aside className="workbench-context" aria-label="会话上下文">
        <div className="context-block">
          <span className="context-block__label"><ChatIcon name="layers" />会话概览</span>
          <dl className="context-stats">
            <div>
              <dt>消息轮次</dt>
              <dd className="mono">{messages.filter((message) => message.role === 'user').length}</dd>
            </div>
            <div>
              <dt>带依据答复</dt>
              <dd className="mono">{answeredCount}</dd>
            </div>
          </dl>
        </div>

        <div className="context-block">
          <span className="context-block__label"><ChatIcon name="doc" />最近依据</span>
          {lastAnswer ? (
            <div className="context-source">
              <strong>{lastAnswer.source.title}</strong>
              <p>{lastAnswer.source.excerpt}</p>
              <span className="mono">{lastAnswer.source.id} · v{lastAnswer.source.version}</span>
            </div>
            ) : (
              <p className="rail-hint">提出政策问题后，这里会显示本轮引用的政策原文。</p>
            )}
        </div>

        <div className="context-block">
          {railProcess ? <ProcessPanel key={latest?.id} process={railProcess} rail /> : (
            <>
              <span className="context-block__label"><ChatIcon name="pulse" />处理流程</span>
              <p className="rail-hint">收到处理进度后，这里会显示本轮阶段与耗时。</p>
            </>
            )}
        </div>
        <details className="context-block">
          <summary>办理提示</summary>
          <ul className="context-notes">
            <li>回复「继续换货」恢复当前步骤。</li>
            <li>回复「取消换货」结束办理。</li>
            <li>查单与办理仅覆盖当前访客领取的订单。</li>
          </ul>
        </details>
      </aside>
    </div>
  );
}
