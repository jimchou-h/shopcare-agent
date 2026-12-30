import { DEFAULT_MODEL_BUDGET, type ModelBudgetLimits } from './chat/model-budget.js';
import { isIP } from 'node:net';
import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import type { TraceMode } from './tracing/types.js';

/** 部署配置错误只暴露变量名，绝不拼接 Key 值。 */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/**
 * 加载本地 .env 文件。
 *
 * 文件不存在时静默跳过，方便容器和纯环境变量部署；已存在的环境变量优先，
 * 便于显式覆盖文件内容。解析失败只报告文件格式问题，不回显文件内容。
 */
export function loadLocalEnv(path: string): boolean {
  // 文件不存在就静默跳过，容器和纯环境变量部署不依赖本地 .env。
  if (!existsSync(path)) {
    return false;
  }

  try {
    process.loadEnvFile(path);
    return true;
  } catch {
    throw new ConfigError('本地 .env 文件格式不正确，请检查 CHAT_MODE 和 DEEPSEEK_API_KEY。');
  }
}

/**
 * 只供一键开发入口使用。保留 .env 和进程的来源，以便显式切换模式时
 * 丢弃低优先级的旧路线。空串仍是显式覆盖，本函数不更改文件或 process.env。
 */
export function resolveDevelopmentEnvironment(
  path: string,
  processEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  let fileEnv: NodeJS.ProcessEnv = {};
  try {
    fileEnv = parseEnv(readFileSync(path, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new ConfigError('无法读取项目根目录的 .env，请检查文件权限和格式。');
    }
  }

  const shellMode = processEnv.CHAT_MODE?.trim().toLowerCase();
  const fileMode = fileEnv.CHAT_MODE?.trim().toLowerCase();
  if (
    (shellMode === 'preset' && fileMode !== 'preset') ||
    (shellMode === 'deepseek' && fileMode === 'preset')
  ) {
    for (const field of [
      'POLICY_ANSWER_CHAIN', 'RETRIEVAL_STRATEGY', 'RERANK_ENABLED',
      'POLICY_PRECLASSIFICATION_ENABLED', 'DIRECT_ANSWER_ENABLED', 'POLICY_VECTOR_INDEX_PATH'
    ]) {
      delete fileEnv[field];
    }
  }
  if (shellMode === 'preset') {
    // 同样适用于文件已选预置但仍保留外部检索的历史配置。
    const fileStrategy = fileEnv.RETRIEVAL_STRATEGY?.trim().toLowerCase();
    if (fileStrategy === 'vector' || fileStrategy === 'rrf' || fileStrategy === 'rrf-rerank') {
      delete fileEnv.RETRIEVAL_STRATEGY;
    }
    delete fileEnv.RERANK_ENABLED;
    delete fileEnv.POLICY_VECTOR_INDEX_PATH;
  }

  const env = { ...fileEnv, ...processEnv };
  env.CHAT_MODE ??= env.DEEPSEEK_API_KEY?.trim() ? 'deepseek' : 'preset';
  // 即使同一层显式指定检索策略，开发预置也只使用本地检索。
  if (env.CHAT_MODE.trim().toLowerCase() === 'preset') delete env.SILICONFLOW_API_KEY;
  env.TRACE_MODE ??= 'local';
  return env;
}

/** 服务端部署模式。浏览器提交的字段不能改变这里的取值。 */
export type DeploymentMode = 'preset' | 'deepseek';

/** 政策检索策略。浏览器提交的字段不能改变这里的取值。 */
export type RetrievalStrategy = 'rule' | 'bm25' | 'vector' | 'rrf' | 'rrf-rerank';

/**
 * 政策回答链路。默认 `legacy` 保持原有门禁与无 Key 演示；
 * `rewrite` 只扩展检索词，`candidate` 进一步用候选条款做证据选择。
 * 浏览器提交的字段不能改变这里的取值。
 */
export type PolicyAnswerChain = 'legacy' | 'rewrite' | 'candidate' | 'simplified';

/** 政策向量后端：Memory 为默认，只有显式选择 Milvus 才加载 SDK 或连接远端。 */
export type PolicyVectorBackend = 'memory' | 'milvus';

/** Milvus 索引参数；默认 COSINE + FLAT，HNSW 必须显式选择并校验全部参数。 */
export interface MilvusIndexConfig {
  type: 'FLAT' | 'HNSW';
  metricType: 'COSINE';
  m?: number;
  efConstruction?: number;
  ef?: number;
}

/**
 * 服务端 Milvus 只读配置。凭证只进入 SDK 鉴权头，不进入响应、日志或追踪；
 * 管理/引导身份仅由离线命令读取，不在应用进程解析。
 */
export interface MilvusVectorConfig extends MilvusVectorTarget {
  username: string;
  password: string;
}

export interface MilvusVectorTarget {
  address: string;
  database: string;
  alias: string;
  collectionPrefix: string;
  timeoutMs: number;
  index: MilvusIndexConfig;
}

/** 本地隔离向量的默认目标；应用显式选择 Milvus 时仍要求写出地址、库与 Alias。 */
export const DEFAULT_MILVUS_VECTOR_TARGET = {
  address: 'http://127.0.0.1:19530',
  database: 'shopcare_policy',
  alias: 'shopcare_policy_vectors',
  collectionPrefix: 'shopcare_policy_',
  timeoutMs: 3000
} as const;

/** 已审核问法直答开关；问法与文案在冻结文件里维护，浏览器不能覆盖。 */
export interface DirectAnswerConfig {
  enabled: boolean;
}

/**
 * 服务端答案缓存开关；只在显式提供 `REDIS_URL` 时启用。
 *
 * `url` 只存在于服务端配置，不进入对外响应与轨迹；浏览器提交的字段无法覆盖。
 */
export interface AnswerCacheConfig {
  enabled: boolean;
  url: string;
  ttlMs: number;
  timeoutMs: number;
  namespace: string;
  /** 发布版本；即使追踪关闭也参与缓存指纹，避免版本升级后误用旧答复。 */
  serviceVersion?: string;
}

export interface ServerConfig {
  chatMode: DeploymentMode;
  /** 真实部署的当轮情绪设置；缺省时采用 B，显式 false 回退 A。 */
  emotionAwareEnabled?: boolean;
  /** 服务器演示在受限验收和公开发布时都启用相同的数据约束。 */
  demoAccess?: 'local' | 'restricted' | 'public';
  trustedProxyAddress?: string;
  publicOrigin?: string;
  modelBudget?: ModelBudgetLimits;
  /** 只在真实模式下存在，仅用于服务端直达 DeepSeek 官方端点。 */
  deepseekApiKey?: string;
  /** SQLite 文件路径；容器通过环境变量指向持久化数据卷。 */
  databasePath?: string;
  /** 应用未指定策略时使用规则基线；部署入口为真实模式提供混合检索默认值。 */
  retrievalStrategy?: RetrievalStrategy;
  /** 政策回答链路；缺省沿用原有门禁，候选链路只在受控配置启用。 */
  policyAnswerChain?: PolicyAnswerChain;
  /** 硅基流动 Key；只在服务端构造向量适配器时使用，不进入对外响应。 */
  siliconFlowApiKey?: string;
  /** 仅显式 local 使用本地权重，未指定继续按云端凭证装配。 */
  embeddingProvider?: 'local';
  localEmbeddingCacheDir?: string;
  /** 向量模型名；缺省使用 BAAI/bge-large-zh-v1.5。 */
  embeddingModel?: string;
  /** 预计算政策向量文件路径；未设置或空串时沿用逐次在线编码，作为回滚路径。 */
  policyVectorIndexPath?: string;
  /** 政策向量后端；缺省沿用 Memory，显式 milvus 需要完整连接与只读身份配置。 */
  policyVectorBackend?: PolicyVectorBackend;
  /** Milvus 只读连接与索引设置；只在显式选择 Milvus 时存在。 */
  milvusVector?: MilvusVectorConfig;
  /** RRF 之后是否启用重排；缺省关闭，收益不足不改变默认。 */
  rerankEnabled?: boolean;
  /** 重排模型名；缺省使用 BAAI/bge-reranker-v2-m3。 */
  rerankModel?: string;
  /** 已审核问法直答开关；缺省关闭，用于对照评测。 */
  directAnswer?: DirectAnswerConfig;
  /** 已审核政策单问的分类前路径。简化版 C 默认开启。 */
  policyPreclassificationEnabled?: boolean;
  /** 公开政策单问答案缓存；缺省关闭，不影响现有 C 路径。 */
  answerCache?: AnswerCacheConfig;
  /** 追踪模式；缺省关闭，公开演示不产生轨迹。 */
  traceMode?: TraceMode;
  /** Langfuse 公钥；只在 traceMode=langfuse 时需要。 */
  langfusePublicKey?: string;
  /** Langfuse 密钥；只在服务端导出轨迹时使用，不进入对外响应。 */
  langfuseSecretKey?: string;
  /** Langfuse 实例地址；缺省使用云端默认区域。 */
  langfuseBaseUrl?: string;
  /** 导出用发布版本；缺省回退到 package.json 的版本。 */
  serviceVersion?: string;
  /** 导出用部署环境名；缺省 local。 */
  deploymentEnvironment?: string;
  /** 订单工具服务的 MCP 端点；Compose 内网用服务名覆盖。 */
  orderMcpUrl?: string;
  /** 服务间身份；只存在于服务端配置，不进入工具参数或轨迹。 */
  mcpInternalToken?: string;
  /** 委托签名密钥；与 mcpInternalToken 独立，避免单点泄露绕过两道控制。 */
  delegationSecret?: string;
  /** 单次工具调用超时，毫秒；超时后按可重试故障处理。 */
  orderToolTimeoutMs?: number;
}

/** 发布版本允许的字符：语义化版本、Git SHA 和镜像标签都在这个范围内。 */
const SERVICE_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
/** 环境名用小写标识符，避免把任意文案带进导出的环境维度。 */
const ENVIRONMENT_PATTERN = /^[a-z][a-z0-9._-]{0,31}$/;

/** 读取应用包版本；解析失败返回 undefined，由调用方决定是否省略字段。 */
function readPackageVersion(): string | undefined {
  try {
    // src/server 与 dist/server 到仓库根目录的层级相同，构建后仍指向 package.json。
    const raw = readFileSync(new URL('../../package.json', import.meta.url), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === 'string' ? parsed.version : undefined;
  } catch {
    return undefined;
  }
}

/** 读取部署声明的版本，缺省取 CI 修订号或包版本；各调用方校验其使用边界。 */
export function readServiceVersion(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.SERVICE_VERSION?.trim() || env.GIT_SHA?.trim() || readPackageVersion();
}

/**
 * 解析导出标识：服务名固定，版本与环境由部署提供。
 *
 * 版本优先取显式的 SERVICE_VERSION，其次 CI 常见的 GIT_SHA，最后回退包版本，
 * 保证导出里不会出现空版本。环境默认 local，避免预发与生产同用 NODE_ENV 时无法区分。
 */
function parseResourceIdentity(env: NodeJS.ProcessEnv): {
  serviceVersion?: string;
  deploymentEnvironment: string;
} {
  const rawVersion = readServiceVersion(env);
  if (rawVersion && !SERVICE_VERSION_PATTERN.test(rawVersion)) {
    throw new ConfigError('SERVICE_VERSION 只支持字母、数字、点、下划线、加号和连字符，最多 64 字符。');
  }
  const rawEnvironment = env.DEPLOYMENT_ENVIRONMENT?.trim() || 'local';
  if (!ENVIRONMENT_PATTERN.test(rawEnvironment)) {
    throw new ConfigError('DEPLOYMENT_ENVIRONMENT 只支持小写字母开头的标识符，最多 32 字符。');
  }
  return {
    ...(rawVersion ? { serviceVersion: rawVersion } : {}),
    deploymentEnvironment: rawEnvironment
  };
}

const TRACE_MODES: readonly TraceMode[] = ['off', 'local', 'langfuse'];

/**
 * 解析追踪模式。
 *
 * 默认关闭：公开演示不输出轨迹。拼错的值直接报错，避免以为是开启却没有任何记录；
 * langfuse 模式要求两把凭证同时存在，缺失时启动即失败且错误只提变量名。
 */
export function parseTraceMode(
  value: string | undefined,
  env: NodeJS.ProcessEnv = process.env
): { traceMode: TraceMode; langfusePublicKey?: string; langfuseSecretKey?: string; langfuseBaseUrl?: string } {
  const normalized = (value ?? 'off').trim().toLowerCase();
  if (!TRACE_MODES.includes(normalized as TraceMode)) {
    throw new ConfigError('TRACE_MODE 只支持 off、local 或 langfuse。');
  }
  if (normalized !== 'langfuse') {
    return { traceMode: normalized as TraceMode };
  }
  const langfusePublicKey = env.LANGFUSE_PUBLIC_KEY?.trim() || undefined;
  const langfuseSecretKey = env.LANGFUSE_SECRET_KEY?.trim() || undefined;
  if (!langfusePublicKey || !langfuseSecretKey) {
    throw new ConfigError('追踪模式 langfuse 需要 LANGFUSE_PUBLIC_KEY 与 LANGFUSE_SECRET_KEY。');
  }
  const langfuseBaseUrl = env.LANGFUSE_BASE_URL?.trim() || undefined;
  return {
    traceMode: 'langfuse',
    langfusePublicKey,
    langfuseSecretKey,
    ...(langfuseBaseUrl ? { langfuseBaseUrl } : {})
  };
}

const RETRIEVAL_STRATEGIES: readonly RetrievalStrategy[] = ['rule', 'bm25', 'vector', 'rrf', 'rrf-rerank'];

const POLICY_ANSWER_CHAINS: readonly PolicyAnswerChain[] = [
  'legacy',
  'rewrite',
  'candidate',
  // simplified 是验收过的简化版 C，正式发布只跑这一条，不并行 A/B。
  'simplified'
];

/** 解析回答链路；拼错的值直接报错，避免以为启用了候选链路却仍走旧门禁。 */
export function parsePolicyAnswerChain(
  value: string | undefined
): PolicyAnswerChain | undefined {
  if (value !== undefined && typeof value !== 'string') {
    throw new ConfigError('policyAnswerChain 只支持字符串取值。');
  }
  const normalized = value?.trim().toLowerCase();
  if (!normalized) {
    return undefined;
  }
  if (!POLICY_ANSWER_CHAINS.includes(normalized as PolicyAnswerChain)) {
    throw new ConfigError('policyAnswerChain 只支持 legacy、rewrite、candidate 或 simplified。');
  }
  return normalized as PolicyAnswerChain;
}

/** 解析并校验检索策略；拼错的值直接报错，不静默退回规则。 */
export function parseRetrievalStrategy(
  value: string | undefined
): RetrievalStrategy | undefined {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) {
    return undefined;
  }
  if (!RETRIEVAL_STRATEGIES.includes(normalized as RetrievalStrategy)) {
    throw new ConfigError('retrievalStrategy 只支持 rule、bm25、vector、rrf 或 rrf-rerank。');
  }
  return normalized as RetrievalStrategy;
}

/** 解析政策向量后端；未设置回到 Memory，未知取值在启动前失败。 */
export function parsePolicyVectorBackend(value: string | undefined): PolicyVectorBackend | undefined {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) {
    return undefined;
  }
  if (normalized !== 'memory' && normalized !== 'milvus') {
    throw new ConfigError('POLICY_VECTOR_BACKEND 只支持 memory 或 milvus。');
  }
  return normalized;
}

