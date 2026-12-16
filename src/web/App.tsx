import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import {
  Alert,
  Avatar,
  Button,
  Card,
  ConfigProvider,
  Descriptions,
  Flex,
  Input,
  Space,
  Tag,
  Typography
} from 'antd';
import type { ChatMode, ChatResponse, ExchangeFlowAction } from '../shared/chat';
import { handoffResumeResponseSchema } from '../shared/chat';
import { handoffActionResponseSchema } from '../shared/handoff';
import { AddressFlowMessage } from './address/address-message';
import { useChat, type ChatFlowAction } from './chat/use-chat';
import { clearChatContext, startChatContext, subscribeChatContextReset } from './chat/context-client';
import { PolicyReply } from './chat/policy-reply';
import { ProcessPanel } from './chat/process-panel';
import type { TurnProcess } from './chat/stream-decoder';
import { useDemoSession } from './demo-session/use-demo-session';
import {
  ApplicationReceipt,
  ExchangeSummaryCard,
  SourceList
} from './exchange/exchange-message';
import { AgentPage } from './handoff/agent-page';
import { submitHandoffAction } from './handoff/handoff-client';
import { HandoffComposer } from './handoff/handoff-composer';
import { HandoffHistory } from './handoff/handoff-history';
import { handoffStateLabels } from './handoff/handoff-labels';
import { HandoffTranscript } from './handoff/handoff-transcript';
import { useHandoffConversation } from './handoff/use-handoff-conversation';
import { useHandoffMessageScroll } from './handoff/use-handoff-message-scroll';
import { ReturnFlowMessage } from './returns/return-message';
import type { ReturnSubmissionStatus } from './returns/return-summary-card';

const EXAMPLE_QUESTIONS = ['换货期限是多久？', '我收到货以后几天内还能申请换货？'];

/** 服务端把本次 CSP nonce 写入页面；antd 注入的运行时样式需要携带同一值。 */
function readCspNonce(): string | undefined {
  // 服务端渲染：没有 document 时不注入 nonce，避免访问浏览器全局对象。
  if (typeof document === 'undefined') {
    return undefined;
  }
  // 读取：服务端把本次 CSP nonce 写进 meta 标签，antd 运行时样式需携带同一值。
  return document.querySelector<HTMLMetaElement>('meta[name="csp-nonce"]')?.content || undefined;
}

/** 页面必须让顾客看出本轮是预置、已审核问法直答、模型生成还是降级答复。 */
function modeLabel(mode?: ChatMode): string {
  // 直答：标注已审核问法，让用户知道本轮没有检索和模型调用。
  if (mode === 'direct') {
    return '已审核问法直答';
  }
  // 生成：标注 DeepSeek 生成，让用户知道本轮来自模型。
  if (mode === 'generated') {
    return 'DeepSeek 生成';
  }
  // 降级：标注降级为预置答复，说明模型不可用时的兜底来源。
  if (mode === 'fallback') {
    return '降级为预置答复';
  }
  // 默认：未标注模式时按预置演示展示。
  return '预置演示';
}

type ExchangeFlow = Extract<ChatResponse, { status: 'exchange_flow' }>;

