import { pathToFileURL } from 'node:url';
import { assertMigrationReady } from './migration.js';
import { runCli } from './run.js';

/**
 * 8.3 正式默认评测入口。旧参数已移除，按声明的稳定原因报错并指向新入口；
 * 新参数先过 8.1 覆盖门禁，再执行 Promptfoo 与原生门禁。
 */
const REMOVED_FLAGS = /^--(subset|modes|dataset|strategies|chains)=|^--real$/;
const REMOVED_MESSAGE =
  '旧评测参数已移除；请使用 pnpm eval --suite=intent|rag，或按 Git 历史回退到切换前提交。';

export interface EvalEntryDeps {
  modern?: (argv: readonly string[]) => Promise<void>;
}

export function isRemovedInvocation(argv: readonly string[]): boolean {
  return argv.some((arg) => REMOVED_FLAGS.test(arg));
}

export async function runEvalEntry(
  argv: readonly string[] = process.argv.slice(2),
  deps: EvalEntryDeps = {}
): Promise<void> {
  if (isRemovedInvocation(argv)) throw new Error(REMOVED_MESSAGE);
  assertMigrationReady();
  await (deps.modern ?? runCli)(argv);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runEvalEntry().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`评测入口异常：${message}\n`);
    process.exitCode = 1;
  });
}
