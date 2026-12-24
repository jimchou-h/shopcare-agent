import '@testing-library/jest-dom/vitest';
import { resolve } from 'node:path';
import { installTestNetworkGuard } from './support/test-network-guard';

// 测试默认使用内存库，避免在仓库里留下演示数据文件；需要重建恢复的测试显式传临时路径。
process.env.DATABASE_PATH = ':memory:';

// 离线评测框架即使禁用遥测也会尝试发送统计事件；默认关闭更新检查并全局安装
// 默认拒绝外发的网络守卫（不依赖清空凭证或禁止读取 .env）。
process.env.PROMPTFOO_DISABLE_TELEMETRY = '1';
process.env.PROMPTFOO_DISABLE_UPDATE = '1';
// Promptfoo 检测到 HTTP(S)_PROXY 或 pnpm 注入的 npm_config_proxy 时会全局替换 undici 调度器，
// 同进程后续回环请求也会被转给代理，导致共享工作进程的测试（例如任务套件的本地 MCP）在开发机代理
// 环境下失败。测试只连本机回环与替身，移除代理变量避免跨文件污染；外呼安全仍由网络守卫负责。
for (const key of Object.keys(process.env)) {
  if (/^(?:https?|all)_proxy$|^npm_config_(?:https?_)?proxy$/i.test(key)) delete process.env[key];
}
installTestNetworkGuard();
{
  const preload = resolve(process.cwd(), 'tests/support/deny-external-network.cjs').replace(/\\/g, '/');
  const option = `--require ${JSON.stringify(preload)}`;
  const existing = process.env.NODE_OPTIONS ?? '';
  if (!existing.includes('deny-external-network.cjs')) {
    process.env.NODE_OPTIONS = `${existing} ${option}`.trim();
  }
}

// antd 的响应式栅格需要 matchMedia；jsdom 未实现，用固定不命中的替身。
if (typeof window !== 'undefined' && typeof window.matchMedia !== 'function') {
  window.matchMedia = (query: string) => {
    const stub: MediaQueryList = {
      matches: false,
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false
    };
    return stub;
  };
}

// antd 的尺寸监听依赖 ResizeObserver；jsdom 中提供无副作用的空实现。
if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}
