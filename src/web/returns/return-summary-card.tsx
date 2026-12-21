import { useState } from 'react';
import { Alert, Button, Card, Descriptions, Flex, Space, Typography } from 'antd';
import { TRACE_HEADER } from '../../shared/chat-stream';
import { returnConfirmResponseSchema, type ReturnConfirmResponse, type ReturnFlowResponse } from '../../shared/returns';
import { SourceList } from '../exchange/exchange-message';

type ReturnConfirmation = Extract<ReturnFlowResponse, { outcome: 'summary' | 'pending' }>;
export type ReturnSubmissionStatus = 'submitting' | 'result_unknown' | 'settled';

const RESULT_UNKNOWN = {
  status: 'result_unknown',
  message: '暂未收到退货回执，可以核对提交结果。'
} as const;

/** 已提交的回执保留业务编号，审核仍由商家处理。 */
export function ReturnReceipt({ applicationId }: { applicationId: string }) {
  return (
    <Alert
      className="receipt-card"
      type="success"
      showIcon
      data-testid="return-receipt"
      title={<>退货申请已提交 · <span className="mono">{applicationId}</span></>}
      description="商家仍需审核退货申请。"
    />
  );
}

/** 仅在顾客主动确认或核对时提交该次操作的确认标识。 */
export function ReturnConfirmationCard({
  response, current, pending, traceId, onCancel, onSubmissionStatusChange
}: {
  response: ReturnConfirmation;
  current: boolean;
  pending: boolean;
  traceId?: string;
  onCancel: (interactionId: string) => void;
  onSubmissionStatusChange: (status: ReturnSubmissionStatus) => void;
}) {
  const [result, setResult] = useState<ReturnConfirmResponse>();
  const [submitting, setSubmitting] = useState(false);
  const busy = pending || submitting;

  async function confirm() {
    if (!current || busy) return;
    setSubmitting(true);
    onSubmissionStatusChange('submitting');
    let nextResult: ReturnConfirmResponse;
    try {
      const headers = new Headers({ 'content-type': 'application/json' });
      if (traceId) headers.set(TRACE_HEADER, traceId);
      const reply = await fetch('/api/returns/confirm', {
        method: 'POST',
        headers,
        body: JSON.stringify({ confirmationId: response.confirmationId })
      });
      const parsed = returnConfirmResponseSchema.parse(await reply.json());
      nextResult = reply.ok || parsed.status !== 'submitted' ? parsed : RESULT_UNKNOWN;
    } catch {
      nextResult = RESULT_UNKNOWN;
    }
    setResult(nextResult);
    setSubmitting(false);
    onSubmissionStatusChange(nextResult.status === 'result_unknown' ? 'result_unknown' : 'settled');
  }

  if (result?.status === 'submitted') {
    return <ReturnReceipt applicationId={result.applicationId} />;
  }

  if (result?.status === 'rejected') {
    return <Alert className="notice-card" type="warning" showIcon title={result.message} />;
  }

  if (result?.status === 'result_unknown' || response.outcome === 'pending') {
    const restoredMessage = response.outcome === 'pending' ? response.message : undefined;
    return (
      <Alert
        className="notice-card"
        type="warning"
        showIcon
        title={result?.message ?? restoredMessage}
        action={current && (
          <Button size="small" loading={submitting} disabled={busy} onClick={() => void confirm()}>
            核对提交结果
          </Button>
        )}
      />
    );
  }

  const { summary } = response;
  return (
    <Card
      size="small"
      className="flow-card summary-card"
      title={current ? '待确认的退货摘要' : '退货资格摘要'}
      data-testid="return-summary"
    >
      <Flex vertical gap={12}>
        <Descriptions
          size="small"
          column={1}
          items={[
          { key: 'order', label: '订单号', children: <span className="mono">{summary.orderId}</span> },
          { key: 'product', label: '商品', children: summary.productName },
          { key: 'reason', label: '原因', children: summary.reasonLabel },
          { key: 'condition', label: '商品现状', children: summary.condition },
          { key: 'shipping', label: '寄回运费', children: summary.shipping }
        ]}
        />
        <Typography.Text type="secondary">{summary.submissionNotice}</Typography.Text>
        <SourceList sources={summary.sources} />
        {current && (
          <Space wrap>
            <Button
              type="primary"
              size="small"
              loading={submitting}
              disabled={busy}
              onClick={() => void confirm()}
            >
              确认提交
            </Button>
            <Button size="small" disabled={busy} onClick={() => onCancel(response.interactionId)}>取消退货</Button>
          </Space>
        )}
      </Flex>
    </Card>
  );
}
