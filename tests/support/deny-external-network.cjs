'use strict';

/**
 * 测试环境默认拒绝外部网络（非回环）的进程级守卫。
 *
 * 通过 vitest setup 在主进程安装，并通过 NODE_OPTIONS=--require 继承到测试派生的 Node 子进程。
 * 目标：测试不依赖清空环境变量或读取 `.env` 来避免真实外呼；即使旧脚本重新加载了凭证，
 * 任何指向非回环主机的 fetch/http/https/http2/tls/net 出口也会在发出前被拒绝并留下脱敏记录。
 * 守卫只接受回环 TCP 地址，拒绝本机 Unix socket 代理路径与环境变量开关，不能因默认测试外的
 * 隐式设置而放宽；真实 Milvus 入口只通过显式初始化状态连接本机回环隔离栈。
 */
const dgram = require('node:dgram');
const http = require('node:http');
const http2 = require('node:http2');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const { appendFileSync } = require('node:fs');
const { syncBuiltinESMExports } = require('node:module');

const STATE_KEY = Symbol.for('shopcare.testDenyExternalNetwork.state');
const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function state() {
  if (!globalThis[STATE_KEY]) {
    globalThis[STATE_KEY] = { installed: false, attempts: [] };
  }
  return globalThis[STATE_KEY];
}

function normalizeHost(raw) {
  const value = String(raw ?? '').trim().toLowerCase();
  if (value.startsWith('[') && value.endsWith(']')) return value;
  if (value.includes(':') && !value.startsWith('[')) {
    // 未加方括号的 IPv6 字面量（如 ::1）与 host:port 需分别判断。
    if (value === '::1') return value;
    return value.split(':')[0] ?? '';
  }
  return value;
}

function isLoopbackHost(raw) {
  const host = normalizeHost(raw);
  return host !== '' && (LOOPBACK.has(host) || host === '[::1]');
}

function record(kind, target) {
  const entry = { kind, host: target, blocked: true, at: Date.now() };
  state().attempts.push(entry);
  const logPath = process.env.SHOPCARE_TEST_NETWORK_LOG;
  if (logPath) {
    try {
      appendFileSync(logPath, `${JSON.stringify(entry)}\n`, 'utf8');
    } catch {
      // 记录失败不影响拒绝本身。
    }
  }
  const error = new Error(`测试环境默认拒绝外部网络请求（非回环主机）：${target}`);
  error.code = 'TEST_EXTERNAL_NETWORK_BLOCKED';
  throw error;
}

function blockOrAllow(kind, host) {
  if (isLoopbackHost(host)) return;
  record(kind, normalizeHost(host) || 'unknown');
}

function urlTargetOf(input) {
  let raw = '';
  if (typeof input === 'string') {
    raw = input;
  } else if (input instanceof URL) {
    raw = input.href;
  } else if (input && typeof input.url === 'string') {
    raw = input.url;
  }
  try {
    const url = new URL(raw);
    return { scheme: url.protocol, host: url.hostname };
  } catch {
    return { scheme: '', host: '' };
  }
}

/**
 * 解析 net/tls/dgram 连接参数中的目标主机；Unix socket/Named pipe 属于本机 IPC，
 * 不解析为回环 TCP 主机，由调用方直接放行（tsx IPC 等本机工具依赖此通道）。
 */
function connectTargetOf(first, second) {
  if (Array.isArray(first)) return connectTargetOf(first[0], first[1]);
  if (typeof first === 'object' && first !== null) {
    if (first.path || first.socketPath) return { socketPath: true, host: '' };
    return { socketPath: false, host: first.host ?? first.hostname ?? first.address ?? '' };
  }
  if (typeof first === 'number') {
    return { socketPath: false, host: typeof second === 'string' ? second : 'localhost' };
  }
  if (typeof first === 'string') {
    if (/^\d+$/.test(first)) {
      return { socketPath: false, host: typeof second === 'string' ? second : 'localhost' };
    }
    if (typeof second === 'string') return { socketPath: false, host: second };
    return { socketPath: true, host: '' };
  }
  return { socketPath: false, host: '' };
}

function blockConnectTarget(kind, target) {
  if (target.socketPath) return;
  blockOrAllow(kind, target.host || 'localhost');
}

