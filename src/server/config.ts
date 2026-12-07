import { existsSync, readFileSync } from 'node:fs';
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

/** 精排后直答的服务端门槛；开发与评测可分别设置，浏览器不能覆盖。 */
export interface DirectAnswerConfig {
  enabled: boolean;
  multiTop1Min: number;
  multiTop2Max: number;
  singleMin: number;
}

export interface ServerConfig {
  chatMode: DeploymentMode;
  /** 只在真实模式下存在，仅用于服务端直达 DeepSeek 官方端点。 */
  deepseekApiKey?: string;
  /** SQLite 文件路径；容器通过环境变量指向持久化数据卷。 */
  databasePath?: string;
  /** 政策检索策略；缺省为规则基线，保证公开演示无需凭证。 */
  retrievalStrategy?: RetrievalStrategy;
  /** 政策回答链路；缺省沿用原有门禁，候选链路只在受控配置启用。 */
  policyAnswerChain?: PolicyAnswerChain;
  /** 硅基流动 Key；只在服务端构造向量适配器时使用，不进入对外响应。 */
  siliconFlowApiKey?: string;
  /** 向量模型名；缺省使用 BAAI/bge-large-zh-v1.5。 */
  embeddingModel?: string;
  /** RRF 之后是否启用重排；缺省关闭，收益不足不改变默认。 */
  rerankEnabled?: boolean;
  /** 重排模型名；缺省使用 BAAI/bge-reranker-v2-m3。 */
  rerankModel?: string;
  /** 精排后直答配置；门槛未冻结前缺省关闭，继续走生成。 */
  directAnswer?: DirectAnswerConfig;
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
  const rawVersion = env.SERVICE_VERSION?.trim() || env.GIT_SHA?.trim() || readPackageVersion();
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

function parseUnitScore(
  value: string | undefined,
  name: string,
  fallback: number
): number {
  const raw = value?.trim();
  if (!raw) {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
    throw new ConfigError(`${name} 必须是 0 到 1 之间的分数。`);
  }
  return parsed;
}

/** 直答缺省关闭；显式开启时三项门槛必须由服务端配置，浏览器无法传入。 */
export function parseDirectAnswerConfig(
  env: NodeJS.ProcessEnv = process.env
): DirectAnswerConfig | undefined {
  if (env.DIRECT_ANSWER_ENABLED?.trim().toLowerCase() !== 'true') {
    return undefined;
  }
  const multiTop1Min = parseUnitScore(env.DIRECT_ANSWER_MULTI_TOP1_MIN, 'DIRECT_ANSWER_MULTI_TOP1_MIN', 0.98);
  const multiTop2Max = parseUnitScore(env.DIRECT_ANSWER_MULTI_TOP2_MAX, 'DIRECT_ANSWER_MULTI_TOP2_MAX', 0.4);
  const singleMin = parseUnitScore(env.DIRECT_ANSWER_SINGLE_MIN, 'DIRECT_ANSWER_SINGLE_MIN', 0.98);
  if (multiTop1Min <= multiTop2Max) {
    throw new ConfigError('多候选直答的第一名下限必须高于第二名上限。');
  }
  return { enabled: true, multiTop1Min, multiTop2Max, singleMin };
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

/**
 * 解析部署者提供的运行时配置。
 *
 * 默认使用预置模式，公开演示无需任何外部凭证；真实模式必须显式提供 Key。
 * 错误信息只包含变量名和允许的取值，方便部署者排查且不会把 Key 写进日志。
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  // 未设置 CHAT_MODE 时按预置模式处理，取值大小写和首尾空白都归一化。
  const rawMode = (env.CHAT_MODE ?? 'preset').trim().toLowerCase();
  // 只接受两种已知模式，拼错的值直接报错，避免被当成预置模式悄悄放行。
  if (rawMode !== 'preset' && rawMode !== 'deepseek') {
    throw new ConfigError('CHAT_MODE 只支持 preset 或 deepseek。');
  }

  // 预置模式不需要任何凭证，公开演示直接返回最小配置。
  const retrievalStrategy = parseRetrievalStrategy(env.RETRIEVAL_STRATEGY);
  const policyAnswerChain = parsePolicyAnswerChain(env.POLICY_ANSWER_CHAIN);
  // 候选链路依赖生成模式；预置模式显式启用时直接报错，不能静默回到旧门禁。
  if (rawMode === 'preset' && policyAnswerChain && policyAnswerChain !== 'legacy') {
    throw new ConfigError('候选链路需要 CHAT_MODE=deepseek，预置模式只支持 legacy。');
  }
  const siliconFlowApiKey = env.SILICONFLOW_API_KEY?.trim() || undefined;
  const embeddingModel = env.EMBEDDING_MODEL?.trim() || undefined;
  const rerankEnabled = env.RERANK_ENABLED?.trim().toLowerCase() === 'true';
  const rerankModel = env.RERANK_MODEL?.trim() || undefined;
  const directAnswer = rawMode === 'deepseek' ? parseDirectAnswerConfig(env) : undefined;
  // 追踪默认关闭：只有显式配置时才把模式写进返回值，未启用时配置对象保持原样。
  const tracing = parseTraceMode(env.TRACE_MODE, env);
  const traceConfig = tracing.traceMode === 'off' ? {} : tracing;
  // 服务名固定；版本与环境只在开启追踪时解析，未开追踪的部署不会被新变量影响。
  const resourceIdentity = tracing.traceMode === 'off' ? {} : parseResourceIdentity(env);

  if (rawMode === 'preset') {
    return {
      chatMode: 'preset',
      ...(retrievalStrategy ? { retrievalStrategy } : {}),
      ...(policyAnswerChain ? { policyAnswerChain } : {}),
      ...(siliconFlowApiKey ? { siliconFlowApiKey } : {}),
      ...(embeddingModel ? { embeddingModel } : {}),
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

  return {
    chatMode: 'deepseek',
    deepseekApiKey: apiKey,
    ...(retrievalStrategy ? { retrievalStrategy } : {}),
    ...(policyAnswerChain ? { policyAnswerChain } : {}),
    ...(siliconFlowApiKey ? { siliconFlowApiKey } : {}),
    ...(embeddingModel ? { embeddingModel } : {}),
    ...(rerankEnabled ? { rerankEnabled } : {}),
    ...(rerankModel ? { rerankModel } : {}),
    ...(directAnswer ? { directAnswer } : {}),
    ...traceConfig,
    ...resourceIdentity,
    ...parseOrderToolConfig(env)
  };
}
