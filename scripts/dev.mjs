// 本地开发一键启动：订单工具进程 + 聊天服务 + Vite 页面。
// 三个进程共享同一组演示密钥与数据库路径，避免手动拼环境变量。
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const tsxCli = require.resolve('tsx/cli');
const viteBin = resolve(dirname(require.resolve('vite/package.json')), 'bin/vite.js');
const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

const apiPort = process.env.PORT?.trim() || '3000';
const mcpPort = process.env.MCP_PORT?.trim() || '3100';
const vitePort = process.env.VITE_PORT?.trim() || '5173';

// 演示用默认值只用于本机开发；生产部署必须显式配置两把不同的密钥。
const shared = {
  ...process.env,
  CHAT_MODE: process.env.CHAT_MODE?.trim() || 'preset',
  TRACE_MODE: process.env.TRACE_MODE?.trim() || 'local',
  DATABASE_PATH: process.env.DATABASE_PATH?.trim() || 'data/shopcare.sqlite',
  MCP_INTERNAL_TOKEN: process.env.MCP_INTERNAL_TOKEN?.trim() || 'shopcare-local-dev-token',
  MCP_DELEGATION_SECRET:
    process.env.MCP_DELEGATION_SECRET?.trim() || 'shopcare-local-signing-key'
};

const processes = [];

function start(name, command, args, env) {
  // 逐行转发子进程输出并加前缀：后台启动时 inherit 会让部分 CLI 卡在 TTY 探测上。
  const child = spawn(command, args, {
    cwd: root,
    env: { ...shared, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  const forward = (stream, prefix) => {
    let buffer = '';
    stream.on('data', (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) process.stdout.write(`[${prefix}] ${line}\n`);
    });
    stream.on('end', () => {
      if (buffer) process.stdout.write(`[${prefix}] ${buffer}\n`);
    });
  };
  forward(child.stdout, name);
  forward(child.stderr, name);
  processes.push({ name, child });
  child.once('error', (error) => {
    process.stderr.write(`[dev] ${name} 启动失败：${error.message}\n`);
    stop(1);
  });
  child.once('exit', (code, signal) => {
    if (signal || code === 0) return;
    process.stderr.write(`[dev] ${name} 退出（code ${code}），正在停止其它进程。\n`);
    stop(code ?? 1);
  });
}

function stop(code = 0) {
  for (const { child } of processes) {
    if (!child.killed && child.exitCode === null) child.kill('SIGTERM');
  }
  process.exit(code);
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => stop(0));
}

start('orders-mcp', process.execPath, [tsxCli, 'watch', 'src/server/orders-mcp/index.ts'], {
  HOST: '127.0.0.1',
  MCP_PORT: mcpPort
});
start('server', process.execPath, [tsxCli, 'watch', 'src/server/index.ts'], {
  PORT: apiPort,
  HOST: '127.0.0.1',
  ORDER_MCP_URL: `http://127.0.0.1:${mcpPort}/mcp`
});
start('web', process.execPath, [viteBin], {
  API_PORT: apiPort,
  VITE_PORT: vitePort
});

process.stdout.write(
  `[dev] 页面 http://127.0.0.1:${vitePort} · API ${apiPort} · MCP ${mcpPort}（仅本机）\n`
);