function install() {
  const current = state();
  if (current.installed) return;
  current.installed = true;

  const originalFetch = globalThis.fetch?.bind(globalThis);
  if (typeof originalFetch === 'function') {
    globalThis.fetch = async (input, init) => {
      const { scheme, host } = urlTargetOf(input);
      if (scheme === 'data:' || scheme === 'blob:') return originalFetch(input, init);
      if (scheme !== 'http:' && scheme !== 'https:') {
        record('fetch', host || 'unparsable');
      }
      blockOrAllow('fetch', host);
      return originalFetch(input, init);
    };
  }

  const wrapRequest = (kind, original) => function guardedRequest(...args) {
    const [first, second] = args;
    let host = '';
    let socketPath = '';
    if (typeof first === 'string' || first instanceof URL) {
      const parsed = new URL(String(first));
      host = parsed.hostname;
      if (second && typeof second === 'object' && !Array.isArray(second)) {
        socketPath = String(second.socketPath ?? '');
      }
    } else if (first && typeof first === 'object') {
      host = first.hostname ?? (typeof first.host === 'string' ? first.host.split(':')[0] : '');
      socketPath = String(first.socketPath ?? '');
    }
    if (socketPath) return original.apply(this, args);
    blockOrAllow(kind, host || 'localhost');
    return original.apply(this, args);
  };

  for (const [kind, moduleRef] of [['http', http], ['https', https]]) {
    moduleRef.request = wrapRequest(kind, moduleRef.request);
    moduleRef.get = wrapRequest(kind, moduleRef.get);
  }

  const wrapConnect = (kind, original) => function guardedConnect(...args) {
    const [first, second] = args;
    blockConnectTarget(kind, connectTargetOf(first, second));
    return original.apply(this, args);
  };

  net.connect = wrapConnect('net', net.connect);
  net.createConnection = wrapConnect('net', net.createConnection);

  // 直接构造 net.Socket 并调用 connect 的库不能绕过检查；内部已检查的连接重复放行。
  const originalSocketConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function guardedSocketConnect(...args) {
    const [first, second] = args;
    blockConnectTarget('net', connectTargetOf(first, second));
    return originalSocketConnect.apply(this, args);
  };

  tls.connect = wrapConnect('tls', tls.connect);

  const originalHttp2Connect = http2.connect;
  http2.connect = function guardedHttp2Connect(...args) {
    const [authority] = args;
    let host = '';
    try {
      if (authority instanceof URL) {
        host = authority.hostname;
      } else if (typeof authority === 'string') {
        if (authority.startsWith('/') || authority.startsWith('\\')) {
          return originalHttp2Connect.apply(this, args);
        }
        host = new URL(authority).hostname;
      } else if (authority && typeof authority === 'object' && typeof authority.href === 'string') {
        host = new URL(authority.href).hostname;
      } else {
        record('http2', 'unparsable');
      }
    } catch {
      record('http2', 'unparsable');
    }
    blockOrAllow('http2', host);
    return originalHttp2Connect.apply(this, args);
  };

  const originalDgramConnect = dgram.Socket.prototype.connect;
  dgram.Socket.prototype.connect = function guardedDgramConnect(...args) {
    const [first, second] = args;
    blockConnectTarget('dgram', connectTargetOf(first, second));
    return originalDgramConnect.apply(this, args);
  };
  const originalDgramSend = dgram.Socket.prototype.send;
  dgram.Socket.prototype.send = function guardedDgramSend(...args) {
    const [, second, third, fourth, fifth] = args;
    // send(msg, cb) 与 send(msg, offset, length, cb) 属于已 connect 的 socket，connect 已校验地址。
    if (typeof second === 'function' || second === undefined) {
      return originalDgramSend.apply(this, args);
    }
    let target;
    if (second && typeof second === 'object' && !Array.isArray(second)) {
      target = connectTargetOf(second);
    } else if (typeof second === 'number' && typeof third === 'number' && typeof fourth === 'number') {
      target = connectTargetOf(fourth, fifth);
    } else if (typeof second === 'number' && typeof third === 'string') {
      target = connectTargetOf(second, third);
    } else if (typeof second === 'number') {
      if (typeof third === 'function' || third === undefined) {
        return originalDgramSend.apply(this, args);
      }
      target = connectTargetOf(second, third);
    } else {
      return originalDgramSend.apply(this, args);
    }
    if (target.socketPath) return originalDgramSend.apply(this, args);
    blockOrAllow('dgram', target.host || 'local');
    return originalDgramSend.apply(this, args);
  };

  syncBuiltinESMExports();
}

function attempts() {
  return state().attempts.map((entry) => ({ ...entry }));
}

function clearAttempts() {
  state().attempts.length = 0;
}

module.exports = { install, attempts, clearAttempts, isLoopbackHost };

// 作为 NODE_OPTIONS=--require 预加载时立即生效，子进程不会存在“已加载但未安装”的窗口。
install();
