import { Alert, Button } from 'antd';
import type { ChatMode, ChatResponse } from '../../shared/chat';
import { AddressFlowMessage } from '../address/address-message';
import type { ChatFlowAction } from './use-chat';
import { PolicyReply } from './policy-reply';
import { ChatIcon } from './chat-icon';
import { OrderMessage } from '../orders/order-message';
import { PurchaseMessage } from '../orders/purchase-message';
import { ExchangeFlowMessage, type ExchangeCardState, type ExchangeNoteInteraction, type ExchangeSubmissionStatus } from '../exchange/exchange-flow-message';
import { AfterSalesSwitchControls, AfterSalesSwitchMessage } from './after-sales-switch-message';
import { ReturnFlowMessage } from '../returns/return-message';
import type { ReturnSubmissionStatus } from '../returns/return-summary-card';
import type { TurnProcess } from './stream-decoder';

/** 页面必须让顾客看出本轮是预置、已审核问法直答、模型生成还是降级答复。 */
export function modeLabel(mode?: ChatMode): string {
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

function switchReference(response: Extract<ChatResponse, { status: 'exchange_flow' | 'return_flow' }>) {
  if (response.outcome === 'summary' && response.summary.item) return response.confirmationId;
  if (response.outcome === 'manual' && response.item) return response.interactionId;
  if (response.outcome === 'step' && response.step !== 'order' && response.item) return response.interactionId;
  return undefined;
}

export function AssistantMessage({
  feedbackToken,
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
  onProcess,
  exchangeStepSuperseded,
  exchangeActionsLocked,
  purchaseActionsLocked,
  switchActionsLocked,
  switchProposalCurrent,
  switchSourceLocked,
  exchangeNote,
  exchangeCardState,
  messageId,
  onExchangeSubmissionChange
}: {
  feedbackToken?: string;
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
  /** 当前换货步骤卡已被新卡替代，只读不可操作。 */
  exchangeStepSuperseded?: boolean;
  /** 人工接管或本页已有在途请求：换货卡片与确认入口全部暂停。 */
  exchangeActionsLocked?: boolean;
  purchaseActionsLocked?: boolean;
  switchActionsLocked?: boolean;
  switchProposalCurrent?: boolean;
  switchSourceLocked?: boolean;
  /** 当前换货原因卡的选填说明交互，由页面按 interactionId 提供。 */
  exchangeNote?: ExchangeNoteInteraction;
  /** 页面按完整消息列表推导的卡片生命周期。 */
  exchangeCardState?: ExchangeCardState;
  /** 本条助手消息标识，确认状态上报时原样带回。 */
  messageId?: number;
  /** 确认状态上报页面，统一聊天与确认的在途互斥。 */
  onExchangeSubmissionChange?: (messageId: number, status: ExchangeSubmissionStatus) => void;
}) {
  // 等待、正文到达与终态共用同一个节点，避免终态替换尚在显示的正文。
  if (!response || response.status === 'answered' || response.status === 'multi_policy' || response.status === 'insufficient_evidence') {
    const purchaseAction = response?.status === 'answered' ? response.purchaseAction : undefined;
    return (
      <>
        <PolicyReply
          feedbackToken={feedbackToken}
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
        {purchaseAction && (
          <Button
            className="purchase-lookup"
            icon={<ChatIcon name="bag" size={16} />}
            disabled={purchaseActionsLocked}
            onClick={() => onAction(purchaseAction, '查看我买过的这款')}
          >
            查看我买过的这款
          </Button>
        )}
      </>
    );
  }

  // 闲聊与投诉引导：固定短答一次展示，拉底与草稿清理由页面统一处理。
  if (response.status === 'conversation') {
    return <p className="policy-reply__text">{response.message}</p>;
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

  // 查单：订单卡片与引导归位到 orders/order-message，复用原选择器与文案。
  if (response.status === 'order_query') {
    return (
      <OrderMessage
        response={response}
        onClaim={onClaim}
        claimPending={claimPending}
        onAction={onAction}
        purchaseActionsLocked={purchaseActionsLocked}
      />
    );
  }

  if (response.status === 'purchase_query') {
    return (
      <PurchaseMessage
        response={response}
        actionsLocked={purchaseActionsLocked}
        onAction={onAction}
        onOrderSearch={() => onSend('查订单')}
      />
    );
  }

  if (response.status === 'after_sales_switch') {
    return (
      <AfterSalesSwitchMessage
        response={response}
        onSend={onSend}
        onAction={onAction}
        disabled={switchActionsLocked || (response.outcome === 'proposal' && !switchProposalCurrent)}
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
    const source = switchReference(response);
    return (
      <>
        <ReturnFlowMessage
          response={response}
          current={returnCurrent}
          pending={returnPending}
          traceId={traceId}
          onAction={onAction}
          onClaim={onClaim}
          claimPending={claimPending}
          onHandoff={() => onSend('转人工')}
          onSubmissionStatusChange={onReturnSubmissionStatusChange}
        />
        {source && returnCurrent && !switchSourceLocked && (
          <AfterSalesSwitchControls
            operation="return"
            reference={source}
            disabled={switchActionsLocked}
            onAction={onAction}
          />
        )}
      </>
    );
  }

  // 其余状态：交给 ExchangeFlowMessage 按换货办理结果渲染。
  const source = switchReference(response);
  return (
    <>
      <ExchangeFlowMessage
        response={response}
        onSend={onSend}
        onAction={onAction}
        onClaim={onClaim}
        claimPending={claimPending}
        traceId={traceId}
        onProcess={onProcess}
        stepSuperseded={exchangeStepSuperseded}
        actionsLocked={exchangeActionsLocked}
        note={exchangeNote}
        cardState={exchangeCardState}
        messageId={messageId}
        onExchangeSubmissionChange={onExchangeSubmissionChange}
      />
      {source && exchangeCardState === 'active' && !switchSourceLocked && (
        <AfterSalesSwitchControls
          operation="exchange"
          reference={source}
          disabled={switchActionsLocked}
          onAction={onAction}
        />
      )}
    </>
  );
}
