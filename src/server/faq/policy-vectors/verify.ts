import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import type { PolicyIndex } from '../corpus/build.js';
import { verifyArtifact, type VerifyArtifactOptions } from './artifact.js';
import { POLICY_VECTOR_ERROR_CODES, POLICY_VECTOR_MAX_BYTES, type VerifyResult } from './types.js';

export interface VerifyPolicyVectorFileOptions extends VerifyArtifactOptions {
  expectedSha256?: string;
}

/**
 * 离线核验单个制品文件：先查大小、再解析、最后与当前公开语料和编码配置比对。
 * 只读本地文件与语料，不读取密钥、不发任何网络请求。
 */
export function verifyPolicyVectorFile(
  path: string,
  index: PolicyIndex,
  options: VerifyPolicyVectorFileOptions = {}
): VerifyResult {
  const maxBytes = options.maxBytes ?? POLICY_VECTOR_MAX_BYTES;
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const stats = fstatSync(fd);
    if (!stats.isFile()) throw new Error('not a regular file');
    if (stats.size > maxBytes) {
      return {
        ok: false,
        code: POLICY_VECTOR_ERROR_CODES.artifactTooLarge,
        reasons: [`文件大小 ${stats.size} 字节超过上限 ${maxBytes} 字节`]
      };
    }
    // 同一文件描述符限量读取。额外一个字节用来发现读取过程中增长的文件。
    const buffer = Buffer.alloc(stats.size + 1);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const count = readSync(fd, buffer, bytesRead, buffer.length - bytesRead, null);
      if (count === 0) break;
      bytesRead += count;
    }
    if (bytesRead !== stats.size) throw new Error('file changed during read');
    const bytes = buffer.subarray(0, bytesRead);
    if (options.expectedSha256 !== undefined &&
      createHash('sha256').update(bytes).digest('hex') !== options.expectedSha256.toLowerCase()) {
      return {
        ok: false,
        code: POLICY_VECTOR_ERROR_CODES.fileDigestMismatch,
        reasons: ['制品文件与独立发布摘要不符']
      };
    }
    let raw: unknown;
    try {
      raw = JSON.parse(bytes.toString('utf8')) as unknown;
    } catch {
      // 损坏内容按结构错误处理，不回显文件正文或解析异常。
      raw = '';
    }
    return verifyArtifact(raw, index, { ...options, bytes: bytesRead, maxBytes });
  } catch {
    return {
      ok: false,
      code: POLICY_VECTOR_ERROR_CODES.ioFailed,
      reasons: ['无法读取制品文件']
    };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