const MILVUS_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const MILVUS_PREFIX = /^[a-z][a-z0-9_]{0,47}$/;
const MILVUS_USERNAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

function parseMilvusNumber(
  value: string | undefined,
  name: string,
  fallback: number,
  min: number,
  max: number
): number {
  const parsed = value?.trim() ? Number(value.trim()) : fallback;
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new ConfigError(`${name} 只接受 ${min} 到 ${max} 之间的整数。`);
  }
  return parsed;
}

function parseMilvusAddress(value: string | undefined): string {
  const raw = value?.trim();
  if (!raw) {
    throw new ConfigError('POLICY_VECTOR_BACKEND=milvus 需要配置 MILVUS_ADDRESS。');
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError('MILVUS_ADDRESS 必须是合法的 http:// 或 https:// 地址。');
  }
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.pathname !== '/' && url.pathname !== '')
  ) {
    throw new ConfigError('MILVUS_ADDRESS 必须是合法的 http:// 或 https:// 地址。');
  }
  return url.origin;
}

function parseMilvusIdentifier(value: string | undefined, name: string, fallback?: string): string {
  const candidate = value?.trim() || fallback;
  if (!candidate) {
    throw new ConfigError(`POLICY_VECTOR_BACKEND=milvus 需要配置 ${name}。`);
  }
  if (!MILVUS_IDENTIFIER.test(candidate)) {
    throw new ConfigError(`${name} 只支持字母、数字和下划线，以字母或下划线开头，最多 64 字符。`);
  }
  return candidate;
}

