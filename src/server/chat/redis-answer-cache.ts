import { createClient } from 'redis';
import type { AnswerCacheStore } from './answer-cache.js';

/**
 * 单一 Redis 连接共用给全部问答请求。
 *
 * 连接故障在模块内吞掉并按未命中/写入失败处理，不阻塞问答；地址只由服务端配置提供，
 * 不进入日志、响应或轨迹。进程退出时由应用关闭钩子释放连接。
 */
export function createRedisAnswerCacheStore(url: string): AnswerCacheStore & {
  ready: () => Promise<boolean>;
  close: () => Promise<void>;
} {
  const client = createClient({ url });
  client.on('error', () => {
    // 连接错误已经映射到读写失败，日志不记录地址或问句。
  });
  // 后台连接；失败时 node-redis 自身按默认策略重试，请求路径只检查就绪状态。
  void client.connect().catch(() => undefined);

  return {
    /** 供读路径区分「未连接」与「真正未命中」。 */
    isReady(): boolean {
      return client.isReady;
    },
    /** 等待连接就绪；受控测试据此对齐冷请求起点，超时按未就绪处理。 */
    async ready(budgetMs = 5000): Promise<boolean> {
      if (client.isReady) {
        return true;
      }
      return new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          client.off('ready', onReady);
          resolve(false);
        }, budgetMs);
        const onReady = () => {
          clearTimeout(timer);
          resolve(true);
        };
        client.once('ready', onReady);
      });
    },
    async get(key: string): Promise<string | undefined> {
      // 未连接在 readCachedAnswer 里由 isReady() 单独记为 cache_unavailable。
      // 这里仍需兜底：连接恰好在检查后断开时不返回伪未命中，而是抛出读异常。
      if (!client.isReady) {
        throw new Error('answer cache unavailable');
      }
      return (await client.get(key)) ?? undefined;
    },
    async set(key: string, value: string, ttlMs: number): Promise<void> {
      if (!client.isReady) {
        throw new Error('answer cache unavailable');
      }
      await client.set(key, value, { PX: Math.max(1, Math.round(ttlMs)) });
    },
    async close(): Promise<void> {
      if (client.isOpen) {
        await client.quit().catch(() => undefined);
      }
    }
  };
}
