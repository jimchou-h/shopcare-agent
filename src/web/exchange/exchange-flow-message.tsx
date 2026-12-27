import { Alert, Button, Flex, Input, Typography } from 'antd';
import { CommerceCard } from '../orders/commerce-card';
import type { ChatResponse, ExchangeFlowAction } from '../../shared/chat';
import { ApplicationReceipt, ExchangeSummaryCard, SourceList } from './exchange-message';
import type { TurnProcess } from '../chat/stream-decoder';

type ExchangeFlow = Extract<ChatResponse, { status: 'exchange_flow' }>;

/**
 * 页面按整段对话推导的换货卡生命周期。只有 active 允许推进，
 * 其余状态都保留展示但关闭全部操作入口。
 */
export type ExchangeCardState = 'active' | 'submitting' | 'completed' | 'superseded' | 'paused' | 'expired';

/** 摘要确认的本页状态，由卡片上报给页面统一管理在途互斥。 */
export type ExchangeSubmissionStatus = 'submitting' | 'settled' | 'submitted' | 'invalid';

/**
 * 原因卡内的选填说明交互。草稿只放在页面内存，按 interactionId 归属到具体卡片。
 */
export interface ExchangeNoteInteraction {
  /** 本卡未提交的说明草稿。 */
  draft: string;
  /** 「其他原因」说明框是否展开。 */
  expanded: boolean;
  onChange: (text: string) => void;
  onToggle: () => void;
  /** 本卡动作正在提交：锁定本卡提交内容，聊天草稿仍可编辑。 */
  submitting: boolean;
  /** 本页已有其它在途请求：禁止第二次发送，但不锁定两处草稿。 */
  actionsLocked: boolean;
  /** 服务端字段校验失败：在原卡提示修正，不重放被拒原文。 */
  fieldError?: string;
  /** 本卡是当前唯一可操作卡片。 */
  current: boolean;
  /** 从历史卡定位到当前卡。 */
  onLocateLatest: () => void;
}

