import type { ShippingAddress } from '../../shared/address.js';

/** 逗号分隔的合成地址示例，随步骤提示一起展示给顾客。 */
export const ADDRESS_EXAMPLE = '张三,13812345678,上海市浦东新区,世纪大道100号';

/**
 * 从顾客文本解析合成地址。
 *
 * 只做结构与必填项校验，不调用外部地址服务。缺字段时返回缺失项，
 * 让流程继续补问；联系方式原文只在服务端内存与数据库之间流转。
 */
export function parseAddress(text: string): {
  address: ShippingAddress | null;
  missing: string[];
} {
  const segments = text
    .split(/[,，\n]+/)
    .map((part) => part.trim())
    .filter(Boolean);

  const recipient = segments[0] ?? '';
  const phone = segments[1] ?? '';
  const region = segments[2] ?? '';
  const detail = segments.slice(3).join('').trim();

  const missing: string[] = [];
  if (!recipient) {
    missing.push('收货人');
  }
  if (!/^1\d{10}$/.test(phone)) {
    missing.push('11 位手机号（电话）');
  }
  if (!region) {
    missing.push('省市区');
  }
  if (!detail) {
    missing.push('详细地址');
  }

  if (missing.length > 0) {
    return { address: null, missing };
  }
  return { address: { recipient, phone, region, detail }, missing: [] };
}

/** 遮盖手机号中间四位，供摘要展示；其余字段不含联系方式。 */
export function maskPhone(phone: string): string {
  return phone.replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2');
}