function ExchangeFlowMessage({
  response,
  onSend,
  onAction,
  onClaim,
  claimPending,
  traceId,
  onProcess
}: {
  response: ExchangeFlow;
  onSend: (question: string) => void;
  onAction: (action: ExchangeFlowAction, label: string) => void;
  onClaim: () => void;
  claimPending: boolean;
  traceId?: string;
  onProcess?: (updater: (current: TurnProcess | undefined) => TurnProcess) => void;
}) {
  // 换货分支：按办理结果分别渲染步骤引导、摘要、不可换货、已提交、通知和需领取会话。
  switch (response.outcome) {
    // 步骤分支：展示当前办理步骤与选项按钮，引导用户完成换货。
    case 'step': {
      const step = response;
      // 按钮提交绑定本轮步骤的交互标识；标识缺失时才退回文本，兼容旧响应。
      function selectOption(option: string) {
        // 无标识：旧响应没有交互标识，退回按文本提交选项。
        if (!step.interactionId) {
          onSend(option);
          return;
        }
        // 原因步骤：把选项映射成 exchange_reason 动作，走结构化提交。
        if (step.step === 'reason') {
          onAction(
            {
              type: 'exchange_reason',
              interactionId: step.interactionId,
              value: option === '质量问题' ? 'quality' : 'other'
            },
            option
          );
          return;
        }
        // 申报步骤：把选项映射成 exchange_declaration 动作，绑定本轮交互标识。
        onAction(
          {
            type: 'exchange_declaration',
            interactionId: step.interactionId,
            value: option === '齐全' ? 'complete' : 'incomplete'
          },
          option
        );
      }

      return (
        <Card size="small" className="flow-card" data-testid="exchange-step">
          <Typography.Text type="secondary">换货办理 · 本地引导</Typography.Text>
          <Typography.Paragraph type="secondary" style={{ margin: '4px 0 8px' }}>
            示例订单 · <span className="mono">{step.orderId}</span>
          </Typography.Paragraph>
          <Typography.Paragraph strong data-testid="exchange-step-message" style={{ marginBottom: 8 }}>
            {step.message}
          </Typography.Paragraph>
          <Space wrap>
            {step.options.map((option) => (
              <Button key={option} size="small" className="flow-option" onClick={() => selectOption(option)}>
                {option}
              </Button>
            ))}
          </Space>
          <Typography.Paragraph type="secondary" style={{ margin: '10px 0 0', fontSize: 12 }}>
            回复「继续换货」恢复当前步骤，回复「取消换货」结束办理。
          </Typography.Paragraph>
        </Card>
      );
    }
    // 摘要分支：复用 ExchangeSummaryCard，让用户确认后再提交换货申请。
    case 'summary':
      return (
        <ExchangeSummaryCard
          confirmationId={response.confirmationId}
          summary={response.summary}
          traceId={traceId}
          onProcess={onProcess}
        />
      );
    // 不符合分支：展示不可换货警告与支撑结论的政策出处。
    case 'ineligible':
      return (
        <Flex vertical gap={8} data-testid="exchange-ineligible">
          <Alert
            className="notice-card"
            type="warning"
            showIcon
            title="暂不能申请换货"
            description={<span data-testid="exchange-flow-message">{response.message}</span>}
          />
          <SourceList sources={response.sources} />
        </Flex>
      );
    // 已提交分支：展示换货申请回执，提示用户无需重复办理。
    case 'already_submitted':
      return (
        <Flex vertical gap={8} data-testid="exchange-flow-message">
          <Typography.Text>{response.message}</Typography.Text>
          <ApplicationReceipt application={response.application} />
        </Flex>
      );
    // 通知分支：取消换货与普通通知共用警告提示，只展示服务端文案。
    case 'cancelled':
    case 'notice':
      return (
        <Alert
          className="notice-card"
          type="warning"
          showIcon
          data-testid="exchange-notice"
          title={<span data-testid="exchange-flow-message">{response.message}</span>}
        />
      );
    // 需领取分支：提示先领取示例订单，按钮触发领取流程。
    case 'session_required':
      return (
        <Alert
          className="notice-card"
          type="warning"
          showIcon
          data-testid="exchange-notice"
          title={response.message}
          action={
            <Button size="small" onClick={onClaim} loading={claimPending}>
              去领取示例订单
            </Button>
          }
        />
      );
  }
}