/** 解析共享的 Milvus 目标与索引参数；管理命令可用本地默认目标补齐未设置的连接名。 */
export function parseMilvusVectorTarget(
  env: NodeJS.ProcessEnv,
  options: { allowDefaults: boolean }
): MilvusVectorTarget {
  const fallback = options.allowDefaults ? DEFAULT_MILVUS_VECTOR_TARGET : undefined;
  const address = parseMilvusAddress(env.MILVUS_ADDRESS ?? fallback?.address);
  const database = parseMilvusIdentifier(env.MILVUS_DATABASE, 'MILVUS_DATABASE', fallback?.database);
  const alias = parseMilvusIdentifier(env.MILVUS_ALIAS, 'MILVUS_ALIAS', fallback?.alias);
  const prefixInput = env.MILVUS_COLLECTION_PREFIX?.trim() || fallback?.collectionPrefix || 'shopcare_policy_';
  if (!MILVUS_PREFIX.test(prefixInput)) {
    throw new ConfigError('MILVUS_COLLECTION_PREFIX 只支持小写字母、数字和下划线，以小写字母开头，最多 48 字符。');
  }
  const timeoutMs = parseMilvusNumber(
    env.MILVUS_TIMEOUT_MS,
    'MILVUS_TIMEOUT_MS',
    fallback?.timeoutMs ?? DEFAULT_MILVUS_VECTOR_TARGET.timeoutMs,
    100,
    60_000
  );
  const indexType = (env.MILVUS_INDEX_TYPE?.trim() || 'FLAT').toUpperCase();
  if (indexType !== 'FLAT' && indexType !== 'HNSW') {
    throw new ConfigError('MILVUS_INDEX_TYPE 只支持 FLAT 或 HNSW。');
  }
  const index: MilvusIndexConfig = { type: indexType, metricType: 'COSINE' };
  const hnswKeys = ['MILVUS_HNSW_M', 'MILVUS_HNSW_EF_CONSTRUCTION', 'MILVUS_HNSW_EF'] as const;
  if (indexType === 'FLAT') {
    if (hnswKeys.some((key) => env[key]?.trim())) {
      throw new ConfigError(
        'MILVUS_INDEX_TYPE=FLAT 时不能设置 MILVUS_HNSW_M、MILVUS_HNSW_EF_CONSTRUCTION 或 MILVUS_HNSW_EF。'
      );
    }
  } else {
    index.m = parseMilvusNumber(env.MILVUS_HNSW_M, 'MILVUS_HNSW_M', 16, 2, 64);
    index.efConstruction = parseMilvusNumber(
      env.MILVUS_HNSW_EF_CONSTRUCTION,
      'MILVUS_HNSW_EF_CONSTRUCTION',
      200,
      1,
      4096
    );
    index.ef = parseMilvusNumber(env.MILVUS_HNSW_EF, 'MILVUS_HNSW_EF', 64, 10, 4096);
  }
  return {
    address,
    database,
    alias,
    collectionPrefix: prefixInput,
    timeoutMs,
    index
  };
}

