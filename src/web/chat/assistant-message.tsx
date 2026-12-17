import {
  Alert,
  Button,
  Card,
  Descriptions,
  Flex,
  Space,
  Tag,
  Typography
} from 'antd';
import type { ChatMode, ChatResponse, ExchangeFlowAction } from '../../shared/chat';
import { AddressFlowMessage } from '../address/address-message';
import type { ChatFlowAction } from './use-chat';
import { PolicyReply } from './policy-reply';
import {
  ApplicationReceipt,
  ExchangeSummaryCard,
  SourceList
} from '../exchange/exchange-message';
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

export function AssistantMessage({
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
