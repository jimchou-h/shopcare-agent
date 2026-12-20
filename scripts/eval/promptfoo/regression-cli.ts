import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { privatePromptfooReportSchema } from './private-engine.js';
import { PROMPTFOO_VERSION } from './manifest.js';
import { codeCommit } from './code-version.js';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const messageSchema = z.strictObject({
  provenance: z.strictObject({
    dataset: digest,
    rubric: digest,
    manifest: digest,
    historicalCorpus: digest,
    currentCorpus: digest
  }),
  report: privatePromptfooReportSchema
});
const failure = z.object({
  error: z.enum(['dataset', 'registration', 'execution', 'interrupted']),
  planned: z.number().int().positive().optional(),
  unverified: z.number().int().positive().optional(),
  issues: z
    .array(
      z.strictObject({
        line: z.number().int().nonnegative(),
        code: z.enum([
          'invalid_digest',
          'invalid_dataset',
          'version_mismatch',
          'duplicate_id',
          'unknown_adapter',
          'invalid_row',
          'unknown_group',
          'coverage_mismatch'
        ])
      })
    )
    .optional()
});

// 不继承凭证、NODE_OPTIONS、代理或用户级 Promptfoo 目录。框架的异常和警告不进入父进程日志。
async function isolated(root: string, version: string, dir: string): Promise<unknown> {
  const env: NodeJS.ProcessEnv = {
    HOME: dir,
    USERPROFILE: dir,
    APPDATA: dir,
    LOCALAPPDATA: dir,
    TEMP: dir,
    TMP: dir,
    TMPDIR: dir,
    PROMPTFOO_CONFIG_DIR: dir,
    PROMPTFOO_CACHE_PATH: dir,
    PROMPTFOO_DISABLE_TELEMETRY: '1',
    PROMPTFOO_DISABLE_UPDATE: '1',
    DATABASE_PATH: ':memory:',
    NODE_ENV: 'test'
  };
  for (const key of ['SystemRoot', 'WINDIR', 'PATH', 'ComSpec']) env[key] = process.env[key];
  return new Promise((resolve) => {
    const child = fork(new URL('./regression-worker.ts', import.meta.url), [], {
      env,
      execArgv: ['--import', 'tsx'],
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc']
    });
    let received: unknown;
    const timer = setTimeout(() => child.kill('SIGKILL'), 300_000);
    child.once('error', () => child.kill());
    let planned: number | undefined;
    child.on('message', (value: unknown) => {
      const start = z.strictObject({ planned: z.number().int().positive() }).safeParse(value);
      if (start.success && !planned) {
        planned = start.data.planned;
        return;
      }
      received = value;
      child.kill();
    });
    child.once('close', () => {
      clearTimeout(timer);
      if (planned && messageSchema.safeParse(received).data?.report.total.counts.planned !== planned) {
        // 进程中断时无法证明逐项完成，整批留在原分母，不采信部分结果。
        resolve({ error: 'interrupted', planned, unverified: planned });
      } else resolve(received);
    });
    child.send({ root, version });
  });
}

export async function regression(args: readonly string[]) {
  const version = args.find((arg) => arg.startsWith('--version='))?.slice(10);
  if (
    args.length !== 3 ||
    !args.includes('--collection=regression') ||
    !args.includes('--group=daily-policy-holdout') ||
    !version ||
    !/^daily-policy-holdout-v\d{3}$/.test(version) ||
    Number(version.slice(-3)) < 2
  ) {
    throw new Error('需要明确的回归组和版本，不支持混用其他选项');
  }
  const root = process.env.SHOPCARE_EVAL_ROOT;
  if (!root) throw new Error('需要独立评测方授权');
  const dir = mkdtempSync(join(tmpdir(), 'shopcare-eval-'));
  try {
    const value = await isolated(root, version, dir);
    const invalid = failure.safeParse(value);
    if (invalid.success) throw new Error('评测未完成 ' + JSON.stringify(invalid.data));
    const parsed = messageSchema.safeParse(value);
    if (
      !parsed.success ||
      parsed.data.report.groups.some(
        (x) => !['routine', 'near-clause', 'boundary', 'no-evidence'].includes(x.group)
      )
    ) {
      throw new Error('评测中断或汇总无效，不发布结果');
    }
    const hash = createHash('sha256');
    for (const name of [
      'private-engine',
      'regression-source',
      'policy-regression',
      'policy-regression-plan',
      'regression-worker',
      'regression-cli',
      'policy-retrieval',
      '../key-facts'
    ]) {
      hash.update(readFileSync(new URL('./' + name + '.ts', import.meta.url)));
    }
    console.log(
      JSON.stringify({
        collection: 'regression',
        group: 'daily-policy-holdout',
        version,
        mode: 'offline-preset',
        codeCommit: codeCommit(),
        promptfoo: PROMPTFOO_VERSION,
        runnerSha256: hash.digest('hex'),
        rubricVersion: 'daily-policy-judge-v002',
        comparison: 'not_comparable',
        reason: 'historical_responses_unavailable_and_mode_changed',
        ...parsed.data
      })
    );
    if (!parsed.data.report.ok) process.exitCode = 1;
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