function AssistantMessage({
  response,
  streamedAnswer,
  draftRevision,
  onClearDraft,
  onScrollToLatest,
  onCancel,
  onSend,
  onAction,
  onClaim,
  claimPending,
  returnCurrent,
  returnPending,
  onReturnSubmissionStatusChange,
  traceId,
  onProcess
}: {
  response?: ChatResponse;
  streamedAnswer?: string;
  draftRevision?: number;
  onClearDraft: (revision?: number) => void;
  onScrollToLatest: () => void;
  onCancel: () => void;
  onSend: (question: string) => void;
  onAction: (action: ChatFlowAction, label: string) => void;
  onClaim: () => void;
  claimPending: boolean;
  returnCurrent: boolean;
  returnPending: boolean;
  onReturnSubmissionStatusChange: (status: ReturnSubmissionStatus) => void;
  traceId?: string;
  onProcess?: (updater: (current: TurnProcess | undefined) => TurnProcess) => void;
}) {
  // 等待、正文到达与终态共用同一个节点，避免终态替换尚在显示的正文。
  if (!response || response.status === 'answered' || response.status === 'multi_policy' || response.status === 'insufficient_evidence') {
    return (
      <PolicyReply
        response={response}
        streamedAnswer={streamedAnswer}
        draftRevision={draftRevision}
        onClearDraft={onClearDraft}
        onScrollToLatest={onScrollToLatest}
        onCancel={onCancel}
        modeLabel={response?.status === 'answered' || (response?.status === 'insufficient_evidence' && response.mode)
          ? modeLabel(response.mode)
          : undefined}
      />
    );
  }

  // 护栏拦截：展示固定拦截提示，不展示任何业务结论或出处。
  if (response.status === 'blocked') {
    return (
      <Alert
        className="notice-card notice-card--danger"
        type="warning"
        showIcon
        data-testid="guardrail-blocked"
        title={
          <span data-testid="guardrail-message">{response.message}</span>
        }
      />
    );
  }

  // 工单只展示服务端公开字段；无会话时引导领取后重新发起。
  if (response.status === 'handoff') {
    return (
      <Alert
        className="notice-card"
        type="info"
        showIcon
        data-testid="handoff-message"
        title={response.outcome === 'ticket' ? '模拟人工' : '需要演示会话'}
        description={<span data-testid="handoff-text">{response.message}{response.outcome === 'ticket' && <> 工单编号：{response.ticket.ticketId}</>}</span>}
      />
    );
  }

  // 查单：命中时展示订单卡片，未命中时展示引导提示。
  if (response.status === 'order_query') {
    // 命中：展示订单详情，已有换货申请时附带回执。
    if (response.outcome === 'found') {
      return (
        <Card size="small" className="order-card" data-testid="order-card">
          <Space size={8} wrap style={{ marginBottom: 12 }}>
            <Typography.Text strong style={{ fontSize: 18 }} data-testid="order-id">
              {response.order.orderId}
            </Typography.Text>
            <Tag className="status-tag" data-testid="order-status">
              {response.order.status}
            </Tag>
          </Space>
          <Descriptions
            size="small"
            column={1}
            items={[
              {
                key: 'product',
                label: '商品',
                children: <span data-testid="order-product">{response.order.productName}</span>
              }
            ]}
          />
          <div style={{ marginTop: 12 }}>
            {/* 有换货申请：展示回执；否则引导用户继续办理换货。 */}
            {response.exchange ? (
              <ApplicationReceipt application={response.exchange} />
            ) : (
              <Typography.Text type="secondary">
                回复「我想换货」可在对话里继续办理换货。
              </Typography.Text>
            )}
          </div>
        </Card>
      );
    }

    // 未命中：展示查单引导，需领取会话时给出领取按钮。
    return (
      <Alert
        className="notice-card"
        type="warning"
        showIcon
        data-testid="order-guidance"
        title="订单查询"
        description={<span data-testid="order-message">{response.message}</span>}
        action={
          // 需领取：展示领取按钮；其它未命中原因只显示提示文案。
          response.outcome === 'session_required' ? (
            <Button size="small" onClick={onClaim} loading={claimPending}>
              去领取示例订单
            </Button>
          ) : undefined
        }
      />
    );
  }

  // 改地址：交给 AddressFlowMessage 按办理结果渲染。
  if (response.status === 'address_flow') {
    return (
      <AddressFlowMessage response={response} onClaim={onClaim} claimPending={claimPending} onAction={onAction} />
    );
  }

  if (response.status === 'return_flow') {
    return (
      <ReturnFlowMessage response={response} current={returnCurrent} pending={returnPending} traceId={traceId}
        onAction={onAction} onClaim={onClaim} claimPending={claimPending} onHandoff={() => onSend('转人工')}
        onSubmissionStatusChange={onReturnSubmissionStatusChange} />
    );
  }

  // 其余状态：交给 ExchangeFlowMessage 按换货办理结果渲染。
  return (
    <ExchangeFlowMessage
      response={response}
      onSend={onSend}
      onAction={onAction}
      onClaim={onClaim}
      claimPending={claimPending}
      traceId={traceId}
      onProcess={onProcess}
    />
  );
}