/**
 * 解析应用只读 Milvus 配置。
 *
 * 应用不能复用管理或默认 root 身份，也不能同时指向 Memory 制品文件；
 * 错误只报告变量名与允许形式，不回显地址、用户名或口令。
 */
export function parseMilvusVectorConfig(
  env: NodeJS.ProcessEnv,
  policyVectorIndexPath?: string
): MilvusVectorConfig {
  if (policyVectorIndexPath) {
    throw new ConfigError('POLICY_VECTOR_BACKEND=milvus 不能与 POLICY_VECTOR_INDEX_PATH 同时使用。');
  }
  const target = parseMilvusVectorTarget(env, { allowDefaults: false });
  const username = env.MILVUS_USERNAME?.trim();
  if (!username) {
    throw new ConfigError('POLICY_VECTOR_BACKEND=milvus 需要配置 MILVUS_USERNAME。');
  }
  if (username.toLowerCase() === 'root') {
    throw new ConfigError('MILVUS_USERNAME 不能使用 Milvus 默认管理身份 root。');
  }
  if (!MILVUS_USERNAME.test(username)) {
    throw new ConfigError('MILVUS_USERNAME 只支持字母、数字和下划线，以字母开头，最多 64 字符。');
  }
  const rawPassword = env.MILVUS_PASSWORD;
  if (!rawPassword || !rawPassword.trim()) {
    throw new ConfigError('POLICY_VECTOR_BACKEND=milvus 需要配置 MILVUS_PASSWORD。');
  }
  const password = rawPassword.trim();
  if (password.length < 12 || password === 'Milvus' || password === username) {
    throw new ConfigError('MILVUS_PASSWORD 至少 12 字符，且不能使用默认口令或与用户名相同。');
  }
  return { ...target, username, password };
}

