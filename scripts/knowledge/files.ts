import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';

/** 固定根下逐级拒绝符号链接、联接及非普通文件。文件句柄上的限制也会重新核对。 */
export function readBounded(root: string, relativePath: string, limit: number): Buffer {
  const rootStat = lstatSync(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('invalid_root');
  const parts = relativePath.split('/');
  let path = root;
  for (const [index, part] of parts.entries()) {
    if (!/^[a-z0-9_-][a-z0-9_.-]*$/i.test(part)) throw new Error('invalid_path');
    path = join(path, part);
    const stat = lstatSync(path);
    const last = index === parts.length - 1;
    if (stat.isSymbolicLink() || (!last && !stat.isDirectory()) || (last && !stat.isFile())) {
      throw new Error('invalid_path');
    }
  }

  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw new Error('invalid_file');
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, { offset, length: bytes.length - offset });
      if (!count) throw new Error('file_changed');
      offset += count;
    }
    if (readSync(fd, Buffer.alloc(1), 0, 1, null) !== 0) throw new Error('file_changed');
    return bytes;
  } finally {
    closeSync(fd);
  }
}

