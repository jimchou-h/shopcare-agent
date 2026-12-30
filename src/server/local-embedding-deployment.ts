import { ConfigError, type ServerConfig } from './config.js';
import { POLICY_INDEX } from './faq/corpus.js';
import { createLocalEmbeddings } from './faq/local-embedding.js';
import { loadRuntimePolicyVectorIndex } from './faq/policy-vectors/runtime.js';
import { EmbeddingError } from './faq/vector.js';

/** 严格启动与切换前检查共用。先检查配置和索引，再预热一次，返回实际服务使用的对象。 */
export async function prepareLocalEmbeddingDeployment(
  config: ServerConfig,
  env: NodeJS.ProcessEnv
) {
  if (config.embeddingProvider !== 'local' || config.milvusVector) {
    throw new ConfigError(
      'local_embedding_invalid_provider：检查 EMBEDDING_PROVIDER 和 POLICY_VECTOR_BACKEND。'
    );
  }
  if (
    !config.retrievalStrategy ||
    config.retrievalStrategy === 'rule' ||
    config.retrievalStrategy === 'bm25'
  ) {
    throw new ConfigError(
      'local_embedding_invalid_strategy：RETRIEVAL_STRATEGY 必须使用向量召回。'
    );
  }
  if (
    !env.LOCAL_EMBEDDING_CACHE_DIR?.trim() ||
    !config.policyVectorIndexPath ||
    env.SHOPCARE_PREVIOUS_POLICY_VECTOR_INDEX_PATH?.trim()
  ) {
    throw new ConfigError(
      'local_embedding_invalid_paths：检查 LOCAL_EMBEDDING_CACHE_DIR、POLICY_VECTOR_INDEX_PATH 和覆盖配置。'
    );
  }
  const expectedSha256 = env.POLICY_VECTOR_INDEX_SHA256;
  if (!expectedSha256 || !/^[a-f0-9]{64}$/iu.test(expectedSha256)) {
    throw new ConfigError(
      'local_embedding_invalid_index_digest：从独立发布记录配置 POLICY_VECTOR_INDEX_SHA256。'
    );
  }
  const embeddingClient = createLocalEmbeddings(config.localEmbeddingCacheDir);
  const policyVectorIndex = loadRuntimePolicyVectorIndex({
    path: config.policyVectorIndexPath,
    index: POLICY_INDEX,
    expected: {
      provider: 'local',
      model: embeddingClient.model,
      dimensions: embeddingClient.dimensions
    },
    expectedSha256
  });
  if (policyVectorIndex.status !== 'ready') {
    const code =
      policyVectorIndex.status === 'unavailable' ? policyVectorIndex.code : 'index_unset';
    throw new ConfigError(`${code}：检查 POLICY_VECTOR_INDEX_PATH 与 POLICY_VECTOR_INDEX_SHA256。`);
  }
  try {
    // 适配器负责维度、批次完整性、有限值与 L2 范数校验。预热结果不进入访客链路。
    await embeddingClient.embed(['换货期限是多久？']);
  } catch (error) {
    const code = error instanceof EmbeddingError ? error.reason : 'unavailable';
    throw new ConfigError(
      `local_embedding_warmup_${code}：检查镜像运行库与 LOCAL_EMBEDDING_CACHE_DIR。`
    );
  }
  return { embeddingClient, policyVectorIndex };
}
