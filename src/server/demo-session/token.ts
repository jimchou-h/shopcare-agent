import { createHash, randomBytes } from 'node:crypto';

// 令牌生成：randomBytes 产出 32 字节随机数并转成 URL 安全字符串，作为浏览器 Cookie 的值。
/** 会话令牌只在浏览器 Cookie 中出现；服务端只保存摘要，泄露数据库也不能还原令牌。 */
export function createSessionToken(): string {
  return randomBytes(32).toString('base64url');
}

// 摘要计算：SHA-256 把令牌转成固定长度十六进制摘要，仓储按摘要查找，原始令牌不落库也不进日志。
export function hashSessionToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
