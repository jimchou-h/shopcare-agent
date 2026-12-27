import { useCallback, useSyncExternalStore, useState } from 'react';
import { Alert, Button, Card, Descriptions, Flex } from 'antd';
import { ApplicationCard, CommerceCard } from '../orders/commerce-card';
import {
  exchangeConfirmResponseSchema,
  exchangeErrorResponseSchema,
  type ExchangeApplication,
  type ExchangeSummary
} from '../../shared/exchange';
import type { FaqSource } from '../../shared/faq';
import { TRACE_HEADER, type ChatStreamEvent } from '../../shared/chat-stream';
import { mergeTurnProcess, type TurnProcess } from '../chat/stream-decoder';
import type { ExchangeCardState, ExchangeSubmissionStatus } from './exchange-flow-message';

const DEFAULT_FAILURE_MESSAGE = '换货服务暂时不可用，请稍后重试。';

type SummaryState =
  | { kind: 'idle' }
  | { kind: 'pending' }
  | { kind: 'submitted'; application: ExchangeApplication }
  | { kind: 'ineligible'; message: string; sources: FaqSource[] }
  | { kind: 'notice'; message: string }
  | { kind: 'failed'; message: string };

/** 只携带服务端应用文案，避免把网络异常等技术细节直接展示给顾客。 */
class SummaryRequestError extends Error {}

/** 错误文案：用约定结构解析响应，结构不符时退回通用文案，避免泄露技术细节。 */
async function readErrorMessage(response: Response): Promise<string> {
  try {
    // 解析：exchangeErrorResponseSchema 只提取服务端应用文案，异常结构不让它影响页面渲染。
    const parsed = exchangeErrorResponseSchema.safeParse(await response.json());
    // 命中：结构合法时展示服务端原因，否则继续走通用兜底文案。
    if (parsed.success) {
      return parsed.data.message;
    }
  } catch {
    // 响应体不是约定的错误结构时保留通用文案。
  }
  return DEFAULT_FAILURE_MESSAGE;
}

/** 政策出处统一用 antd 卡片呈现，便于问答与换货消息复用。 */
export function SourceList({ sources }: { sources: FaqSource[] }) {
  return (
    <Flex vertical gap={8} className="source-list" data-testid="exchange-sources">
      {sources.map((source) => (
        <Card
          key={source.id}
          size="small"
          type="inner"
          className="source-stub"
          title={<span className="source-stub__title" data-testid="source-title">{source.title}</span>}
        >
          {/* 依据存根：原文摘录与单据元数据分层，元数据用等宽字便于核对版本。 */}
          <p className="source-stub__excerpt" data-testid="source-excerpt">
            {source.excerpt}
          </p>
          <div className="source-stub__meta">
            <span className="stamp-dot" aria-hidden="true" />
            {source.kind === 'product'
              ? `商品资料 ${source.model ?? source.productId ?? source.id} · 版本 ${source.version}`
              : `FAQ ${source.id} · 语料版本 ${source.version}`}
          </div>
        </Card>
      ))}
    </Flex>
  );
}

/** 已受理的换货申请回执；消息与订单查询共用。 */
export function ApplicationReceipt({ application }: { application: ExchangeApplication }) {
  return (
    <ApplicationCard kind="exchange" applicationId={application.applicationId}>
      {application.item && (
        <div data-testid="exchange-receipt-item">
          {application.orderId} · 第 {application.item.lineNumber} 件
          {' · '}{application.item.productName}
        </div>
      )}
      {application.reasonNote && (
        <div data-testid="receipt-reason-note" style={{ whiteSpace: 'pre-wrap' }}>
          其他原因说明：{application.reasonNote}
        </div>
      )}
    </ApplicationCard>
  );
}

/**
 * 对话消息中的待确认摘要。
 *
 * 确认只发送不带业务含义的摘要标识，订单、原因与申报由服务端摘要还原；
 * 失败时保留原确认标识供重试，重复提交由服务端幂等保证。
 */
