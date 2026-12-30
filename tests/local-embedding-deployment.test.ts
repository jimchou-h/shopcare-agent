import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runProcess } from './support/async-process';

describe('本地镜像的严格启动入口', () => {
  it.each(['', 'invalid'])('在监听前拒绝缺失或无效的独立摘要 %j', async (digest) => {
    const result = await runProcess(
      process.execPath,
      ['--import', 'tsx', resolve('src/server/index.ts'), '--local-embedding-deployment'],
      {
        env: {
          ...process.env,
          CHAT_MODE: 'preset',
          POLICY_ANSWER_CHAIN: 'legacy',
          RETRIEVAL_STRATEGY: 'vector',
          EMBEDDING_PROVIDER: 'local',
          EMBEDDING_MODEL: '',
          POLICY_VECTOR_BACKEND: 'memory',
          POLICY_VECTOR_INDEX_PATH: '/opt/shopcare/vectors/policy.json',
          POLICY_VECTOR_INDEX_SHA256: digest,
          LOCAL_EMBEDDING_CACHE_DIR: '/opt/shopcare/models',
          PORT: 'invalid'
        },
        timeoutMs: 30_000
      }
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('local_embedding_invalid_index_digest');
    expect(result.stdout).not.toContain('Server listening');
  });
});
