// 本地开发一键启动：订单工具进程 + 聊天服务 + Vite 页面。
import { execFile, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tsImport } from 'tsx/esm/api';

const require = createRequire(import.meta.url);
const tsxCli = require.resolve('tsx/cli');
const viteBin = resolve(dirname(require.resolve('vite/package.json')), 'bin/vite.js');
const root = fileURLToPath(new URL('..', import.meta.url));
const {
  ConfigError, DEFAULT_DATABASE_PATH, loadDeploymentConfig, resolveDevelopmentEnvironment
} = await tsImport('../src/server/config.ts', import.meta.url);

// Vite 和工具服务只继承运行所需的系统变量，再接收各自的应用配置。
const platformEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(PATH|HOME|LANG|LC_[A-Z_]+|TEMP|TMP|TMPDIR|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|USERPROFILE|LOCALAPPDATA|APPDATA)$/i.test(key)
));
const windows = process.platform === 'win32';
const processes = [];
let stopping = false;

function readPort(env, name, fallback) {
  const port = Number(env[name]?.trim() || fallback);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError(name + ' 只接受 1 到 65535 之间的整数。');
  }
  return String(port);
}

function start(name, args, env, onReady) {
  // 使用独立进程组，退出时一起清理 watch 包装器和实际监听进程。
  const child = spawn(process.execPath, args, {
    cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: !windows
  });
  processes.push(child);
  const forward = (stream, destination) => {
    let buffer = '';
    const print = (line) => {
      destination.write('[' + name + '] ' + line + '\n');
      if (/^(服务|订单工具服务)启动失败：/.test(line)) void stop(1);
      if (!stopping) onReady?.(line.trim());
    };
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      const lines = (buffer + chunk).split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) print(line);
    });
    stream.on('end', () => { if (buffer) print(buffer); });
  };
  forward(child.stdout, process.stdout);
  forward(child.stderr, process.stderr);
  child.once('error', () => {
    process.stderr.write('[dev] ' + name + ' 启动失败。\n');
    void stop(1);
  });
  child.once('exit', (code) => { if (!stopping) void stop(code || 1); });
}

async function stop(code) {
  if (stopping) return;
  stopping = true;
  await Promise.all(processes.filter(child => child.pid).map(child => {
    if (windows) {
      return new Promise(resolve => {
        execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, error => {
          if (error && child.exitCode === null) child.kill();
          resolve();
        });
      });
    }
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      // 进程组已经退出时无需再清理。
    }
    return new Promise(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
      } else {
        child.once('close', resolve);
      }
    });
  }));
  process.exit(code);
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => void stop(0));
}

try {
  const env = resolveDevelopmentEnvironment(resolve(root, '.env'));
  const apiPort = readPort(env, 'PORT', 3000);
  const mcpPort = readPort(env, 'MCP_PORT', 3100);
  const vitePort = readPort(env, 'VITE_PORT', 5173);
  const loopback = '127.0.0.1';
  const toolEnv = {
    HOST: loopback,
    MCP_PORT: mcpPort,
    DATABASE_PATH: env.DATABASE_PATH?.trim() || DEFAULT_DATABASE_PATH,
    MCP_INTERNAL_TOKEN: env.MCP_INTERNAL_TOKEN?.trim() || 'shopcare-local-dev-token',
    MCP_DELEGATION_SECRET: env.MCP_DELEGATION_SECRET?.trim() || 'shopcare-local-signing-key'
  };
  const apiEnv = {
    ...toolEnv,
    PORT: apiPort,
    ORDER_MCP_URL: 'http://' + loopback + ':' + mcpPort + '/mcp'
  };
  const config = loadDeploymentConfig({ ...env, ...apiEnv });
  console.log('[dev] 问答模式 ' + config.chatMode);
  if (config.chatMode === 'deepseek') {
    console.log('[dev] 提问可能产生模型费用。强制预置可用 PowerShell：$env:CHAT_MODE="preset"; pnpm dev');
    console.log('[dev] POSIX：CHAT_MODE=preset pnpm dev');
  }

  // API 重新按同一来源规则加载文件。只传入本机联调所需的覆盖项，避免改变配置来源。
  const ready = new Set();
  for (const [name, entry, childEnv, message] of [
    ['orders-mcp', 'src/server/orders-mcp/index.ts', {
      ...platformEnv, ...toolEnv, DEMO_ACCESS_MODE: config.demoAccess,
      TRACE_MODE: config.traceMode ? 'local' : 'off',
      SERVICE_VERSION: config.serviceVersion,
      DEPLOYMENT_ENVIRONMENT: config.deploymentEnvironment
    }, '本地订单工具就绪'],
    ['server', 'src/server/index.ts', { ...process.env, ...apiEnv }, '本地 API 就绪']
  ]) {
    start(name, [tsxCli, 'watch', entry, '--managed-dev'], childEnv, line => {
      if (line !== message || ready.has(name)) return;
      ready.add(name);
      if (ready.size === 2) {
        // strictPort 让 Vite 的就绪链接始终对应生效端口，冲突时终止整个启动。
        start('web', [viteBin, '--host', loopback, '--strictPort'], {
          ...platformEnv, API_PORT: apiPort, VITE_PORT: vitePort
        });
      }
    });
  }
} catch (error) {
  const message = error instanceof ConfigError ? error.message : '请检查本地开发配置。';
  console.error('[dev] ' + message);
  await stop(1);
}
