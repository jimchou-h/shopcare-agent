import { Alert, Button, Space } from 'antd';
import { CommerceCard } from './commerce-card';
import type { OrderItem } from '../../shared/orders';
import type { AfterSalesOperation, PurchaseAction, PurchaseQueryResponse } from '../../shared/purchases';

const purchaseDate = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeZone: 'Asia/Shanghai' });

export function PurchaseLineActions({
  orderId, item, interactionId, disabled, onAction, switchOperation
}: {
  orderId: string;
  item: OrderItem;
  interactionId: string;
  disabled?: boolean;
  switchOperation?: AfterSalesOperation;
  onAction: (action: PurchaseAction, label: string) => void;
}) {
  const operations = switchOperation ? [switchOperation] : ['return', 'exchange'] as const;
  return (
    <Space className="purchase-actions" wrap>
      {operations.map((operation) => {
        const businessLabel = operation === 'return' ? '办理退货' : '办理换货';
        const label = switchOperation ? '选择这件商品' : businessLabel;
        return (
          <Button
            key={operation}
            size="small"
            disabled={disabled}
            aria-label={`${label} · ${orderId} 第 ${item.lineNumber} 项`}
            onClick={() => onAction(
              { type: 'purchase_select', interactionId, orderId, itemId: item.itemId, operation },
              `${label} · ${item.productName} · ${orderId} 第 ${item.lineNumber} 项`
            )}
          >
            {label}
          </Button>
        );
      })}
    </Space>
  );
}

export function PurchaseMessage({
  response, actionsLocked, onAction, onOrderSearch
}: {
  response: PurchaseQueryResponse;
  actionsLocked?: boolean;
  onAction: (action: PurchaseAction, label: string) => void;
  onOrderSearch: () => void;
}) {
  if (response.outcome !== 'matches') {
    return (
      <Alert
        className="notice-card"
        type="info"
        showIcon
        title={response.message}
        action={response.outcome === 'no_matches'
          ? <Button size="small" onClick={onOrderSearch}>按单号查订单</Button>
          : undefined}
      />
    );
  }
  return (
    <CommerceCard icon="history" title="购买记录" extra={`共 ${response.records.length} 条`}>
      <ul className="purchase-list">
        {response.records.map(({ orderId, item, status, signedAt, purchasedAt }) => {
          const showPurchaseDate = Boolean(response.switchOperation) || signedAt === null;
          const date = showPurchaseDate ? purchasedAt : signedAt;
          return (
            <li key={`${orderId}:${item.itemId}`}>
              <div className="purchase-details">
                <div className="purchase-details__title">
                  <strong>{item.productName}</strong>
                  <span>{status}</span>
                </div>
                <div className="purchase-details__meta">
                  <span>第 {item.lineNumber} 项</span>
                  <span>{orderId}</span>
                  <span>{showPurchaseDate ? '购买于' : '签收于'} {purchaseDate.format(date ?? purchasedAt)}</span>
                </div>
              </div>
              <PurchaseLineActions
                orderId={orderId}
                item={item}
                interactionId={response.interactionId}
                switchOperation={response.switchOperation}
                disabled={actionsLocked}
                onAction={onAction}
              />
            </li>
          );
        })}
      </ul>
    </CommerceCard>
  );
}
