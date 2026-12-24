import { spawn } from 'node:child_process';

/**
 * 异步子进程执行结果。
 *
 * 与 spawnSync 不同，异步执行不会阻塞 worker 事件循环，Vitest 的 RPC 心跳可以
 * 在子进程运行期间正常应答；超时后终止进程树并回收计时器与监听器。
 */
export interface AsyncProcessResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  error?: Error;
}

export interface AsyncProcessOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  shell?: boolean;
  timeoutMs?: number;
}

/**
 * 以异步方式运行子进程并收集输出。
 *
 * 子进程继承当前环境（除非显式覆盖），因此测试网络守卫通过 NODE_OPTIONS 继承到
 * 子进程。超时时先终止整个进程树再等待 close，确保没有遗留的孙进程占用端口或
 * 继续执行。
 */
export function runProcess(
  command: string,
  args: readonly string[],
  options: AsyncProcessOptions = {}
): Promise<AsyncProcessResult> {
  return new Promise((resolvePromise) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd ?? process.cwd(),
      env: options.env ?? process.env,
      shell: options.shell ?? false,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let killFallback: NodeJS.Timeout | undefined;
    let timer: NodeJS.Timeout | undefined;

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (killFallback) clearTimeout(killFallback);
      child.removeAllListeners();
    };

    const finish = (result: AsyncProcessResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise(result);
    };

    const terminate = () => {
      if (process.platform === 'win32' && child.pid) {
        // Windows 上 shell:true 的子进程会派生孙进程，只杀 shell 会留下孤儿。
        const killer = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
          stdio: 'ignore'
        });
        killer.on('error', () => {
          child.kill();
        });
        return;
      }
      child.kill('SIGKILL');
    };

    if (options.timeoutMs !== undefined) {
      timer = setTimeout(() => {
        timedOut = true;
        terminate();
        // 极少数情况下被终止进程迟迟不触发 close；兜底返回超时结果避免挂起。
        killFallback = setTimeout(() => {
          finish({ status: null, signal: null, stdout, stderr, timedOut });
        }, 5000);
      }, options.timeoutMs);
    }

    child.once('error', (error) => {
      finish({ status: null, signal: null, stdout, stderr, timedOut, error });
    });
    child.once('close', (status, signal) => {
      finish({ status, signal, stdout, stderr, timedOut });
    });
  });
}
