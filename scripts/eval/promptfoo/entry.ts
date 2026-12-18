import { pathToFileURL } from 'node:url';
import { main as runLegacyEval } from '../index.js';
import { assertMigrationReady } from './migration.js';
import { runCli } from './run.js';

/**
 * 8.2 默认评测入口。新参数走 Promptfoo；旧参数显式落到 eval:legacy 并按原语义执行，
 * 同时给出迁移提示，不把旧参数静默解释成新套件。
 */
const LEGACY_FLAGS = /^--(subset|modes|dataset|strategies|chains)=|^--real$/;
const DEPRECATION_NOTICE =
  '弃用：旧评测参数将在下一次清理中移除；请用 pnpm eval:legacy 复现旧基线，或改用 pnpm eval --suite=intent|rag。\n';

export interface EvalEntryDeps {
  legacy?: () => Promise<void>;
  modern?: (argv: readonly string[]) => Promise<void>;
  warn?: (message: string) => void;
}

export function isLegacyInvocation(argv: readonly string[]): boolean {
  return argv.some((arg) => LEGACY_FLAGS.test(arg));
}

export async function runEvalEntry(
  argv: readonly string[] = process.argv.slice(2),
  deps: EvalEntryDeps = {}
): Promise<void> {
  const warn = deps.warn ?? ((message: string) => process.stderr.write(message));
  if (isLegacyInvocation(argv)) {
    warn(DEPRECATION_NOTICE);
    await (deps.legacy ?? runLegacyEval)();
    return;
  }
  // 切换前用 8.1 的同一门禁核对覆盖；少一题或承接入口失效都阻止启动。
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
