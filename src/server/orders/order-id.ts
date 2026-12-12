// 同一份单号边界供本地解析和出站遮盖使用。格式不合法的单号形态也留在站内。
const ORDER_TOKEN = /\bSC-[A-Za-z0-9]*/gi;

export function extractOrderTokens(text: string): string[] {
  return Array.from(text.matchAll(ORDER_TOKEN), (match) => match[0]);
}

export function containsOrderToken(text: string): boolean {
  return text.search(ORDER_TOKEN) !== -1;
}

export function maskOrderTokens(text: string): string {
  return text.replace(ORDER_TOKEN, '[订单号]');
}
