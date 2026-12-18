import { execFileSync } from 'node:child_process';

/**
 * 代码提交版本：判分版本只描述口径，不能替代被测代码版本。
 *
 * 只读本地 git 元数据，不访问网络；仓库不可用、git 缺失或超时都返回脱敏占位，
 * 绝不把命令 stderr 或异常正文写入报告。对照两侧版本缺失时按不可比处理。
 */
const UNKNOWN = 'unknown';

export function codeCommit(): string {
  try {
    const value = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }
    }).trim();
    return /^[0-9a-f]{7,40}$/.test(value) ? value.slice(0, 12) : UNKNOWN;
  } catch {
    return UNKNOWN;
  }
}
