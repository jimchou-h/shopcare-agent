import type { ShippingAddress } from '../../shared/address.js';

export const INITIAL_ADDRESS: ShippingAddress = {
  recipient: '李梅', phone: '13900000000', region: '北京市朝阳区', detail: '建国路 88 号'
};

/** 公开选项由服务端登记，地区和地址内容用于演示，不从访客输入取值。 */
export const DEMO_ADDRESSES = [
  {
    id: 'demo-north',
    label: '示例地址一 · 北京',
    address: { recipient: '演示收件人甲', phone: '13900000001', region: '北京市朝阳区', detail: '演示路 1 号' }
  },
  {
    id: 'demo-east',
    label: '示例地址二 · 上海',
    address: { recipient: '演示收件人乙', phone: '13900000002', region: '上海市浦东新区', detail: '演示路 2 号' }
  }
] as const;

const storedAddresses = new Set([INITIAL_ADDRESS, ...DEMO_ADDRESSES.map(({ address }) => address)].map(
  (address) => JSON.stringify(address)
));

export function isStoredDemoAddress(value: string): boolean {
  return storedAddresses.has(value);
}
