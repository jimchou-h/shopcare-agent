import { readFileSync, statSync } from 'node:fs';
import type { PolicyIndex } from '../corpus/build.js';
import { verifyArtifact, type VerifyArtifactOptions } from './artifact.js';
import { POLICY_VECTOR_ERROR_CODES, POLICY_VECTOR_MAX_BYTES, type VerifyResult } from './types.js';

export interface VerifyPolicyVectorFileOptions extends VerifyArtifactOptions {}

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
  try {
    const stats = statSync(path);
    if (stats.size > maxBytes) {
      return {
        ok: false,
        code: POLICY_VECTOR_ERROR_CODES.artifactTooLarge,
        reasons: [`文件大小 ${stats.size} 字节超过上限 ${maxBytes} 字节`]
      };
    }
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    } catch {
      // 损坏内容按结构错误处理，不回显文件正文或解析异常。
      raw = '';
    }
    return verifyArtifact(raw, index, { ...options, bytes: stats.size, maxBytes });
  } catch {
    return {
      ok: false,
      code: POLICY_VECTOR_ERROR_CODES.ioFailed,
      reasons: ['无法读取制品文件']
    };
  }
}
