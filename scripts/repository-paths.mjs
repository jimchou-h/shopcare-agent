import { execFileSync } from 'node:child_process';
import { relative, resolve, sep } from 'node:path';

/** 读取拟交付的路径，保留 Git 记录的中文与大小写。调用者决定如何处理已删除文件。 */
export function listWorktreePaths(root) {
  const result = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  return [...new Set(result.split('\0').filter(Boolean))];
}

/** 同时登记父目录，供两个导航检查器比对大小写。 */
export function indexWorktreePaths(files) {
  const exact = new Set(['']);
  const byLower = new Map();
  for (const file of files) {
    let prefix = '';
    for (const part of file.split('/')) {
      prefix = prefix ? `${prefix}/${part}` : part;
      exact.add(prefix);
      byLower.set(prefix.toLowerCase(), prefix);
    }
  }
  return { exact, byLower };
}

/** 返回规范化的仓库内路径。空串代表仓库根，undefined 代表仓库外。 */
export function relativeInside(root, target) {
  if (target !== root && !target.startsWith(root + sep)) return undefined;
  return relative(root, target).split(sep).join('/');
}

export function resolveInside(root, path) {
  return relativeInside(root, resolve(root, path));
}