export function ExchangeSummaryCard({
  confirmationId,
  summary,
  expiresAt,
  traceId,
  actionsLocked,
  cardState,
  messageId,
  onExchangeSubmissionChange,
  onProcess,
  onEditReason
}: {
  confirmationId: string;
  summary: ExchangeSummary;
  /** 摘要截止时间；传入且已过期时确认与修改入口只读，避免旧卡显示可点按钮。 */
  expiresAt?: number;
  traceId?: string;
  /** 人工接管期间禁止确认、重试与返回修改。 */
  actionsLocked?: boolean;
  /** 页面推导的卡片生命周期；非 active 时所有操作入口只读。 */
  cardState?: ExchangeCardState;
  /** 本条助手消息标识，确认状态上报时原样带回。 */
  messageId?: number;
  /** 确认状态上报页面，统一聊天与确认的在途互斥。 */
  onExchangeSubmissionChange?: (messageId: number, status: ExchangeSubmissionStatus) => void;
  onProcess?: (updater: (current: TurnProcess | undefined) => TurnProcess) => void;
  /** 有效摘要可返回原因步骤；不传时不展示修改入口（如旧预览摘要）。 */
  onEditReason?: () => void;
}) {
  const [state, setState] = useState<SummaryState>({ kind: 'idle' });
  // 摘要过期后只读：服务端也会拒绝过期确认，页面提前禁用避免顾客点了才报错。
  // 有效期可能在停留页面期间跨过，所以到点主动重渲染，而不是只在初次渲染时判断。
  const subscribeToExpiry = useCallback((notify: () => void) => {
    if (expiresAt === undefined || expiresAt <= Date.now()) return () => undefined;
    const timer = window.setTimeout(notify, expiresAt - Date.now());
    return () => window.clearTimeout(timer);
  }, [expiresAt]);
  const isExpired = useCallback(() => {
    return expiresAt !== undefined && expiresAt <= Date.now();
  }, [expiresAt]);
  const expired = useSyncExternalStore(subscribeToExpiry, isExpired);
  const locked = Boolean(actionsLocked) || expired || (cardState !== undefined && cardState !== 'active');
  // 状态变化只上报一次，页面按消息 id 记录，避免本卡内部状态与整页生命周期脱节。
  const report = (status: ExchangeSubmissionStatus): void => {
    if (messageId !== undefined) onExchangeSubmissionChange?.(messageId, status);
  };

  async function requestConfirm() {
    // 人工接管、摘要过期或整页已有在途请求时，即使迟到点击也不发确认。
    if (locked || state.kind === 'pending') return;
    // 状态：提交前进入 pending，让确认按钮显示加载并禁用重复点击。
    setState({ kind: 'pending' });
    report('submitting');
    const requestTraceId = traceId ?? 'a'.repeat(32);
    const startedAt = performance.now();
    let settled = false;
    const settle = (status: 'completed' | 'failed', outcome: string): void => {
      if (settled) {
        return;
      }
      settled = true;
      onProcess?.((current) => {
        const stages = current?.stages ?? [];
        const previous = [...stages].reverse().find((stage) => stage.stage === 'business.exchange_confirm');
        const sequence = previous?.sequence ?? stages.reduce((max, stage) => Math.max(max, stage.sequence), -1) + 1;
        const event: ChatStreamEvent = {
          type: 'stage',
          sequence,
          stage: 'business.exchange_confirm',
          status,
          traceId: requestTraceId,
          durationMs: Number((performance.now() - startedAt).toFixed(3)),
          attributes: { outcome }
        };
        const merged = mergeTurnProcess(current, [event], requestTraceId);
        merged.totalMs = Number((performance.now() - startedAt).toFixed(3));
        merged.endedStatus = status === 'failed' ? 'failed' : 'completed';
        return merged;
      });
    };
    onProcess?.((current) => {
      const stages = current?.stages ?? [];
      const sequence = stages.reduce((max, stage) => Math.max(max, stage.sequence), -1) + 1;
      const event: ChatStreamEvent = {
        type: 'stage',
        sequence,
        stage: 'business.exchange_confirm',
        status: 'running',
        traceId: requestTraceId,
        attributes: {}
      };
      return mergeTurnProcess(current, [event], requestTraceId);
    });
    try {
      // 确认提交：POST /api/exchange/confirm，只发送无业务含义的 confirmationId，
      // 订单、原因与申报由服务端按摘要还原，重复提交由服务端幂等保证。
      const response = await fetch('/api/exchange/confirm', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [TRACE_HEADER]: requestTraceId
        },
        body: JSON.stringify({ confirmationId })
      });
      // 失败响应：readErrorMessage 提取服务端文案并转成受控错误，不展示技术细节。
      if (!response.ok) {
        settle('failed', 'error');
        throw new SummaryRequestError(await readErrorMessage(response));
      }

      // 响应校验：exchangeConfirmResponseSchema.parse 保证结果结构合法，异常结构走失败分支。
      const parsed = exchangeConfirmResponseSchema.parse(await response.json());
      settle('completed', parsed.outcome);
      // 已受理：服务端确认提交成功，切到回执状态并结束后续判断。
      if (parsed.outcome === 'submitted') {
        setState({ kind: 'submitted', application: parsed.application });
        report('submitted');
        return;
      }
      // 不符合：服务端判定不可换货，展示原因与对应政策出处。
      if (parsed.outcome === 'ineligible') {
        setState({ kind: 'ineligible', message: parsed.message, sources: parsed.sources });
        report('invalid');
        return;
      }
      // 其它结果（过期、被替代、无效标识等）：按 notice 展示服务端提示文案，结束本次办理。
      setState({ kind: 'notice', message: parsed.message });
      report('invalid');
    } catch (error) {
      // 失败兜底：结果未知，只保留本卡原确认标识的重试，不结束生命周期。
      settle('failed', 'error');
      setState({
        kind: 'failed',
        message: error instanceof SummaryRequestError ? error.message : DEFAULT_FAILURE_MESSAGE
      });
      report('settled');
    }
  }

  // 已提交分支：展示换货申请回执，避免用户重复办理。
  if (state.kind === 'submitted') {
    return <ApplicationReceipt application={state.application} />;
  }

  // 不符合分支：展示警告说明与政策出处卡片。
  if (state.kind === 'ineligible') {
    return (
      <Flex vertical gap={8} data-testid="exchange-ineligible">
        <Alert className="notice-card" type="warning" showIcon title="暂不能申请换货" description={state.message} />
        <SourceList sources={state.sources} />
      </Flex>
    );
  }

  // 提示/失败分支：展示服务端文案，只有 failed 时额外给出重试按钮。
  if (state.kind === 'notice' || state.kind === 'failed') {
    return (
      <Alert
        className="notice-card"
        type="warning"
        showIcon
        data-testid="exchange-notice"
        title={state.message}
        action={
          // 失败分支：重试复用同一 confirmationId，由服务端幂等保证不会重复受理。
          state.kind === 'failed' ? (
            <Button size="small" disabled={locked} onClick={() => { requestConfirm(); }}>
              重试
            </Button>
          ) : undefined
        }
      />
    );
  }

  // 待确认分支：展示订单、原因、配送说明与出处，提供确认提交入口。
  return (
    <CommerceCard icon="doc" className="summary-card" title="待确认的换货申请" data-testid="exchange-summary">
      <Descriptions
        size="small"
        column={1}
        items={[
          { key: 'order', label: '订单号', children: <span className="mono">{summary.orderId}</span> },
          {
            key: 'product',
            label: '商品',
            children: summary.item ? (
              <span data-testid="exchange-summary-item">
                第 {summary.item.lineNumber} 件 · {summary.item.productName}
              </span>
            ) : summary.productName
          },
          {
            key: 'reason',
            label: '换货原因',
            children: (
              <span data-testid="exchange-reason-label">{summary.reasonLabel}</span>
            )
          },
          // 未填写时不生成说明行；标记字符由 React 转义为普通文本。
          ...(summary.reasonNote ? [{
            key: 'reasonNote',
            label: '其他原因说明',
            children: (
              <span data-testid="exchange-reason-note" style={{ whiteSpace: 'pre-wrap' }}>
                {summary.reasonNote}
              </span>
            )
          }] : [])
        ]}
      />
      <Alert
        className="notice-card notice-card--info"
        type="info"
        data-testid="exchange-shipping"
        title={summary.shipping.note}
        style={{ margin: '12px 0' }}
      />
      <SourceList sources={summary.sources} />
      {expired && (
        <Alert
          className="notice-card"
          type="warning"
          showIcon
          data-testid="exchange-summary-expired"
          title="该换货摘要已超过有效期，请回复「我要换货」重新核对。"
          style={{ marginTop: 12 }}
        />
      )}
      {onEditReason && !expired && (
        <p className="commerce-hint">修改后需重新申报，原摘要将失效</p>
      )}
      <div className="commerce-actions commerce-actions--confirm">
        <Button
          type="primary"
          loading={state.kind === 'pending'}
          disabled={state.kind === 'pending' || locked}
          onClick={() => { requestConfirm(); }}
        >
          确认提交
        </Button>
        {onEditReason && !expired && (
          <Button
            data-testid="exchange-edit-reason"
            disabled={state.kind === 'pending' || locked}
            onClick={onEditReason}
          >
            返回修改原因
          </Button>
        )}
      </div>
    </CommerceCard>
  );
}