/** 失败消息：展示未完成的问题与错误文案，提供只重试这一轮的入口。 */
function FailureMessage({
  message,
  onRetry
}: {
  message: { question: string; message: string; partialAnswer?: string };
  onRetry: () => void;
}) {
  return (
    <Alert
      className="notice-card notice-card--error"
      type="error"
      showIcon
      data-testid="request-failed"
      title="未完成的问题"
      description={
        <Flex vertical gap={6}>
          <Typography.Text strong data-testid="failed-question">
            {message.question}
          </Typography.Text>
          {message.partialAnswer && <p>{message.partialAnswer}</p>}
          <span data-testid="failure-message">{message.message}</span>
          <div>
            <Button size="small" onClick={onRetry}>
              重试
            </Button>
          </div>
        </Flex>
      }
    />
  );
}

export function App() {
  const cspNonce = readCspNonce();
  const isAgentPage = typeof window !== 'undefined' && window.location.pathname === '/agent';
  return (
    <ConfigProvider
      button={{ autoInsertSpace: false }}
      csp={cspNonce ? { nonce: cspNonce } : undefined}
      theme={{
        // 主题 token 与 ui-design.md 的六色系统一致，页面 CSS 只负责结构和细节。
        token: {
          colorPrimary: '#0E4D45',
          colorText: '#152635',
          colorTextSecondary: '#5F7284',
          colorBgLayout: '#EDF1F4',
          colorBgContainer: '#FFFFFF',
          colorBorder: '#D9E2E8',
          colorBorderSecondary: '#E4EAEF',
          borderRadius: 8,
          borderRadiusLG: 14,
          controlHeight: 40,
          fontSize: 14,
          lineHeight: 1.7,
          fontFamily:
            "'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Noto Sans SC', system-ui, sans-serif"
        },
        components: {
          Button: { defaultShadow: 'none', primaryShadow: 'none', fontWeight: 600 },
          Card: { headerBg: '#FFFFFF' }
        }
      }}
    >
      {isAgentPage ? <AgentPage /> : <CustomerChat />}
    </ConfigProvider>
  );
}

