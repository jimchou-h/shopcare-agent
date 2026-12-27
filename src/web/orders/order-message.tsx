import { Alert, Button } from 'antd';
import { CommerceCard } from './commerce-card';
import type { ChatResponse } from '../../shared/chat';
import type { PurchaseAction } from '../../shared/purchases';
import { ApplicationReceipt } from '../exchange/exchange-message';
import { PurchaseLineActions } from './purchase-message';

type OrderQuery = Extract<ChatResponse, { status: 'order_query' }>;

/**
 * 查单消息：命中时展示本人订单卡片，未命中时展示查单引导。
 * 多明细回执放在对应商品行内，避免窄屏换行后看不出申请归属。
 */
export function OrderMessage({
  response,
  onClaim,
  claimPending,
  purchaseActionsLocked,
  onAction
}: {
  response: OrderQuery;
  onClaim: () => void;
  claimPending: boolean;
  purchaseActionsLocked?: boolean;
  onAction: (action: PurchaseAction, label: string) => void;
}) {
  // 单明细兼容旧回执位置；多明细回执随受理行展示。
  if (response.outcome === 'found') {
    const { items, orderId } = response.order;
    const interactionId = response.purchaseInteractionId;
    return (
      <CommerceCard
        icon="box"
        title="订单查询"
        data-testid="order-card"
        extra={<span className="commerce-status" data-testid="order-status">{response.order.status}</span>}
      >
        <div className="order-reference">
          订单号 <strong className="mono" data-testid="order-id">{orderId}</strong>
        </div>
        <ul className="purchase-list">
          {items ? items.map((item) => (
            <li key={item.itemId}>
              <div className="purchase-details__title">
                <strong data-testid="order-product">{item.productName}</strong>
                <small>第 {item.lineNumber} 项</small>
              </div>
              {interactionId && (
                <PurchaseLineActions
                  orderId={orderId}
                  item={item}
                  interactionId={interactionId}
                  disabled={purchaseActionsLocked}
                  onAction={onAction}
                />
              )}
              {response.exchanges
                ?.filter((application) => application.item?.itemId === item.itemId)
                .map((application) => (
                  <ApplicationReceipt key={application.applicationId} application={application} />
                ))}
            </li>
          )) : (
            <li><strong data-testid="order-product">{response.order.productName}</strong></li>
          )}
        </ul>
        {response.supportMessage && (
          <p className="commerce-hint" data-testid="support-message">{response.supportMessage}</p>
        )}
        {response.exchange ? (
          <ApplicationReceipt application={response.exchange} />
        ) : !interactionId && response.exchanges === undefined && (
          <p className="commerce-hint">回复「我想换货」可在对话里继续办理换货。</p>
        )}
      </CommerceCard>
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