/** 直答缺省关闭；只接受服务端显式开关，浏览器与其它来源不能覆盖。 */
export function parseDirectAnswerConfig(
  env: NodeJS.ProcessEnv = process.env
): DirectAnswerConfig | undefined {
  if (env.DIRECT_ANSWER_ENABLED?.trim().toLowerCase() !== 'true') {
    return undefined;
  }
  return { enabled: true };
}

/** 缓存默认值：10 分钟条目与 50 ms 读写预算，避免慢依赖拖慢公开问答。 */
const DEFAULT_CACHE_TTL_MS = 600_000;
const DEFAULT_CACHE_TIMEOUT_MS = 50;
const CACHE_NAMESPACE_PATTERN = /^[a-z][a-z0-9._-]{0,31}$/;

/**
 * 解析缓存配置。只有显式配置 `REDIS_URL` 才启用；错误只提变量名与取值形式，
 * 不回显连接地址，避免凭证或内网地址进入日志。
 */
export function parseAnswerCacheConfig(
  env: NodeJS.ProcessEnv = process.env
): AnswerCacheConfig | undefined {
  const url = env.REDIS_URL?.trim();
  if (!url) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ConfigError('REDIS_URL 必须是合法的 redis:// 或 rediss:// 连接地址。');
  }
  if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
    throw new ConfigError('REDIS_URL 只支持 redis:// 或 rediss://。');
  }
  const rawTtl = env.ANSWER_CACHE_TTL_MS?.trim();
  const ttlMs = rawTtl ? Number(rawTtl) : DEFAULT_CACHE_TTL_MS;
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1000 || ttlMs > 86_400_000) {
    throw new ConfigError('ANSWER_CACHE_TTL_MS 只接受 1000 到 86400000 之间的整数毫秒。');
  }
  const rawTimeout = env.ANSWER_CACHE_TIMEOUT_MS?.trim();
  const timeoutMs = rawTimeout ? Number(rawTimeout) : DEFAULT_CACHE_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5000) {
    throw new ConfigError('ANSWER_CACHE_TIMEOUT_MS 只接受 1 到 5000 之间的整数毫秒。');
  }
  const namespace = env.ANSWER_CACHE_NAMESPACE?.trim() || 'local';
  if (!CACHE_NAMESPACE_PATTERN.test(namespace)) {
    throw new ConfigError('ANSWER_CACHE_NAMESPACE 只支持小写字母开头的标识符，最多 32 字符。');
  }
  // 发布版本只影响缓存键：追踪关闭时也解析，校验失败仍只报变量名。
  const rawVersion = readServiceVersion(env);
  if (rawVersion && !SERVICE_VERSION_PATTERN.test(rawVersion)) {
    // 值可能来自任一变量；错误只提变量名，不回显具体值。
    throw new ConfigError('SERVICE_VERSION / GIT_SHA 只支持字母、数字、点、下划线、加号和连字符，最多 64 字符。');
  }
  return {
    enabled: true,
    url,
    ttlMs,
    timeoutMs,
    namespace,
    ...(rawVersion ? { serviceVersion: rawVersion } : {})
  };
}

