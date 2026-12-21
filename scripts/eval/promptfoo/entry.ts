import { pathToFileURL } from 'node:url';
import { assertMigrationReady } from './migration.js';
import {
  EXPANDED_PROFILE,
  INTENT_SUITE_VERSION,
  POLICY_SUITE_VERSION,
  INTENT_PLANNED_COUNTS,
  POLICY_PLANNED_COUNTS,
  publicProfileOf
} from './manifest.js';

/**
 * 8.3 正式默认评测入口。旧参数已移除，按声明的稳定原因报错并指向新入口；
 * 新参数先过 8.1 覆盖门禁，再执行 Promptfoo 与原生门禁。
 */
const REMOVED_FLAGS = /^--(subset|modes|dataset|strategies|chains)(=|$)|^--real$/;
const REMOVED_MESSAGE =
  '旧评测参数已移除。日常回归请用 pnpm eval。检索策略用 pnpm eval:strategies，回答链路用 pnpm eval:chains，生成回放用 pnpm eval:generation。专项可加 --subset=test。';
// 11.3：对照类参数已由原生运行历史与查看器替代，给出明确迁移指令而非笼统“未知参数”。
const COMPARISON_FLAGS = /^--(compare|variant|base|candidate)\b|^--compare$/;
const COMPARISON_MESSAGE =
  '--compare/--variant 已移除；请用 pnpm eval 多次运行，再以 pnpm eval:view 在原生运行历史中对照。';

export interface EvalEntryDeps {
  modern?: (argv: readonly string[]) => Promise<void>;
}

export function isRemovedInvocation(argv: readonly string[]): boolean {
  return argv.some((arg) => REMOVED_FLAGS.test(arg) || COMPARISON_FLAGS.test(arg));
}

export async function runEvalEntry(
  argv: readonly string[] = process.argv.slice(2),
  deps: EvalEntryDeps = {}
): Promise<void> {
  if (argv.some((arg) => COMPARISON_FLAGS.test(arg))) throw new Error(COMPARISON_MESSAGE);
  if (isRemovedInvocation(argv)) throw new Error(REMOVED_MESSAGE);
  publicProfileOf(argv);
  assertMigrationReady();
  if (argv.length === 1 && argv[0] === '--list') {
    const development = {
      [INTENT_SUITE_VERSION]: INTENT_PLANNED_COUNTS,
      [POLICY_SUITE_VERSION]: POLICY_PLANNED_COUNTS
    };
    const expanded = await import('./expanded-data.js');
    const { loadSuite } = await import('./public-data.js');
    try {
      await Promise.all([loadSuite('intent', expanded), loadSuite('policy', expanded)]);
    } catch {
      // 两套均通过冻结校验后，列表才把可用于 all 的版本公开为可运行。
      console.log(JSON.stringify({ development }));
      return;
    }
    console.log(JSON.stringify({ development: { ...development, [EXPANDED_PROFILE]: expanded.expandedCounts } }));
    return;
  }
  if (argv.some((arg) => /^--(list|collection|version|group)(=|$)/.test(arg))) {
    return (await import('./regression-cli.js')).regression(argv);
  }
  const run = deps.modern ?? (await import('./run.js')).runCli;
  await run(argv);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runEvalEntry().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`评测入口异常：${message}\n`);
    process.exitCode = 1;
  });
}
