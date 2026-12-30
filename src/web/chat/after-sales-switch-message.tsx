import { Alert, Button, Space } from 'antd';
import type { AfterSalesSwitchResponse } from '../../shared/chat';
import type { ReturnFlowAction } from '../../shared/returns';
import type { AfterSalesOperation, AfterSalesSwitchAction } from '../../shared/purchases';
import { CommerceCard } from '../orders/commerce-card';

const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeZone: 'Asia/Shanghai' });
const operationLabel: Record<AfterSalesOperation, string> = { exchange: '换货', return: '退货' };
const stepLabel = { order: '选择商品', reason: '选择原因', declaration: '申报商品现状', confirmation: '待确认' };

interface Controls {
  disabled?: boolean;
  onAction: (action: AfterSalesSwitchAction | ReturnFlowAction, label: string) => void;
}

export function AfterSalesSwitchControls({ operation, reference, disabled, onAction }: Controls & {
  operation: AfterSalesOperation;
  reference: string;
}) {
  const label = operation === 'exchange' ? '改办退货' : '改办换货';
  return (
    <Space className="purchase-actions after-sales-switch-controls" wrap>
      <Button
        size="small"
        disabled={disabled}
        onClick={() => onAction({ type: 'after_sales_switch_request', sourceActionId: reference }, label)}
      >
        {label}
      </Button>
      <Button
        size="small"
        disabled={disabled}
        onClick={() => onAction({ type: 'after_sales_switch_items', sourceActionId: reference }, '换一件商品')}
      >
        换一件商品
      </Button>
    </Space>
  );
}

function PurchaseIdentity({ purchase }: { purchase: Extract<AfterSalesSwitchResponse, { outcome: 'proposal' }>['targetFlow'] }) {
  return (
    <div className="purchase-details">
      <div className="purchase-details__title">
        <strong>{purchase.item.productName}</strong>
        <span>{operationLabel[purchase.operation]}</span>
      </div>
      <div className="purchase-details__meta">
        <span>{purchase.orderId}</span>
        <span>第 {purchase.item.lineNumber} 项</span>
        <span>购于 {date.format(purchase.purchasedAt)}</span>
      </div>
    </div>
  );
}

export function AfterSalesSwitchMessage({ response, disabled, onAction, onSend }: Controls & {
  response: AfterSalesSwitchResponse;
  onSend: (question: string) => void;
}) {
  if (response.outcome !== 'proposal') {
    const current = response.outcome === 'switched' ? response.current : undefined;
    const canResume = response.outcome === 'pending' || (response.outcome === 'switched' && !response.progress && current);
    const resumeLabel = current?.operation === 'exchange' ? '继续换货' : '继续退货';
    function resume() {
      if (current?.operation === 'exchange') onSend(resumeLabel);
      else onAction({ type: 'return_resume' }, resumeLabel);
    }
    return (
      <Alert
        className="notice-card"
        type="info"
        showIcon
        title={response.message}
        description={canResume && current && `当前办理：${operationLabel[current.operation]} · ${stepLabel[current.step]}`}
        action={canResume && <Button size="small" disabled={disabled} onClick={resume}>{resumeLabel}</Button>}
      />
    );
  }
  const { proposalId, sourceFlow, targetFlow, message } = response;
  return (
    <CommerceCard
      icon="history"
      title="确认切换办理"
      className="after-sales-switch-proposal"
      data-testid="after-sales-switch-proposal"
    >
      <div className="after-sales-switch-details">
        <strong>当前办理 · {stepLabel[sourceFlow.step]}</strong>
        <PurchaseIdentity purchase={sourceFlow} />
      </div>
      <div className="after-sales-switch-details">
        <strong>准备改为</strong>
        <PurchaseIdentity purchase={targetFlow} />
      </div>
      <p className="after-sales-switch-notice">{message}</p>
      <Space className="purchase-actions" wrap>
        <Button
          danger
          type="primary"
          disabled={disabled}
          onClick={() => onAction({ type: 'after_sales_switch_confirm', proposalId }, '取消原办理并切换')}
        >
          取消原办理并切换
        </Button>
        <Button
          disabled={disabled}
          onClick={() => onAction({ type: 'after_sales_switch_keep', proposalId }, '保留当前办理')}
        >
          保留当前办理
        </Button>
      </Space>
    </CommerceCard>
  );
}
