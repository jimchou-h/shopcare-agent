'use strict';

/**
 * 测试环境默认拒绝外部网络（非回环）的进程级守卫。
 *
 * 通过 vitest setup 在主进程安装，并通过 NODE_OPTIONS=--require 继承到测试派生的 Node 子进程。
 * 目标：测试不依赖清空环境变量或读取 `.env` 来避免真实外呼；即使旧脚本重新加载了凭证，
 * 任何指向非回环主机的 fetch/http/https/net 出口也会在发出前被拒绝并留下脱敏记录。
 */
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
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

  const wrapRequest = (kind, original) => function guardedRequest(first, second, third) {
    let host = '';
    let socketPath = '';
    if (typeof first === 'string' || first instanceof URL) {
      const parsed = new URL(String(first));
      host = parsed.hostname;
      if (second && typeof second === 'object' && !Array.isArray(second)) socketPath = String(second.socketPath ?? '');
    } else if (first && typeof first === 'object') {
      host = first.hostname ?? (typeof first.host === 'string' ? first.host.split(':')[0] : '');
      socketPath = String(first.socketPath ?? '');
    }
    if (socketPath) return original.apply(this, [first, second, third]);
    blockOrAllow(kind, host || 'localhost');
    return original.apply(this, [first, second, third]);
  };

  for (const [kind, moduleRef] of [['http', http], ['https', https]]) {
    const request = wrapRequest(kind, moduleRef.request);
    const get = wrapRequest(kind, moduleRef.get);
    moduleRef.request = request;
    moduleRef.get = get;
  }

  const wrapConnect = (kind, original) => function guardedConnect(first, second, third) {
    let host = '';
    let path = '';
    if (typeof first === 'object' && first !== null) {
      host = first.host ?? first.hostname ?? '';
      path = String(first.path ?? '');
    } else if (typeof first === 'number' || typeof first === 'string') {
      host = typeof second === 'string' ? second : 'localhost';
    }
    if (path) return original.apply(this, [first, second, third]);
    blockOrAllow(kind, host || 'localhost');
    return original.apply(this, [first, second, third]);
  };

  net.connect = wrapConnect('net', net.connect);
  net.createConnection = wrapConnect('net', net.createConnection);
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
