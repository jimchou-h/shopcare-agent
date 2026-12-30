import { DEEPSEEK_ENDPOINT } from '../../../src/server/deepseek/client.js';

/**
 * 在动态导入 Promptfoo 之前安装外呼闸门。
 * Promptfoo 0.120 即使在 PROMPTFOO_DISABLE_TELEMETRY=1 时也会向 r.promptfoo.app
 * 发一条“遥测已禁用”事件，因此仅靠配置不够，必须在进程层拦截非必要外发。
 */
let installed = false;

export type FetchLike = typeof fetch;

function loopback(url: URL): boolean {
  return ['localhost', '127.0.0.1', '[::1]', '::1'].includes(url.hostname);
}

export function installOfflineFetchGuard(mode: 'fixture' | 'real'): void {
  if (installed) return;
  installed = true;
  const original = globalThis.fetch;
  globalThis.fetch = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
    let raw: string;
    if (typeof input === 'string') raw = input;
    else raw = input instanceof URL ? input.href : input.url;
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new Error('离线评测拒绝无法解析的外发地址');
    }
    if (loopback(url)) return original(input, init);
    if (mode === 'real' && raw === DEEPSEEK_ENDPOINT) return original(input, init);
    // 只回显目标 origin，不回显 URL 参数、请求体或凭证。
    throw new Error(`离线评测拒绝非必要外发：${url.origin}`);
  };
}