function CustomerChat() {
  // 会话：useChat 管理草稿、消息列表、请求状态以及提交/重试等入口。
  const {
    draft, setDraft, status, messages, submit, retry, send, sendAction,
    clearSubmittedDraft, cancel, updateMessageProcess, showResponse
  } = useChat();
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
  const QuestionInput = handoffClosed ? Input.TextArea : Input;
  const [handoffAnchor, setHandoffAnchor] = useState<{ ticketId: string; afterMessageId: number } | null>(null);
  const displayTicketId = currentTicket?.ticketId;
  const displayedTicket = useRef(displayTicketId);
  const lastChatMessageId = messages.at(-1)?.id ?? 0;
  useLayoutEffect(() => {
    displayedTicket.current = displayTicketId;
    setHandoffAnchor((anchor) => {
      // 工单暂不可见时保留边界，已进入人工接待的历史退货卡片继续只读。
      if (!displayTicketId || anchor?.ticketId === displayTicketId) return anchor;
      return { ticketId: displayTicketId, afterMessageId: lastChatMessageId };
    });
  }, [displayTicketId, lastChatMessageId]);
  const handoffBeforeIndex = handoffAnchor ? messages.findIndex((message) => message.id > handoffAnchor.afterMessageId) : -1;
  const humanScroll = useHandoffMessageScroll(conversationRef, displayTicketId, humanMessages.at(-1)?.sequence);
  const handoffTranscript = <>
    {currentTicket && <>
      <HandoffHistory currentTicketId={currentTicket.ticketId} onSessionExpired={refreshTicket} onReadHistory={humanScroll.holdPosition} />
      <HandoffTranscript ticketId={currentTicket.ticketId} liveMessages={humanMessages} onSessionExpired={refreshTicket} onReadHistory={humanScroll.holdPosition} />
    </>}
    {closeConfirmed && <p className="handoff-end-receipt">{currentTicket?.closeReason === 'visitor_withdrew'
      ? '已撤回模拟交接，可以继续使用助手。'
      : '模拟交接已结束，可以返回助手继续咨询。'}</p>}
  </>;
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
          if (result.outcome === 'resumed') showResponse(result.response);
          else setInvalidSummaryThrough(Math.max(0, ...messages.map((message) => message.id)));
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
      setPendingTicketActionId((current) => current === ticketId ? undefined : current);
    }
  }
  // 领取中：pending 状态让领取按钮显示加载并禁止重复点击。
  const claimPending = demoSession.state.kind === 'pending';
  // 插问政策和普通提示保留退货步骤，新步骤与终态替换历史消息中的办理按钮。
  const currentReturnMessage = [...messages].reverse().find((message) =>
    message.role === 'assistant' && message.response?.status === 'return_flow' && message.response.outcome !== 'notice'
  );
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
    void startChatContext();
  }, []);

  // 清除咨询记忆：只重置本页的商品追问，历史消息、草稿与办理进度都不受影响。
  const [clearingMemory, setClearingMemory] = useState(false);
  const [memoryNotice, setMemoryNotice] = useState<string>();
  // 服务端判定句柄失效时说明本轮未续记：完整问句仍会按原意作答，
  // 但下一轮需要重新说明型号，不能静默假装旧型号仍在。
  useEffect(
    () =>
      subscribeChatContextReset(() => {
        setMemoryNotice('本次咨询未续记：之前的型号已失效，如需继续请重新说明型号。');
      }),
    []
  );
  // 页面内的清除结果按状态展示：只声明实际范围，不把失败说成服务端已删除。
  async function clearMemory() {
    if (clearingMemory) return;
    setClearingMemory(true);
    try {
      const outcome = await clearChatContext();
      setMemoryNotice(
        outcome === 'cleared'
          ? '已清除本页咨询记忆，历史消息与办理进度已保留。'
          : '本页已重置咨询记忆；服务端未确认清除，旧记录会在 30 分钟内自然过期。'
      );
    } finally {
      setClearingMemory(false);
    }
  }

  // 表单提交：阻止默认刷新，把草稿交给 useChat 的 submit 发起问答。
  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    submit();
  }

  // 按钮文案：按领取状态显示领取中、重试领取、再次领取或默认文案。
  const claimLabel = claimPending
    ? '领取中…'
    : demoSession.state.kind === 'failed'
      ? '重试领取'
      : demoSession.state.kind === 'claimed'
        ? '再次领取'
        : '领取示例订单';

  return (
      <div className="chat-page" data-testid="chat-page">
        {/* 左侧工作栏：身份、能力范围与演示订单，操作都指向真实入口。 */}
        <aside className="workbench-rail" aria-label="服务台导航">
          <div className="rail-brand">
            <span className="brand__mark" aria-hidden="true" />
            <span className="rail-brand__text">
              <strong>ShopCare</strong>
              <small>售后工作台</small>
            </span>
          </div>

          <div className="rail-section">
            <span className="rail-section__label">可用服务</span>
            <ul className="capability-list">
              <li>
                <span className="capability-list__mark" aria-hidden="true" />
                <span>政策问答</span>
                <small>结论附原文依据</small>
              </li>
              <li>
                <span className="capability-list__mark" aria-hidden="true" />
                <span>订单查询</span>
                <small>仅当前访客订单</small>
              </li>
              <li>
                <span className="capability-list__mark" aria-hidden="true" />
                <span>换货办理</span>
                <small>确认后提交</small>
              </li>
              <li>
                <span className="capability-list__mark" aria-hidden="true" />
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
              <Button block onClick={() => setDraft(`查订单 ${claimedOrder.orderId}`)}>
                查询示例订单
              </Button>
            )}
            {demoSession.state.kind === 'failed' && (
              <Alert className="rail-error" type="error" showIcon title={demoSession.state.message} />
            )}
          </div>

          <div className="rail-footnote">
            合成演示数据 · 无需模型 Key
          </div>
        </aside>

        {/* 中间会话区：消息列表与输入区同属会话纸，输入区始终是最后一个子元素。 */}
        <main className="workbench-main">
          <header className="chat-header">
            <div className="chat-header__inner">
              <div className="conversation-title">
                <span className="conversation-title__eyebrow">当前会话</span>
                <h1>售后咨询与办理</h1>
                <p>同一对话内问答、查单与办理，答复可追溯到政策原文。</p>
              </div>
              <div className="chat-header__meta">
                <span className="live-badge">
                  <span className="status-dot" aria-hidden="true" />
                  合成演示数据
                </span>
                {lastAnswer?.mode && <Tag className="mode-tag">{modeLabel(lastAnswer.mode)}</Tag>}
                <Button size="small" href="/agent" target="_blank" rel="noopener">模拟坐席</Button>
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
                {currentTicket && currentTicket.state !== 'closed' && <Button size="small" loading={ticketActionPending} onClick={() => void actOnTicket('withdraw')}>撤回交接</Button>}
                {currentTicket?.state === 'closed' && <Button size="small" loading={ticketActionPending} onClick={() => void actOnTicket('resume')}>继续原办理</Button>}
                <Button size="small" disabled={ticketActionPending} onClick={refreshTicket}>刷新状态</Button>
              </div>
            </section>
          )}

          <div className="chat-body">
            <div className="chat-sheet">
              <div className="chat-sheet__status">
                <span className="chat-sheet__status-index">01</span>
                <span>对话记录</span>
                {humanScroll.showNewMessages && <Button size="small" onClick={humanScroll.jumpToLatest}>跳到最新消息</Button>}
                <span className="chat-sheet__status-right">
                  {answeredCount > 0 ? `${answeredCount} 条带依据答复` : '等待提问'}
                </span>
              </div>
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
                      <Avatar className="msg-avatar" size={32} aria-label="助手">
                        S
                      </Avatar>
                    )}
                    <div className="msg-content">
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
                            response={message.response}
                            streamedAnswer={message.streamedAnswer}
                            draftRevision={message.draftRevision}
                            onClearDraft={clearSubmittedDraft}
                            onScrollToLatest={scrollToLatest}
                            onCancel={cancel}
                            onSend={send}
                            onAction={sendAction}
                            onClaim={demoSession.claim}
                            claimPending={claimPending}
                            returnCurrent={!handoffActive && message.id === currentReturnMessage?.id &&
                              message.id > (handoffAnchor?.afterMessageId ?? 0)}
                            returnPending={status === 'pending'}
                            onReturnSubmissionStatusChange={(status) => setReturnSubmission((previous) =>
                              // 旧摘要的迟到结果不改变后续退货消息的入口状态。
                              previous && previous.messageId > message.id ? previous : { messageId: message.id, status }
                            )}
                            traceId={message.process?.traceId}
                            onProcess={(updater) => updateMessageProcess(message.id, updater)}
                          />}
                          {message.response && message.process && <ProcessPanel process={message.process} />}
                        </>
                      )}
                      {/* 失败：FailureMessage 展示未完成问题与只重试这一轮的入口。 */}
                      {message.role === 'failure' && (
                        <>
                          <FailureMessage message={message} onRetry={retry} />
                          {message.process && <ProcessPanel process={message.process} />}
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
                          <ProcessPanel process={message.process} />
                        </>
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
                    onCarryDraft={(text) => setDraft(draft.trim() ? `${draft}\n\n${text}` : text)}
                  />
                )}
                {!handoffActive && <form onSubmit={handleSubmit} aria-label="售后问题表单">
                  {handoffClosed && <label className="handoff-composer__label" htmlFor="question">发给 AI</label>}
                  <div className="composer-row">
                    {/* 校验：status 为 invalid 时输入框标红并关联下方错误提示。 */}
                    <QuestionInput
                      id="question"
                      name="question"
                      aria-label={handoffClosed ? undefined : '你的问题'}
                      value={draft}
                      onChange={(event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setDraft(event.target.value)}
                      placeholder="输入你的售后问题，例如：换货期限是多久？"
                      autoComplete="off"
                      className={handoffClosed ? 'composer-input handoff-ai-input' : 'composer-input'}
                      status={status === 'invalid' ? 'error' : undefined}
                      aria-describedby={status === 'invalid' ? 'question-error' : undefined}
                    />
                    <Button
                      type="primary"
                      htmlType="submit"
                      className="composer-submit"
                      loading={status === 'pending'}
                      disabled={status === 'pending'}
                    >
                      {handoffClosed ? '发送' : '查询'}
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
                  <div className="composer-hints">
                    <span className="composer-hints__label">试试</span>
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
                    <Button size="small" className="prompt-chip" disabled={status === 'pending' || returnStartLocked}
                      onClick={() => sendAction({ type: 'return_start' }, '发起退货')}>
                      发起退货
                    </Button>
                    <Button size="small" className="prompt-chip" disabled={status === 'pending' || returnSubmitting}
                      onClick={() => sendAction({ type: 'return_resume' }, '继续退货')}>
                      继续退货
                    </Button>
                  </div>
                </form>}
              </div>
            </div>
          </div>
        </main>

        {/* 右侧上下文：展示当前会话的可核对信息，流程区留给后续 SSE 票填充。 */}
        <aside className="workbench-context" aria-label="会话上下文">
          <div className="context-block">
            <span className="context-block__label">会话概览</span>
            <dl className="context-stats">
              <div>
                <dt>消息轮次</dt>
                <dd className="mono">{messages.length}</dd>
              </div>
              <div>
                <dt>带依据答复</dt>
                <dd className="mono">{answeredCount}</dd>
              </div>
            </dl>
          </div>

          <div className="context-block">
            <span className="context-block__label">最近依据</span>
            {lastAnswer ? (
              <div className="context-source">
                <strong>{lastAnswer.source.title}</strong>
                <p>{lastAnswer.source.excerpt}</p>
                <span className="mono">FAQ {lastAnswer.source.id} · v{lastAnswer.source.version}</span>
              </div>
            ) : (
              <p className="rail-hint">提出政策问题后，这里会显示本轮引用的政策原文。</p>
            )}
          </div>

          <div className="context-block context-block--process">
            <span className="context-block__label">本轮处理流程</span>
            <p className="rail-hint">
              每条答复生成后，会在回复下方展开该轮实际执行的阶段与耗时。此处展示处理进度与 Trace ID。
            </p>
          </div>

          <div className="context-block">
            <span className="context-block__label">咨询记忆</span>
            <p className="rail-hint">
              本页会记住最近确认的商品，方便直接追问「它的配件呢」。清除只影响后续追问。
            </p>
            <Button
              size="small"
              loading={clearingMemory}
              disabled={clearingMemory}
              onClick={() => void clearMemory()}
            >
              清除咨询记忆
            </Button>
            {memoryNotice && (
              <p role="status" className="rail-hint" data-testid="chat-memory-notice">
                {memoryNotice}
              </p>
            )}
          </div>

          <div className="context-block">
            <span className="context-block__label">办理提示</span>
            <ul className="context-notes">
              <li>回复「继续换货」恢复当前步骤。</li>
              <li>回复「取消换货」结束办理。</li>
              <li>查单与办理仅覆盖当前访客领取的订单。</li>
            </ul>
          </div>
        </aside>
      </div>
  );
}
