/**
 * 离线政策向量库维护入口：up / init / doctor / down。
 *
 * 先注册 tsx 的 ESM 解析钩子再动态载入服务端命令模块，确保 `node --import tsx`
 * 与 `tsx` 两种调用都能从仓库根目录之外解析同一状态目录。
 */
import { register } from 'tsx/esm/api';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

register();

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
if (process.argv[2] === 'integration') {
  try {
    const { runVectorIntegration } = await import('./vector-integration.ts');
    const result = await runVectorIntegration(process.argv.slice(3), { projectRoot });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    const known =
      error instanceof Error &&
      'code' in error &&
      typeof (error as { code?: unknown }).code === 'string';
    const code = known ? String((error as { code: string }).code) : 'vector_integration_failed';
    const message =
      known && error instanceof Error && error.message
        ? error.message
        : '真实向量集成执行失败。';
    process.stderr.write(
      `${JSON.stringify({ ok: false, command: 'integration', code, message })}\n`
    );
    process.exitCode = 1;
  }
} else {
  const { runVectorCli } = await import('../src/server/faq/policy-vectors/vector-cli.ts');
  await runVectorCli(process.argv.slice(2), { projectRoot });
}
