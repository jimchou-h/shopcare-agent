/** 演示会话 Cookie 名称；浏览器只持有随机令牌，归属判断全部在服务端。 */
export const DEMO_SESSION_COOKIE = 'shopcare_demo_session';

/** 从 Cookie 头中读取单个值；缺失、格式异常或同名多值时不猜测。 */
export function readCookie(header: string | undefined, name: string): string | undefined {
  // 没有 Cookie 头直接返回缺失，不进入解析循环。
  if (!header) {
    return undefined;
  }

  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    // 不含等号的分段不是键值对，跳过。
    if (separator === -1) {
      continue;
    }
    // 名称精确匹配才取值；空串按缺失处理，不当成有效令牌。
    if (part.slice(0, separator).trim() === name) {
      return part.slice(separator + 1).trim() || undefined;
    }
  }

  return undefined;
}

/**
 * 生成 `HttpOnly`、`SameSite=Lax` 的同源 Cookie；HTTPS 部署额外加 `Secure`。
 * 令牌只用于服务端定位会话，脚本无法读取。
 *
 * 省略 `maxAgeSeconds` 时签发浏览器会话 Cookie：咨询句柄的存活期由服务端
 * 每页空闲过期统一决定，避免浏览器按签发时刻提前丢弃仍在有效期内的归属凭证。
 */
export function serializeSessionCookie(
  name: string,
  token: string,
  options: { maxAgeSeconds?: number; secure: boolean }
): string {
  const parts = [`${name}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Lax'];
  if (options.maxAgeSeconds !== undefined) {
    parts.push(`Max-Age=${options.maxAgeSeconds}`);
  }
  // HTTPS 部署追加 Secure，防止令牌在明文连接中被浏览器发送。
  if (options.secure) {
    parts.push('Secure');
  }
  return parts.join('; ');
}
