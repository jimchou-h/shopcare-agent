import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { LOCAL_EMBEDDING_DIMENSIONS, LOCAL_EMBEDDING_MODEL } from '../config.js';
import { redactPolicyText } from '../guardrails/redact.js';
import { recordLocalEmbeddingCall } from '../tracing/timing.js';
import { EmbeddingError, type EmbeddingClient } from './vector.js';

const modelFiles = {
  'config.json': 'd4193ead3a810fd694fa8a31d7fc72fbaebc0668b603e398734bf2f6538ff42f',
  'tokenizer_config.json': 'e6f3b96db926a37d4039995fbf5ad17de158dfb8f6343d607e4dbaad18d75f5a',
  'tokenizer.json': '48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26',
  'onnx/model.onnx': '69a0b846f4f116b5e6aabf9546ea6754d02264f3211a13a1bd69b31b8040749a'
};

type Extract = (texts: string[], options: { pooling: 'cls'; normalize: true }) =>
  Promise<{ dims: number[]; data: Float32Array }>;

async function loadExtractor(directory: string): Promise<Extract> {
  // 同名缓存换了权重或分词器会导致旧索引失效。只使用已核对的本机文件。
  for (const [name, expected] of Object.entries(modelFiles)) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(join(directory, name))) hash.update(chunk);
    if (hash.digest('hex') !== expected) throw new EmbeddingError('unavailable');
  }
  // src 和 dist 下的相对层级相同。可选原生运行库独立锁定，默认部署不加载。
  const requireLocal = createRequire(new URL('../../../tools/local-embedding/package.json', import.meta.url));
  const runtime = requireLocal('@huggingface/transformers') as {
    pipeline: (task: string, path: string, options: Record<string, unknown>) => Promise<Extract>;
  };
  return runtime.pipeline('feature-extraction', directory, {
    local_files_only: true,
    dtype: 'fp32',
    device: 'cpu',
    session_options: { intraOpNumThreads: 2, interOpNumThreads: 1 }
  });
}

/** 复用参考实现的 FP32、CLS 池化与 L2 归一化。整批按原序返回，任一行异常则整批失败。 */
export function createLocalEmbeddings(
  cacheDir = 'reports/models', load: typeof loadExtractor = loadExtractor
): EmbeddingClient {
  const dimensions = LOCAL_EMBEDDING_DIMENSIONS;
  const directory = resolve(cacheDir, LOCAL_EMBEDDING_MODEL);
  let pending: Promise<Extract> | undefined;
  return {
    provider: 'local',
    model: LOCAL_EMBEDDING_MODEL,
    dimensions,
    async embed(inputs) {
      if (!inputs.length) return [];
      recordLocalEmbeddingCall();
      pending ??= load(directory).catch(() => {
        pending = undefined;
        throw new EmbeddingError('unavailable');
      });
      let timer: NodeJS.Timeout | undefined;
      try {
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new EmbeddingError('timeout')), 30_000);
        });
        const extract = await Promise.race([pending, deadline]);
        const rows: number[][] = [];
        for (let start = 0; start < inputs.length; start += 16) {
          const texts = inputs.slice(start, start + 16).map(redactPolicyText);
          const { dims, data } = await Promise.race([extract(texts, { pooling: 'cls', normalize: true }), deadline]);
          if (dims.length !== 2 || dims[0] !== texts.length || dims[1] !== dimensions
            || data.length !== texts.length * dimensions) throw new EmbeddingError('dimension_mismatch');
          for (let i = 0; i < data.length; i += dimensions) {
            const row = Array.from(data.subarray(i, i + dimensions));
            const norm = Math.hypot(...row);
            if (!Number.isFinite(norm) || Math.abs(norm - 1) > 0.001) throw new EmbeddingError('invalid_response');
            rows.push(row);
          }
        }
        return rows;
      } catch (error) {
        throw error instanceof EmbeddingError ? error : new EmbeddingError('unavailable');
      } finally {
        clearTimeout(timer);
      }
    }
  };
}
