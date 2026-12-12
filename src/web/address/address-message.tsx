import { useState } from 'react';
import type { AddressFlowAction } from '../../shared/chat';
import { Alert, Button, Card, Descriptions, Flex, Typography } from 'antd';
import {
  addressConfirmResponseSchema,
  addressErrorResponseSchema,
  type AddressChange,
  type AddressChangeSummary
} from '../../shared/address';
import { SourceList } from '../exchange/exchange-message';

const DEFAULT_FAILURE_MESSAGE = '改地址服务暂时不可用，请稍后重试。';

type SummaryState =
  | { kind: 'idle' }
  | { kind: 'pending' }
  | { kind: 'submitted'; change: AddressChange }
  | { kind: 'notice'; message: string }
  | { kind: 'failed'; message: string };

class AddressRequestError extends Error {}

async function readErrorMessage(response: Response): Promise<string> {
  try {
    const parsed = addressErrorResponseSchema.safeParse(await response.json());
    if (parsed.success) {
      return parsed.data.message;
    }
  } catch {
    // 非约定结构时保留通用文案。
  }
  return DEFAULT_FAILURE_MESSAGE;
}

/** 已受理的地址变更回执。 */
export function AddressChangeReceipt({ change }: { change: AddressChange }) {
  return (
    <Alert
      className="receipt-card"
      type="success"
      showIcon
      data-testid="address-receipt"
      title={
        <span>
          地址修改已提交 ·{' '}
          <span data-testid="address-change-id">{change.changeId}</span>
        </span>
      }
    />
  );
}

/**
 * 待确认的地址摘要卡片。
 *
 * 联系方式在服务端已遮盖，页面只展示掩码；确认只发送不透明标识，
 * 重复提交由服务端幂等保证。
 */
export function AddressSummaryCard({
  confirmationId,
  summary
}: {
  confirmationId: string;
  summary: AddressChangeSummary;
}) {
  const [state, setState] = useState<SummaryState>({ kind: 'idle' });

  async function requestConfirm() {
    setState({ kind: 'pending' });
    try {
      const response = await fetch('/api/address/confirm', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ confirmationId })
      });
      if (!response.ok) {
        throw new AddressRequestError(await readErrorMessage(response));
      }
      const parsed = addressConfirmResponseSchema.parse(await response.json());
      if (parsed.outcome === 'submitted') {
        setState({ kind: 'submitted', change: parsed.change });
        return;
      }
      setState({ kind: 'notice', message: parsed.message });
    } catch (error) {
      setState({
        kind: 'failed',
        message: error instanceof AddressRequestError ? error.message : DEFAULT_FAILURE_MESSAGE
      });
    }
  }

  if (state.kind === 'submitted') {
    return <AddressChangeReceipt change={state.change} />;
  }
  if (state.kind === 'notice' || state.kind === 'failed') {
    return (
      <Alert
        className="notice-card"
        type="warning"
        showIcon
        data-testid="address-notice"
        title={state.message}
        action={
          state.kind === 'failed' ? (
            <Button size="small" onClick={() => void requestConfirm()}>
              重试
            </Button>
          ) : undefined
        }
      />
    );
  }

  return (
    <Card size="small" className="flow-card summary-card" title="待确认的地址变更" data-testid="address-summary">
      <Descriptions
        size="small"
        column={1}
        items={[
          { key: 'order', label: '订单号', children: summary.order.orderId },
          { key: 'recipient', label: '收货人', children: summary.address.recipient },
          {
            key: 'phone',
            label: '联系方式',
            children: <span data-testid="address-masked-phone">{summary.address.maskedPhone}</span>
          },
          { key: 'region', label: '省市区', children: summary.address.region },
          { key: 'detail', label: '详细地址', children: summary.address.detail }
        ]}
      />
      <div style={{ marginTop: 12 }}>
        <SourceList sources={summary.sources} />
      </div>
      <Button
        type="primary"
        block
        loading={state.kind === 'pending'}
        disabled={state.kind === 'pending'}
        onClick={() => void requestConfirm()}
        style={{ marginTop: 12 }}
      >
        确认提交
      </Button>
    </Card>
  );
}

/** 改地址流程消息：步骤引导、待确认摘要、已变更回执与提示。 */
export function AddressFlowMessage({
  response,
  onClaim,
  claimPending,
  onAction
}: {
  response: Extract<import('../../shared/chat').ChatResponse, { status: 'address_flow' }>;
  onClaim: () => void;
  claimPending: boolean;
  onAction: (action: AddressFlowAction, label: string) => void;
}) {
  if (response.outcome === 'step') {
    return (
      <Card size="small" className="flow-card" data-testid="address-step">
        <Typography.Paragraph strong>{response.message}</Typography.Paragraph>
        <Typography.Text type="secondary" data-testid="address-order">
          订单 {response.order.orderId} · {response.order.productName} · {response.order.status}
        </Typography.Text>
        {response.options?.length ? (
          <Flex gap={8} wrap style={{ marginTop: 8 }}>
            {response.options.map((option) => (
              <Button
                key={option.id}
                onClick={() => onAction({
                  type: 'address_select_demo',
                  interactionId: response.interactionId,
                  optionId: option.id
                }, option.label)}
              >
                {option.label}
              </Button>
            ))}
          </Flex>
        ) : null}
        {response.example ? (
          <div style={{ marginTop: 8 }}>
            <Typography.Text type="secondary">
              示例：{response.example}
            </Typography.Text>
          </div>
        ) : null}
      </Card>
    );
  }
  if (response.outcome === 'summary') {
    return (
      <AddressSummaryCard
        confirmationId={response.confirmationId}
        summary={response.summary}
      />
    );
  }
  if (response.outcome === 'already_changed') {
    return <AddressChangeReceipt change={response.change} />;
  }
  return (
    <Flex vertical gap={8}>
      <Alert
        className="notice-card"
        type={response.outcome === 'session_required' ? 'info' : 'warning'}
        showIcon
        data-testid="address-notice"
        title={response.message}
        action={
          response.outcome === 'session_required' ? (
            <Button size="small" onClick={onClaim} loading={claimPending}>
              去领取示例订单
            </Button>
          ) : undefined
        }
      />
    </Flex>
  );
}
