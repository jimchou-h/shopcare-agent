// 本机合成体验：固定分类替身、真实回环 MCP，不读取真实模型服务。
const { spawn, spawnSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '../../../../..');
const snapshot = path.join(root, 'reports/commerce-browser-candidate-snapshot');
function files(base, sub) {
  const dir = path.join(base, sub);
  return fs.readdirSync(dir, { withFileTypes:true }).flatMap(entry => {
    const name = path.join(sub, entry.name);
    return entry.isDirectory() ? files(base, name) : [name];
  }).sort();
}
function digest(file) { return createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
for (const dir of ['src','scripts','content']) {
  const current = files(root, dir), copy = files(snapshot, dir);
  if (JSON.stringify(current) !== JSON.stringify(copy) || current.some(name => digest(path.join(root,name)) !== digest(path.join(snapshot,name)))) {
    throw Error('隔离快照与工作树不一致，请按浏览器记录重新复制并核对。');
  }
}
const env = { ...process.env, CHAT_MODE:'preset', POLICY_ANSWER_CHAIN:'legacy', RETRIEVAL_STRATEGY:'rule', POLICY_VECTOR_BACKEND:'memory', TRACE_MODE:'off', REDIS_URL:'', DEEPSEEK_API_KEY:'', SILICONFLOW_API_KEY:'', LANGFUSE_PUBLIC_KEY:'', LANGFUSE_SECRET_KEY:'', LANGFUSE_BASE_URL:'', PORT:'43101', MCP_PORT:'43102', VITE_PORT:'43103', API_PORT:'43101', MCP_INTERNAL_TOKEN:'browser-test-internal-token', MCP_DELEGATION_SECRET:'browser-test-delegation-secret', DATABASE_PATH:path.join(process.env.TEMP, `shopcare-manual-${randomUUID()}.sqlite`), NODE_OPTIONS:`--require=${root.replaceAll('\\','/')}/tests/support/deny-external-network.cjs` };
// 仅允许显式接续本机体验启动器生成的临时库，默认仍创建独立会话。
if (process.argv[2] === '--resume') {
  const id = process.argv[3] ?? '';
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) throw Error('体验库编号无效');
  const file = path.join(process.env.TEMP, 'shopcare-manual-' + id + '.sqlite');
  if (!fs.lstatSync(file).isFile()) throw Error('找不到原体验库');
  env.DATABASE_PATH = file;
}
const tsx = require.resolve('tsx/cli');
const vite = path.join(path.dirname(require.resolve('vite/package.json')), 'bin/vite.js');
const children = [
  spawn(process.execPath, [tsx,'src/server/orders-mcp/index.ts','--managed-dev'], { cwd:snapshot,env,stdio:'inherit',windowsHide:true }),
  spawn(process.execPath, [tsx,path.join(__dirname,'browser-stub.ts')], { cwd:snapshot,env,stdio:'inherit',windowsHide:true }),
  spawn(process.execPath, [vite,'--host','127.0.0.1','--strictPort'], { cwd:snapshot,env,stdio:'inherit',windowsHide:true })
];
console.log('合成体验地址 http://127.0.0.1:43103/；等待 API 和 MCP 就绪后打开。按 Ctrl+C 停止。');
let stopping = false;
function stop(code) {
  if (stopping) return;
  stopping = true;
  for (const child of children) if(child.pid) spawnSync('taskkill',['/PID',String(child.pid),'/T','/F'],{windowsHide:true});
  process.exit(code);
}
for (const signal of ['SIGINT','SIGTERM']) process.on(signal, () => stop(0));
for (const child of children) child.on('exit', code => { if (!stopping) stop(code || 1); });
