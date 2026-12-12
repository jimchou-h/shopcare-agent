// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { AddressFlowMessage } from '../src/web/address/address-message';

it('合成地址按钮只提交当前交互标识与服务端选项', async () => {
  const onAction = vi.fn();
  render(<AddressFlowMessage
    response={{
      status: 'address_flow',
      outcome: 'step',
      step: 'address',
      order: { orderId: 'SC-AB12CD34EF56', productName: '演示商品', status: '待发货' },
      interactionId: 'address-interaction',
      message: '请选择一个合成示例地址。',
      options: [{ id: 'demo-north', label: '示例地址一 · 北京' }]
    }}
    onClaim={vi.fn()}
    claimPending={false}
    onAction={onAction}
  />);

  await userEvent.click(screen.getByRole('button', { name: '示例地址一 · 北京' }));
  expect(onAction).toHaveBeenCalledExactlyOnceWith({
    type: 'address_select_demo',
    interactionId: 'address-interaction',
    optionId: 'demo-north'
  }, '示例地址一 · 北京');
});