/**
 * 公开部署入口的默认值：服务端配置凭证的简化版 C。
 *
 * 只有显式 `CHAT_MODE=preset` 才回到无 Key 演示，且同时回到 legacy/rule；
 * 缺省按 deepseek + simplified + rrf-rerank 启动，缺少 DEEPSEEK_API_KEY 时
 * 由 loadConfig 抛错，绝不静默退回预置答复。浏览器无法覆盖这些服务端配置。
 */
export function loadDeploymentConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const mode = (env.CHAT_MODE ?? 'deepseek').trim().toLowerCase();
  const simplifiedDefaults = mode === 'deepseek';
  const emotionAwareSetting = env.EMOTION_AWARE_ENABLED?.trim().toLowerCase();
  if (emotionAwareSetting && emotionAwareSetting !== 'true' && emotionAwareSetting !== 'false') {
    throw new ConfigError('EMOTION_AWARE_ENABLED 只支持 true 或 false。');
  }
  const config = loadConfig({
    ...env,
    CHAT_MODE: env.CHAT_MODE ?? 'deepseek',
    POLICY_ANSWER_CHAIN:
      env.POLICY_ANSWER_CHAIN ?? (simplifiedDefaults ? 'simplified' : 'legacy'),
    RETRIEVAL_STRATEGY: env.RETRIEVAL_STRATEGY ?? (simplifiedDefaults ? 'rrf-rerank' : 'rule'),
    RERANK_ENABLED: env.RERANK_ENABLED ?? (simplifiedDefaults ? 'true' : 'false')
  });
  // 只为应用入口解析情绪策略，订单工具与旧评测仍使用共有装配配置。
  if (config.chatMode === 'deepseek' && emotionAwareSetting) {
    config.emotionAwareEnabled = emotionAwareSetting === 'true';
  }
  return config;
}

export const LOCAL_EMBEDDING_MODEL = 'Xenova/bge-small-zh-v1.5';
export const LOCAL_EMBEDDING_DIMENSIONS = 512;

/** 构建、校验与服务只按显式配置选择空间，不凭环境中是否有 Key 猜测提供方。 */
export function parseEmbeddingConfig(env: NodeJS.ProcessEnv): Pick<ServerConfig,
  'embeddingProvider' | 'embeddingModel' | 'localEmbeddingCacheDir'> {
  const provider = env.EMBEDDING_PROVIDER?.trim().toLowerCase() || 'siliconflow';
  const model = env.EMBEDDING_MODEL?.trim();
  if (provider === 'siliconflow') return model ? { embeddingModel: model } : {};
  if (provider !== 'local') throw new ConfigError('EMBEDDING_PROVIDER 只支持 local 或 siliconflow。');
  if (model && model !== LOCAL_EMBEDDING_MODEL) {
    throw new ConfigError('本地 EMBEDDING_MODEL 只支持 Xenova/bge-small-zh-v1.5。');
  }
  return {
    embeddingProvider: 'local',
    embeddingModel: LOCAL_EMBEDDING_MODEL,
    localEmbeddingCacheDir: env.LOCAL_EMBEDDING_CACHE_DIR?.trim() || 'reports/models'
  };
}

/** 本地默认把演示状态写到工作目录下的 data，容器部署会覆盖为数据卷路径。 */
export const DEFAULT_DATABASE_PATH = 'data/shopcare.sqlite';

type OrderToolConfig = Pick<
  ServerConfig,
  'orderMcpUrl' | 'mcpInternalToken' | 'delegationSecret' | 'orderToolTimeoutMs'
>;

