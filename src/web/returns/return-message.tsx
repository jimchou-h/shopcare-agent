import { Alert, Button, Card, Descriptions, Flex, Space, Typography } from 'antd';
import type { ReturnFlowAction, ReturnFlowResponse } from '../../shared/returns';
import { SourceList } from '../exchange/exchange-message';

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
  response, current, pending, onAction, onClaim, claimPending, onHandoff
}: {
  response: ReturnFlowResponse;
  current: boolean;
  pending: boolean;
  onAction: (action: ReturnFlowAction, label: string) => void;
  onClaim: () => void;
  claimPending: boolean;
  onHandoff: () => void;
}) {
  function cancel(interactionId: string) {
    return (
      <Button size="small" disabled={pending}
        onClick={() => onAction({ type: 'return_cancel', interactionId }, '取消退货')}>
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
              <Button key={label} size="small" className="flow-option return-flow-option" disabled={pending}
                onClick={() => onAction(action, label)}>
                {label}
              </Button>
            ))}
            {cancel(response.interactionId)}
          </Flex>
        )}
      </Card>
    );
  }

  if (response.outcome === 'summary') {
    const summary = response.summary;
    return (
      <Card size="small" className="flow-card summary-card"
        title={current ? '待确认的退货摘要' : '退货资格摘要'} data-testid="return-summary">
        <Flex vertical gap={12}>
          <Descriptions size="small" column={1} items={[
            { key: 'order', label: '订单号', children: <span className="mono">{summary.orderId}</span> },
            { key: 'product', label: '商品', children: summary.productName },
            { key: 'reason', label: '原因', children: summary.reasonLabel },
            { key: 'condition', label: '商品现状', children: summary.condition },
            { key: 'shipping', label: '寄回运费', children: summary.shipping }
          ]} />
          <Typography.Text type="secondary">{summary.submissionNotice}</Typography.Text>
          <SourceList sources={summary.sources} />
          {current && <div>{cancel(response.interactionId)}</div>}
        </Flex>
      </Card>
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
            <Button size="small" disabled={pending}
              onClick={() => onAction({ type: 'return_resume' }, '重新选择退货原因')}>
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
    <Alert className="notice-card" type={response.outcome === 'cancelled' ? 'info' : 'warning'}
      title={response.message} showIcon
      action={current && response.outcome === 'session_required' && (
        <Button size="small" onClick={onClaim} loading={claimPending}>去领取示例订单</Button>
      )}
    />
  );
}
