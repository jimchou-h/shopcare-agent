import { Alert, Button, Card, Descriptions, Space, Tag, Typography } from 'antd';
import type { ChatResponse } from '../../shared/chat';
import { ApplicationReceipt } from '../exchange/exchange-message';

type OrderQuery = Extract<ChatResponse, { status: 'order_query' }>;

/**
 * 查单消息：命中时展示本人订单卡片，未命中时展示查单引导。
 * 卡片与回执沿用原选择器与文案，只按消息类型归位到订单目录。
 */
export function OrderMessage({
  response,
  onClaim,
  claimPending
}: {
  response: OrderQuery;
  onClaim: () => void;
  claimPending: boolean;
}) {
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
        {response.supportMessage && (
          <p className="order-card__support" data-testid="support-message">{response.supportMessage}</p>
        )}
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