/** 订单工具端点与超时属于部署配置，不接受浏览器输入；错误只提变量名。 */
function parseOrderToolConfig(env: NodeJS.ProcessEnv): OrderToolConfig {
  // 只有显式配置端点才启用真实 MCP 客户端；未配置时本地开发使用替身。
  const orderMcpUrl = env.ORDER_MCP_URL?.trim() || undefined;
  const mcpInternalToken = env.MCP_INTERNAL_TOKEN?.trim() || undefined;
  const delegationSecret = env.MCP_DELEGATION_SECRET?.trim() || undefined;
  const rawTimeout = env.ORDER_TOOL_TIMEOUT_MS?.trim();
  const timeout = rawTimeout ? Number(rawTimeout) : undefined;
  if (
    timeout !== undefined &&
    (!Number.isSafeInteger(timeout) || timeout < 100 || timeout > 60_000)
  ) {
    throw new ConfigError('ORDER_TOOL_TIMEOUT_MS 只接受 100 到 60000 之间的整数毫秒。');
  }
  return {
    orderMcpUrl,
    ...(mcpInternalToken ? { mcpInternalToken } : {}),
    ...(delegationSecret ? { delegationSecret } : {}),
    ...(timeout !== undefined ? { orderToolTimeoutMs: timeout } : {})
  };
}

/** 服务器演示的两个访问模式都要求独立工具凭据，本机默认值只用于一键开发。 */
export function validateDemoMcpSecrets(token?: string, delegationSecret?: string): void {
  if (!token || !delegationSecret || token.length < 32 || delegationSecret.length < 32 || token === delegationSecret ||
      [token, delegationSecret].some((value) => value === 'shopcare-local-dev-token' || value === 'shopcare-local-signing-key')) {
    throw new ConfigError('服务器演示需要不同的 MCP_INTERNAL_TOKEN 和 MCP_DELEGATION_SECRET，每个至少 32 字符。');
  }
}

function parsePublicOrigin(value?: string): string | undefined {
  if (!value?.trim()) return undefined;
  try {
    const url = new URL(value.trim());
    if (url.protocol === 'https:' && url.pathname === '/' && !url.username && !url.password && !url.search && !url.hash) {
      return url.origin;
    }
  } catch {
    // 统一报告配置项，避免打印部署者输入。
  }
  throw new ConfigError('PUBLIC_ORIGIN 必须是 HTTPS 源地址。');
}

function readModelLimit(value: string | undefined, fallback: number, name: string): number {
  const result = value?.trim() ? Number(value) : fallback;
  if (!Number.isSafeInteger(result) || result < 1) {
    throw new ConfigError(`${name} 必须是正整数。`);
  }
  return result;
}