export function ExchangeFlowMessage({
  response,
  onSend,
  onAction,
  onClaim,
  claimPending,
  traceId,
  onProcess,
  stepSuperseded,
  actionsLocked,
  note,
  cardState,
  messageId,
  onExchangeSubmissionChange
}: {
  response: ExchangeFlow;
  onSend: (question: string) => void;
  onAction: (action: ExchangeFlowAction, label: string) => void;
  onClaim: () => void;
  claimPending: boolean;
  traceId?: string;
  onProcess?: (updater: (current: TurnProcess | undefined) => TurnProcess) => void;
  /** 本卡已被同一步的新卡替代：只读、不可推进、不可重试。 */
  stepSuperseded?: boolean;
  /** 人工接管期间步骤和摘要的操作入口全部暂停。 */
  actionsLocked?: boolean;
  /** 当前卡的选填说明交互；非当前步骤或旧客户端响应可缺省。 */
  note?: ExchangeNoteInteraction;
  /** 页面按完整消息列表推导的卡片生命周期；缺省时按本卡自身属性推断。 */
  cardState?: ExchangeCardState;
  /** 本条助手消息的标识，确认状态上报时原样带回。 */
  messageId?: number;
  /** 确认状态上报到页面，用于聊天与确认双向互斥。 */
  onExchangeSubmissionChange?: (messageId: number, status: ExchangeSubmissionStatus) => void;
}) {
  // 换货分支：按办理结果分别渲染步骤引导、摘要、不可换货、已提交、通知和需领取会话。
  switch (response.outcome) {
    // 步骤分支：展示当前办理步骤与选项按钮，引导用户完成换货。
    case 'step': {
      const step = response;
      const state: ExchangeCardState = cardState ?? (stepSuperseded ? 'superseded' : 'active');
      const readOnly = Boolean(stepSuperseded) ||
        state === 'superseded' || state === 'completed' || state === 'expired';
      const locked = readOnly || Boolean(actionsLocked) || Boolean(note?.submitting) ||
        Boolean(note?.actionsLocked) || state === 'paused' || state === 'submitting';
      // 聊天在途时草稿仍可编辑；人工接管和本卡提交中才锁定字段。
      const noteDisabled = readOnly || Boolean(actionsLocked) || Boolean(note?.submitting) || state === 'submitting';
      const reasonStep = step.step === 'reason' && Boolean(step.interactionId);

      // 按钮提交绑定本轮步骤的交互标识；标识缺失时才退回文本，兼容旧响应。
      function selectOption(option: string) {
        if (locked) return;
        // 无标识：旧响应没有交互标识，退回按文本提交选项。
        if (!step.interactionId) {
          onSend(option);
          return;
        }
        // 原因步骤：质量问题一步提交；其他原因只展开说明框，不发请求。
        if (step.step === 'reason') {
          if (option === '其他原因') {
            note?.onToggle();
            return;
          }
          // 改选质量问题：收起说明框，未提交的说明不随动作发送或保存。
          note?.onChange('');
          if (note?.expanded) note.onToggle();
          onAction(
            {
              type: 'exchange_reason',
              interactionId: step.interactionId,
              value: 'quality'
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
        <div data-testid="exchange-card" data-card-state={state}>
          <CommerceCard
            icon="swap"
            title="换货办理"
            extra="本地引导"
            data-testid="exchange-step"
            data-superseded={stepSuperseded ? 'true' : undefined}
            data-current-step={note?.current ? 'true' : undefined}
          >
            <div className="commerce-context">
              <span>示例订单 · <span className="mono">{step.orderId}</span></span>
              {step.item && (
                <strong data-testid="exchange-step-item">
                  第 {step.item.lineNumber} 件 · {step.item.productName}
                </strong>
              )}
            </div>
            <Typography.Paragraph strong data-testid="exchange-step-message" className="commerce-question">
              {step.message}
            </Typography.Paragraph>
            {/* 已记录的原因说明随申报步骤回读，按纯文本展示。 */}
            {step.step === 'declaration' && step.reasonNote && (
            <Typography.Paragraph
              type="secondary"
              data-testid="declaration-reason-note"
              style={{ margin: '0 0 8px', whiteSpace: 'pre-wrap' }}
            >
              其他原因说明：{step.reasonNote}
            </Typography.Paragraph>
          )}
            <div className="commerce-actions">
              {step.options.map((option) => (
                <Button
                  key={option}
                  size="small"
                  className="flow-option"
                  disabled={locked}
                  aria-expanded={option === '其他原因' && reasonStep ? Boolean(note?.expanded) : undefined}
                  onClick={() => selectOption(option)}
                >
                  {option}
                </Button>
            ))}
            </div>
            {/* 其他原因：就地展开选填说明，不触发聊天框，也不发出任何请求。 */}
            {reasonStep && note?.expanded && (
            <div className="reason-note" data-testid="reason-note" style={{ marginTop: 10 }}>
              <label
                htmlFor={`reason-note-${step.interactionId}`}
                data-testid="reason-note-label"
                style={{ display: 'block', fontSize: 12, marginBottom: 4 }}
              >
                选填 · 将随申请保存 · 请勿填写个人信息
              </label>
              <Input.TextArea
                id={`reason-note-${step.interactionId}`}
                data-testid="reason-note-input"
                aria-label="其他原因说明"
                value={note.draft}
                onChange={(event) => note.onChange(event.target.value)}
                onKeyDown={(event) => {
                  // 回车与输入法组合都不冒泡到聊天表单，也不插入换行。
                  if (event.key === 'Enter' && !(event.nativeEvent as KeyboardEvent).isComposing) {
                    event.preventDefault();
                    event.stopPropagation();
                  }
                }}
                disabled={noteDisabled}
                rows={3}
                style={{ whiteSpace: 'pre-wrap' }}
              />
              {note.fieldError && (
                <Alert
                  type="error"
                  showIcon
                  data-testid="reason-note-error"
                  title={note.fieldError}
                  style={{ marginTop: 8 }}
                />
              )}
              <Button
                type="primary"
                size="small"
                data-testid="reason-note-next"
                disabled={locked}
                onClick={() => {
                  if (locked) return;
                  const reasonNote = note.draft.trim();
                  onAction(
                    {
                      type: 'exchange_reason',
                      interactionId: step.interactionId!,
                      value: 'other',
                      ...(reasonNote ? { reasonNote } : {})
                    },
                    '其他原因'
                  );
                }}
                style={{ marginTop: 8 }}
              >
                下一步
              </Button>
            </div>
          )}
            {/* 返回修改只撤销旧进度，不带新原因或说明；成功后必须重新申报。 */}
            {step.step === 'declaration' && step.interactionId && (
            <div data-testid="exchange-edit-reason" style={{ marginTop: 10 }}>
              <Typography.Paragraph type="secondary" style={{ margin: '0 0 6px', fontSize: 12 }}>
                修改后需重新申报，原摘要将失效
              </Typography.Paragraph>
              <Button
                size="small"
                data-testid="edit-reason"
                className="edit-reason"
                disabled={locked}
                onClick={() => {
                  if (locked) return;
                  onAction(
                    { type: 'exchange_edit_reason', interactionId: step.interactionId! },
                    '返回修改原因'
                  );
                }}
              >
                返回修改原因
              </Button>
            </div>
          )}
            <Typography.Paragraph type="secondary" style={{ margin: '10px 0 0', fontSize: 12 }}>
              {stepSuperseded
              ? '已移至最新卡片，请在最新卡片继续办理。'
              : '回复「继续换货」恢复当前步骤，回复「取消换货」结束办理。'}
            </Typography.Paragraph>
            {stepSuperseded && (
            <Button type="link" size="small" data-testid="locate-latest-step" onClick={note?.onLocateLatest}>
              定位到最新卡片
            </Button>
          )}
          </CommerceCard>
        </div>
      );
    }
    // 摘要分支：复用 ExchangeSummaryCard，让用户确认后再提交换货申请。
    case 'summary':
      return (
        <div data-testid="exchange-card" data-card-state={cardState ?? 'active'}>
          <ExchangeSummaryCard
            confirmationId={response.confirmationId}
            summary={response.summary}
            expiresAt={response.expiresAt}
            traceId={traceId}
            actionsLocked={actionsLocked}
            cardState={cardState}
            messageId={messageId}
            onExchangeSubmissionChange={onExchangeSubmissionChange}
            onProcess={onProcess}
            // 确认标识只用于核对要撤销的摘要，不能被借去提交申请。
            onEditReason={() => onAction(
              { type: 'exchange_edit_reason', confirmationId: response.confirmationId },
              '返回修改原因'
            )}
          />
        </div>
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
        <div data-testid="exchange-card" data-card-state={cardState ?? 'completed'}>
          <Flex vertical gap={8} data-testid="exchange-flow-message">
            <Typography.Text>{response.message}</Typography.Text>
            <ApplicationReceipt application={response.application} />
          </Flex>
        </div>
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
