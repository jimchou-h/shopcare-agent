import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseScopeReport, scanScope } from './lint-scan.mjs';

const scopes = ['src', 'tests', 'scripts'];
const cli = fileURLToPath(import.meta.url);

function check(scope) {
  try {
    const child = spawnSync(process.execPath, [cli, scope], {
      encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, windowsHide: true
    });
    if (child.error) throw child.error;
    if (child.signal || ![0, 1, 2].includes(child.status)) {
      throw new Error(`异常退出 ${child.signal ?? child.status}`);
    }
    return parseScopeReport(child.stdout, child.status, scope);
  } catch (cause) {
    return { status: 'error', exitCode: 2, failure: cause instanceof Error ? cause.message : String(cause) };
  }
}

function checkAll() {
  // 单独进程按顺序释放各组解析缓存，且一组崩溃后仍能检查下一组。
  const reports = Object.fromEntries(scopes.map((scope) => [scope, check(scope)]));
  const exitCode = Math.max(...Object.values(reports).map((report) => report.exitCode));
  let status = exitCode === 0 ? 'passed' : 'failed';
  if (exitCode === 2) status = 'error';
  return { schemaVersion: 1, status, exitCode, scopes: reports };
}

const scope = process.argv[2];
if (scope === undefined || scopes.includes(scope)) {
  const report = scope === undefined ? checkAll() : await scanScope(scope, process.cwd());
  process.stdout.write(`${JSON.stringify(report)}\n`);
  process.exitCode = report.exitCode;
} else {
  process.stderr.write('请指定 src、tests 或 scripts\n');
  process.exitCode = 2;
}
