import { writeFileSync } from 'node:fs';

// 冷启动探针：在被测模块导入前安装。记录两层信息：
// - attempts：框架尝试调用 fetch 的目标（可能被评测器闸门拦下，未真正联网）。
// - network：真正到达原始 fetch 的目标；离线验收要求这里没有非回环地址。
const attempts = [];
const network = [];
const original = globalThis.fetch.bind(globalThis);

function targetOf(input) {
  let raw;
  if (typeof input === 'string') raw = input;
  else raw = input instanceof URL ? input.href : input?.url;
  try {
    return new URL(raw).origin;
  } catch {
    return 'unparsable';
  }
}

const realFetch = async (input, init) => {
  network.push(targetOf(input));
  return original(input, init);
};

let current = realFetch;
const wrapped = async (input, init) => {
  const entry = { origin: targetOf(input), blocked: false };
  attempts.push(entry);
  try {
    return await current(input, init);
  } catch (error) {
    entry.blocked = String(error?.message ?? '').includes('离线评测拒绝');
    throw error;
  }
};

Object.defineProperty(globalThis, 'fetch', {
  configurable: true,
  get: () => wrapped,
  set: (next) => { current = next; }
});

process.on('exit', () => {
  if (process.env.PF_PROBE_OUT) {
    writeFileSync(process.env.PF_PROBE_OUT, `${JSON.stringify({ attempts, network })}\n`, 'utf8');
  }
});
