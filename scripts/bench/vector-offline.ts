import net from 'node:net';
import dgram from 'node:dgram';

function tcpTarget(args: unknown[]): { host: unknown; port: unknown } | undefined {
  const [first, second] = args;
  if (Array.isArray(first)) return tcpTarget(first);
  if (first && typeof first === 'object') {
    if ('path' in first && first.path) return undefined;
    return {
      host: 'host' in first ? first.host : undefined,
      port: 'port' in first ? first.port : undefined
    };
  }
  if (typeof first === 'number') return { host: second, port: first };
  if (typeof first === 'string' && /^\d+$/.test(first)) return { host: second, port: first };
  return undefined;
}

/**
 * 在实验专用进程封住 TCP 外连及 UDP。宿主仅连接 Docker 分配的回环服务，
 * 查询子进程还须固定端口。Docker 的本地命名管道和 Node IPC 继续可用。
 */
export function installBenchNetworkGuard(allowedPort?: number): void {
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function guardBenchConnect(this: net.Socket, ...args: unknown[]): net.Socket {
    const target = tcpTarget(args);
    if (target && (target.host !== '127.0.0.1' ||
      (allowedPort !== undefined && Number(target.port) !== allowedPort))) {
      throw new Error('bench_external_network_denied');
    }
    return Reflect.apply(connect, this, args);
  } as typeof connect;
  const rejectUdp = () => { throw new Error('bench_external_network_denied'); };
  dgram.Socket.prototype.connect = rejectUdp;
  dgram.Socket.prototype.send = rejectUdp;
}

/** 只向查询子进程传递启动 Node 所需的宿主变量，凭据经专用 IPC 传递。 */
export function benchChildEnvironment(): NodeJS.ProcessEnv {
  const allowed = new Set(['path', 'systemroot', 'windir', 'temp', 'tmp', 'tmpdir', 'comspec']);
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.has(key.toLowerCase())));
}
