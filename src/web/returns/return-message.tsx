import { Alert, Button, Card, Flex, Space, Typography } from 'antd';
import type { ReturnFlowAction, ReturnFlowResponse } from '../../shared/returns';
import { SourceList } from '../exchange/exchange-message';
import { ReturnConfirmationCard, ReturnReceipt, type ReturnSubmissionStatus } from './return-summary-card';

type ReturnStep = Extract<ReturnFlowResponse, { outcome: 'step' }>;

function stepOptions(step: ReturnStep): Array<{ label: string; action: ReturnFlowAction }> {
  const { interactionId } = step;
  switch (step.step) {
    case 'order':
      return step.orders.map((order) => ({
        label: `${order.orderId} · ${order.productName} · ${order.status}`,
        action: { type: 'return_order', interactionId, orderId: order.orderId }
      }));
    case 'reason':
      return step.options.map(({ label, value }) => ({
        label, action: { type: 'return_reason', interactionId, value }
      }));
    case 'declaration':
      return step.options.map(({ label, value }) => ({
        label, action: { type: 'return_declaration', interactionId, value }
      }));
  }
}

/** 订单归属与资格由服务端确认，页面只回传当前步骤的标识和已列出的选项。 */
export function ReturnFlowMessage({
  response, current, pending, traceId, onAction, onClaim, claimPending, onHandoff, onSubmissionStatusChange
}: {
  response: ReturnFlowResponse;
  current: boolean;
  pending: boolean;
  traceId?: string;
  onAction: (action: ReturnFlowAction, label: string) => void;
  onClaim: () => void;
  claimPending: boolean;
  onHandoff: () => void;
  onSubmissionStatusChange: (status: ReturnSubmissionStatus) => void;
}) {
  function cancel(interactionId: string) {
    return (
      <Button
        size="small"
        disabled={pending}
        onClick={() => onAction({ type: 'return_cancel', interactionId }, '取消退货')}
      >
        取消退货
      </Button>
    );
  }

  if (response.outcome === 'step') {
    return (
      <Card size="small" className="flow-card" data-testid="return-step">
        {response.step !== 'order' && (
          <Typography.Text type="secondary">订单 <span className="mono">{response.orderId}</span></Typography.Text>
        )}
        <Typography.Paragraph strong>{response.message}</Typography.Paragraph>
        {current && (
          <Flex gap={8} wrap>
            {stepOptions(response).map(({ action, label }) => (
              <Button
                key={label}
                size="small"
                className="flow-option return-flow-option"
                disabled={pending}
                onClick={() => onAction(action, label)}
              >
                {label}
              </Button>
            ))}
            {cancel(response.interactionId)}
          </Flex>
        )}
      </Card>
    );
  }

  if (response.outcome === 'receipt') {
    return <ReturnReceipt applicationId={response.applicationId} />;
  }

  if (response.outcome === 'summary' || response.outcome === 'pending') {
    return (
      <ReturnConfirmationCard
        key={response.confirmationId}
        response={response}
        current={current}
        pending={pending}
        traceId={traceId}
        onSubmissionStatusChange={onSubmissionStatusChange}
        onCancel={(interactionId) => onAction({ type: 'return_cancel', interactionId }, '取消退货')}
      />
    );
  }

  if (response.outcome === 'manual') {
    return (
      <Flex vertical gap={8}>
        <Alert className="notice-card" type="info" showIcon title={response.message} />
        {response.sources.length > 0 && <SourceList sources={response.sources} />}
        {current && (
          <Space wrap>
            <Button size="small" disabled={pending} onClick={onHandoff}>转人工</Button>
            <Button
              size="small"
              disabled={pending}
              onClick={() => onAction({ type: 'return_resume' }, '重新选择退货原因')}
            >
              重新选择退货原因
            </Button>
            {cancel(response.interactionId)}
          </Space>
        )}
      </Flex>
    );
  }

  if (response.outcome === 'ineligible') {
    return (
      <Flex vertical gap={8}>
        <Alert className="notice-card" type="warning" showIcon title="暂不能申请退货" description={response.message} />
        {response.sources.length > 0 && <SourceList sources={response.sources} />}
        {current && (response.reason === 'overdue' || response.reason === 'condition_not_met') && (
          <div><Button size="small" disabled={pending} onClick={onHandoff}>转人工</Button></div>
        )}
      </Flex>
    );
  }

  return (
    <Alert
      className="notice-card"
      type={response.outcome === 'cancelled' ? 'info' : 'warning'}
      title={response.message}
      showIcon
      action={current && response.outcome === 'session_required' && (
        <Button size="small" onClick={onClaim} loading={claimPending}>去领取示例订单</Button>
      )}
    />
  );
}
