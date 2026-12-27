import { Alert, Button, Flex, Space } from 'antd';
import { CommerceCard } from '../orders/commerce-card';
import type { ReturnFlowAction, ReturnFlowResponse } from '../../shared/returns';
import { SourceList } from '../exchange/exchange-message';
import { ReturnConfirmationCard, ReturnReceipt, type ReturnSubmissionStatus } from './return-summary-card';

type ReturnStep = Extract<ReturnFlowResponse, { outcome: 'step' }>;

function stepOptions(step: ReturnStep): Array<{
  label: string;
  action: ReturnFlowAction;
  product?: string;
  status?: string;
}> {
  const { interactionId } = step;
  switch (step.step) {
    case 'order':
      return step.orders.flatMap((order) => {
        if (!order.items || order.items.length === 1) {
          return [{
            product: order.items?.[0]?.productName ?? order.productName,
            status: order.status,
            label: `${order.orderId} · ${order.items?.[0]?.productName ?? order.productName} · ${order.status}`,
            action: { type: 'return_order' as const, interactionId, orderId: order.orderId }
          }];
        }
        return order.items.map((item) => ({
          product: `第 ${item.lineNumber} 项 · ${item.productName}`,
          status: order.status,
          label: `${order.orderId} · 第 ${item.lineNumber} 项 · ${item.productName} · ${order.status}`,
          action: { type: 'return_order' as const, interactionId, orderId: order.orderId, itemId: item.itemId }
        }));
      });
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
      <CommerceCard icon="back" title="退货办理" data-testid="return-step">
        {response.step !== 'order' && (
          <div className="commerce-context">
            <span>订单 <span className="mono">{response.orderId}</span></span>
            {response.item && (
              <strong>第 {response.item.lineNumber} 项 · {response.item.productName}</strong>
            )}
          </div>
        )}
        <p className="commerce-question">{response.message}</p>
        {current && (
          <div className="commerce-actions" data-step={response.step}>
            {stepOptions(response).map(({ action, label, product, status }) => (
              <Button
                key={label}
                size="small"
                className="flow-option"
                aria-label={label}
                disabled={pending}
                onClick={() => onAction(action, label)}
              >
                {action.type === 'return_order' ? (
                  <span className="return-order">
                    <strong>{product}</strong>
                    <span className="mono">{action.orderId}</span>
                    <span className="commerce-status">{status}</span>
                  </span>
                ) : label}
              </Button>
            ))}
            {cancel(response.interactionId)}
          </div>
        )}
      </CommerceCard>
    );
  }

  if (response.outcome === 'receipt') {
    const { applicationId, orderId, item } = response;
    return <ReturnReceipt applicationId={applicationId} orderId={orderId} item={item} />;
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
        <Alert
          className="notice-card"
          type="info"
          showIcon
          title={response.message}
          description={response.orderId && response.item && (
            <span>
              {response.orderId} · 第 {response.item.lineNumber} 项 · {response.item.productName}
            </span>
          )}
        />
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
