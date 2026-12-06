// 本地 MCP 查单链路验证：按顺序检查领取、查单、补号、越权与鉴权。
// 用法：node scripts/verify-local.mjs（默认对齐 pnpm dev 的 Vite 页面 5173）
const base = process.env.VERIFY_BASE ?? 'http://127.0.0.1:5173';
const mcp = process.env.VERIFY_MCP ?? 'http://127.0.0.1:3100/mcp';
const origin = { origin: base };

function check(label, condition, detail) {
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
  if (!condition) process.exitCode = 1;
}

const claim = await fetch(`${base}/api/demo/session`, { method: 'POST', headers: origin });
const cookie = claim.headers.get('set-cookie')?.split(';')[0];
const claimed = await claim.json();
const orderId = claimed.order?.orderId;
check('领取示例订单', claim.status === 200 && !!orderId, orderId);

async function ask(question) {
  const response = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...origin, cookie },
    body: JSON.stringify({ question })
  });
  return {
    status: response.status,
    traceId: response.headers.get('x-shopcare-trace-id'),
    body: await response.json()
  };
}

const found = await ask(`查订单 ${orderId}`);
check(
  '直接查单返回订单三要素',
  found.body.outcome === 'found' && found.body.order?.orderId === orderId,
  JSON.stringify(found.body.order)
);
check('响应带 Trace ID', /^[a-f0-9]{32}$/.test(found.traceId ?? ''), found.traceId);

const prompt = await ask('查订单');
check('缺单号进入待补', prompt.body.outcome === 'number_required', prompt.body.message);

const recovered = await ask(orderId.toLowerCase());
check('补号后在同一会话查到订单', recovered.body.outcome === 'found', recovered.body.order?.orderId);

const missing = await ask('查订单 SC-ZZZZZZZZZZZZ');
check('不存在的订单返回 not_found', missing.body.outcome === 'not_found', missing.body.message);

const denied = await fetch(mcp, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
});
check('无凭证直连 MCP 被拒绝', denied.status === 401, `HTTP ${denied.status}`);

console.log('\n在聊天服务与 MCP 服务的控制台日志中，按上面的 Trace ID 可找到对应的两端轨迹。');