/**
 * 校验枚举、依赖凭证和业务限额。缺省选预置，部署调用方由 loadDeploymentConfig
 * 补默认值。真实模式必须提供非空 DeepSeek Key，错误信息只含变量名和允许取值。
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const demoAccess = env.DEMO_ACCESS_MODE?.trim() || undefined;
  if (demoAccess !== undefined && demoAccess !== 'local' && demoAccess !== 'restricted' && demoAccess !== 'public') {
    throw new ConfigError('DEMO_ACCESS_MODE 只支持 local、restricted 或 public。');
  }
  const trustedProxyAddress = env.TRUSTED_PROXY_ADDRESS?.trim() || undefined;
  if (trustedProxyAddress && !isIP(trustedProxyAddress)) {
    throw new ConfigError('TRUSTED_PROXY_ADDRESS 必须是最后一跳代理的 IP 地址。');
  }
  const publicOrigin = parsePublicOrigin(env.PUBLIC_ORIGIN);
  const modelBudget = demoAccess === 'restricted' || demoAccess === 'public'
    ? {
        maxConcurrent: readModelLimit(env.MODEL_CONCURRENT_ROUNDS, DEFAULT_MODEL_BUDGET.maxConcurrent, 'MODEL_CONCURRENT_ROUNDS'),
        dailyCalls: readModelLimit(env.MODEL_DAILY_CALL_LIMIT, DEFAULT_MODEL_BUDGET.dailyCalls, 'MODEL_DAILY_CALL_LIMIT')
      }
    : undefined;
  const demoNetwork = {
    ...(modelBudget ? { modelBudget } : {}),
    ...(demoAccess ? { demoAccess } : {}),
    ...(trustedProxyAddress ? { trustedProxyAddress } : {}),
    ...(publicOrigin ? { publicOrigin } : {})
  } satisfies Partial<ServerConfig>;
  // 未设置 CHAT_MODE 时按预置模式处理，取值大小写和首尾空白都归一化。
  const rawMode = (env.CHAT_MODE ?? 'preset').trim().toLowerCase();
  // 只接受两种已知模式，拼错的值直接报错，避免被当成预置模式悄悄放行。
  if (rawMode !== 'preset' && rawMode !== 'deepseek') {
    throw new ConfigError('CHAT_MODE 只支持 preset 或 deepseek。');
  }

  // 预置模式无需 DeepSeek 凭证，保留显式兼容的检索参数以供现有调用方对照。
  const retrievalStrategy = parseRetrievalStrategy(env.RETRIEVAL_STRATEGY);
  const policyAnswerChain = parsePolicyAnswerChain(env.POLICY_ANSWER_CHAIN);
  // 候选链路依赖生成模式；预置模式显式启用时直接报错，不能静默回到旧门禁。
  if (rawMode === 'preset' && policyAnswerChain && policyAnswerChain !== 'legacy') {
    throw new ConfigError('CHAT_MODE=preset 时 POLICY_ANSWER_CHAIN 只支持 legacy。请修改模式或链路。');
  }
  const siliconFlowApiKey = env.SILICONFLOW_API_KEY?.trim() || undefined;
  const embedding = parseEmbeddingConfig(env);
  // 空串按未设置处理：显式撤销路径并重启即可回到逐次在线编码的原路线。
  const policyVectorIndexPath = env.POLICY_VECTOR_INDEX_PATH?.trim() || undefined;
  const policyVectorBackend = parsePolicyVectorBackend(env.POLICY_VECTOR_BACKEND);
  if (embedding.embeddingProvider === 'local' && policyVectorBackend === 'milvus') {
    throw new ConfigError('EMBEDDING_PROVIDER=local 只支持 memory 后端。');
  }
  const milvusVector = policyVectorBackend === 'milvus'
    ? parseMilvusVectorConfig(env, policyVectorIndexPath)
    : undefined;
  const rerankEnabled = env.RERANK_ENABLED?.trim().toLowerCase() === 'true';
  const rerankModel = env.RERANK_MODEL?.trim() || undefined;
  const directAnswer = rawMode === 'deepseek' ? parseDirectAnswerConfig(env) : undefined;
  // 缓存属于公开政策答复路径，与直答一样只在真实模式启用；预置演示不引入 Redis 依赖。
  const answerCache = rawMode === 'deepseek' ? parseAnswerCacheConfig(env) : undefined;
  // 追踪默认关闭：只有显式配置时才把模式写进返回值，未启用时配置对象保持原样。
  const tracing = parseTraceMode(env.TRACE_MODE, env);
  const traceConfig = tracing.traceMode === 'off' ? {} : tracing;
  // 服务名固定；版本与环境只在开启追踪时解析，未开追踪的部署不会被新变量影响。
  const resourceIdentity = tracing.traceMode === 'off' ? {} : parseResourceIdentity(env);

  if (rawMode === 'preset') {
    return {
      chatMode: 'preset',
      ...demoNetwork,
      ...(retrievalStrategy ? { retrievalStrategy } : {}),
      ...(policyAnswerChain ? { policyAnswerChain } : {}),
      ...(siliconFlowApiKey ? { siliconFlowApiKey } : {}),
      ...embedding,
      ...(policyVectorIndexPath ? { policyVectorIndexPath } : {}),
      ...(policyVectorBackend ? { policyVectorBackend } : {}),
      ...(milvusVector ? { milvusVector } : {}),
      ...(rerankEnabled ? { rerankEnabled } : {}),
      ...(rerankModel ? { rerankModel } : {}),
      ...traceConfig,
      ...resourceIdentity,
      ...parseOrderToolConfig(env)
    };
  }

  const apiKey = env.DEEPSEEK_API_KEY?.trim();
  // 真实模式必须有非空 Key，否则请求期才会失败且难以定位。
  if (!apiKey) {
    throw new ConfigError('真实模式缺少必填环境变量 DEEPSEEK_API_KEY。');
  }

  const preclassificationSetting = env.POLICY_PRECLASSIFICATION_ENABLED?.trim().toLowerCase();
  const policyPreclassificationEnabled = preclassificationSetting
    ? preclassificationSetting === 'true'
    : policyAnswerChain === 'simplified';

  return {
    chatMode: 'deepseek',
    ...demoNetwork,
    deepseekApiKey: apiKey,
    ...(retrievalStrategy ? { retrievalStrategy } : {}),
    ...(policyAnswerChain ? { policyAnswerChain } : {}),
    ...(siliconFlowApiKey ? { siliconFlowApiKey } : {}),
    ...embedding,
    ...(policyVectorIndexPath ? { policyVectorIndexPath } : {}),
    ...(policyVectorBackend ? { policyVectorBackend } : {}),
    ...(milvusVector ? { milvusVector } : {}),
    ...(rerankEnabled ? { rerankEnabled } : {}),
    ...(rerankModel ? { rerankModel } : {}),
    ...(directAnswer ? { directAnswer } : {}),
    ...(policyPreclassificationEnabled ? { policyPreclassificationEnabled } : {}),
    ...(answerCache ? { answerCache } : {}),
    ...traceConfig,
    ...resourceIdentity,
    ...parseOrderToolConfig(env)
  };
}
