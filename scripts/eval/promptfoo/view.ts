import http from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { installOfflineFetchGuard } from './offline-guard.js';
import { promptfooProjectDir } from './storage.js';

/**
 * Promptfoo 0.120 的 view 命令没有 --host 参数，直接调用会监听所有网卡。
 * 本启动器在加载框架前把 listen 固定到回环地址，并阻断非必要外发。
 */
const args = process.argv.slice(2);
const requested = args.find((arg) => !arg.startsWith('--')) ?? 'reports/eval/promptfoo';
const portValue = Number(args.find((arg) => arg.startsWith('--port='))?.slice('--port='.length) ?? 15532);
if (!Number.isSafeInteger(portValue) || portValue < 1 || portValue > 65535) {
  throw new Error('查看器端口无效（已脱敏）');
}
process.env.PROMPTFOO_DISABLE_TELEMETRY = '1';
process.env.PROMPTFOO_DISABLE_UPDATE = '1';
// 11.1：查看器与评测入口共用同一项目库解析。评测把原生 SQLite 历史写到 outDir 根，
// 导出报告按运行 ID 隔离；因此这里必须指向 outDir 根而不是某个 <runId> 子目录。
// 与评测入口共用函数，避免两处目录口径再次分叉。
const directory = promptfooProjectDir(requested);
process.env.PROMPTFOO_CONFIG_DIR = directory;
installOfflineFetchGuard('fixture');

const listen = http.Server.prototype.listen as (...params: unknown[]) => http.Server;
http.Server.prototype.listen = function (...params: unknown[]): http.Server {
  const [address, ...rest] = params;
  if (typeof address === 'number') return listen.call(this, address, '127.0.0.1', ...rest);
  if (typeof address === 'string' && /^\d+$/.test(address)) {
    return listen.call(this, Number(address), '127.0.0.1', ...rest);
  }
  return listen.apply(this, params);
};

const entry = resolve('node_modules/promptfoo/dist/src/main.js');
process.argv = [process.argv[0]!, entry, 'view', directory, '-n', '-p', String(portValue)];
await import(pathToFileURL(entry).href);
