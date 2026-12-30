import Fastify, { type FastifyInstance } from 'fastify';
import { createAddressStore, type AddressStore } from './address/store.js';
import { trustedRequestProtocol } from './http/same-origin.js';
import { registerAddressRoute } from './address/route.js';
import { openDatabase } from './db/database.js';
import { registerChatRoute } from './chat/route.js';
import { registerChatStreamRoute } from './chat/stream-route.js';
import { registerChatContextRoute } from './chat/context-route.js';
import { createFeedbackBindings } from './feedback/bindings.js';
import { registerFeedbackRoute } from './feedback/route.js';
import { createFeedbackStore, registerFeedbackRetention } from './feedback/store.js';
import { createChatContextStore } from './chat/context-store.js';
import { createHandoffStore } from './handoff/handoff-store.js';
import { registerHandoffReadRoutes } from './handoff/handoff-route.js';
import { createHandoffClassifier } from './chat/handoff-classifier.js';
import { createModelBudget, DEFAULT_MODEL_BUDGET } from './chat/model-budget.js';
import type { MultiPolicyRuntime } from './policy/multi-policy.js';
import {
  answerFingerprint,
  type AnswerCacheStore
} from './chat/answer-cache.js';
import { createRedisAnswerCacheStore } from './chat/redis-answer-cache.js';
import {
  DEFAULT_DATABASE_PATH,
  ConfigError,
  parsePolicyAnswerChain,
  parseRetrievalStrategy,
  readServiceVersion,
  validateDemoMcpSecrets,
  type ServerConfig
} from './config.js';
import {
  createSqliteDemoRepository,
  type DemoRepository
} from './demo-session/repository.js';
import { registerDemoSessionRoute } from './demo-session/route.js';
import { createDeepSeekClient, type DeepSeekGenerator } from './deepseek/client.js';
import { registerExchangeRoute } from './exchange/route.js';
import {
  FAQ_CORPUS,
  FAQ_CORPUS_PROBLEMS,
  FAQ_CORPUS_VERSION,
  POLICY_INDEX
} from './faq/corpus.js';
import { createLocalEmbeddings } from './faq/local-embedding.js';
import {
  createSiliconFlowEmbeddings,
  DEFAULT_EMBEDDING_DIMENSIONS,
  DEFAULT_EMBEDDING_MODEL,
  type EmbeddingClient
} from './faq/vector.js';
import {
  loadRuntimePolicyVectorIndex,
  milvusUnverifiedPolicyVectorIndex,
  type PolicyVectorIndexLoad
} from './faq/policy-vectors/runtime.js';
import {
  createMilvusVectorStore,
  createOnlinePolicyVectorRuntime,
  type OnlinePolicyVectorRuntime,
  type VectorStore
} from './faq/policy-vectors/index.js';
import {
  createSiliconFlowRerank,
  type RerankClient
} from './faq/hybrid.js';
import type { RouteObserver } from './chat/retrieval-route.js';
import type { ObservePolicyCandidates, PolicyCandidateSelection } from './policy/collect-candidates.js';
import { findCorpusProblems } from './faq/validate.js';
import { buildContentSecurityPolicy, createCspNonce } from './http/csp.js';
import { DEFAULT_RATE_LIMIT, createRateLimiter } from './http/rate-limit.js';
import { createOrderToolClient, createReturnToolClient, type OrderToolClient, type ReturnToolClient } from './orders-mcp/client.js';
import { createLocalOrderToolClient } from './orders-mcp/local-client.js';
import { createTracing, withUpstreamTiming, type SupportTracer } from './tracing/index.js';
import { createServiceCircuits } from './service-circuit.js';
import { recordServiceCircuit } from './tracing/timing.js';
import { createAfterSalesSwitch } from './flows/after-sales-switch.js';
import { createReturnStore } from './returns/store.js';
import { createReturnSubmissionStore } from './returns/submission-store.js';
import { registerReturnRoute } from './returns/route.js';

export interface BuildAppOptions {
  /** 部署模式；测试可直接注入，生产由 index.ts 从环境变量解析。 */
  config?: ServerConfig;
  /** 受控替身；未提供且处于真实模式时使用官方客户端。 */
  generate?: DeepSeekGenerator;
  /** 测试注入优先，其余按本地模型或硅基流动凭证装配。 */
  embeddingClient?: EmbeddingClient;
  /** 实例级预计算索引加载结果替身；未提供时按配置路径在启动时只读加载一次。 */
  policyVectorIndex?: PolicyVectorIndexLoad;
  /** 显式向量后端实例替身；未提供且选择 Milvus 时构造只读查询适配器。 */
  vectorStore?: VectorStore;
  /** 在线绑定运行时替身；未提供且显式选择 Milvus 时构造周期复核运行时。 */
  onlinePolicyVectorRuntime?: OnlinePolicyVectorRuntime;
  /** 测试可缩短 Milvus 复核间隔与绑定寿命；生产使用默认 30 秒/90 秒。 */
  policyVectorRecheckIntervalMs?: number;
  policyVectorBindingTtlMs?: number;
  /** 重排适配器替身；未提供且显式启用重排并有 Key 时构造官方适配器。 */
  rerankClient?: RerankClient;
  /** 仅用于同题评测。只变更交给精排器的候选数，生成预算不变。 */
  rerankCandidatePool?: 5 | 10;
  /** 查询策略组别；仅服务端评测装配注入，生产缺省 B，不接受客户端指定。 */
  contextualQueryGroup?: import('./policy/contextual-query-rewrite.js').ContextualQueryGroup;
  /** 实际检索路线观测器；评测注入，生产不设置。 */
  observeRoute?: RouteObserver;
  /** 受控评测使用的候选观测回调，仅在非生产装配中接入。 */
  observePolicyCandidates?: ObservePolicyCandidates;
  /** 受控评测使用的候选选择与精排范围，仅在非生产装配中接入。 */
  candidateSelection?: PolicyCandidateSelection;
  /** 测试可注入持久化替身；未提供时按配置打开 SQLite。 */
  repository?: DemoRepository;
  /** 测试可注入版本化商品目录；未提供时用仓库 SQLite 快照。 */
  productCatalog?: import('./products/catalog.js').ProductCatalog;
  /** 工单存储替身，与注入的演示会话仓储配合使用。 */
  handoffStore?: import('./handoff/handoff-store.js').HandoffStore;
  /** 同页咨询记忆替身；未提供时创建进程内实例，重启即为空。 */
  chatContextStore?: import('./chat/context-store.js').ChatContextStore;
  /** 测试可注入改地址存储；未提供时按配置打开同一 SQLite 文件。 */
  addressStore?: AddressStore;
  /** 可控时钟，用于验证会话过期和容器重建后的恢复。 */
  now?: () => number;
  /** 服务端对照装配。启用时每实例单独计数，测试可注入单调时钟。 */
  serviceCircuit?: { now?: () => number } | false;
  /** 公开接口限流参数；测试可调小窗口和额度，生产使用默认值。 */
  rateLimit?: { limit?: number; windowMs?: number };
  /** 追踪器替身；未提供时按配置构造，默认关闭。 */
  tracer?: SupportTracer;
  /** 转人工歧义分类器替身；未提供且真实模式时构造官方客户端。 */
  handoffClassifier?: import('./chat/semantic-safety.js').SafetyCapableClassifier;
  /** 语义安全门；生产入口显式启用（B），显式 false 回滚 B0，不接受客户端声明。 */
  semanticSafetyEnabled?: boolean;
  /** 评测可显式选择情绪 A/B；生产入口由服务端配置决定。 */
  emotionAwareEnabled?: boolean;
  /** 订单工具客户端替身；未提供时按配置构造真实 MCP 客户端。 */
  orderToolClient?: OrderToolClient;
  /** 退货写工具替身，未配置真实 MCP 时不回退到本地写入。 */
  returnToolClient?: ReturnToolClient;
  /** 缓存存储替身；未提供且配置启用时构造单一 Redis 连接。 */
  answerCacheStore?: AnswerCacheStore;
  /** 历史拆分回放只用于测试和离线评测，必须显式注入分类替身。 */
  policyPlanReplay?: MultiPolicyRuntime;
  /** 生产部署标记；开启后强制校验订单工具端点与两把独立密钥。 */
  production?: boolean;
  /** 监听成功后输出仅含已知状态的运行摘要。 */
  logStartup?: boolean;
}

/**
 * 创建 Fastify 应用。测试直接调用 `inject` 验证 HTTP 行为，
 * 生产入口只在返回的实例上补充静态资源注册。
 */
export function buildApp(options: BuildAppOptions = {}): FastifyInstance {
  // 未注入配置的测试可使用预置；正式入口明确传入已校验的部署配置。
  const config = options.config ?? { chatMode: 'preset' };
  const serverDemo = config.demoAccess === 'restricted' || config.demoAccess === 'public';
  if (options.production && serverDemo) {
    validateDemoMcpSecrets(config.mcpInternalToken, config.delegationSecret);
  }
  if (config.demoAccess === 'public' && (!config.publicOrigin || !config.trustedProxyAddress)) {
    throw new ConfigError('公开部署需要 PUBLIC_ORIGIN 与 TRUSTED_PROXY_ADDRESS。');
  }
  // 生产守卫下沉到装配层：任何调用方只要标记生产，就不能静默退化为本地直读；
  // 显式配置端点时也必须同时提供两把不同的密钥。
  if (!options.orderToolClient) {
    if (!config.orderMcpUrl && options.production) {
      throw new ConfigError('生产部署必须配置 ORDER_MCP_URL，且不能注入直读替身。');
    }
    if (
      config.orderMcpUrl &&
      (!config.mcpInternalToken ||
        !config.delegationSecret ||
        config.mcpInternalToken === config.delegationSecret)
    ) {
      throw new ConfigError('配置 ORDER_MCP_URL 时必须提供两把不同的 MCP 密钥。');
    }
  }
  // 注入配置的策略也走同一校验；浏览器传来的字段无法绕过这里的取值约束。
  config.retrievalStrategy = parseRetrievalStrategy(config.retrievalStrategy);
  config.policyAnswerChain = parsePolicyAnswerChain(config.policyAnswerChain);
  const trustedAddress = config.trustedProxyAddress?.replace(/^::ffff:/u, '');
  const isProxy = (address?: string) => !!trustedAddress && address?.replace(/^::ffff:/u, '') === trustedAddress;
  const app = Fastify({
    logger: false,
    bodyLimit: 16 * 1024,
    trustProxy: (address, hop) => hop === 0 && isProxy(address)
  });
  app.decorateRequest('shopcareProxyTrusted', false);
  app.addHook('onRequest', async (request, reply) => {
    request.shopcareProxyTrusted = isProxy(request.raw.socket.remoteAddress);
    if (config.demoAccess === 'public' && request.url !== '/healthz' &&
        (trustedRequestProtocol(request) !== 'https' || `https://${request.headers.host}` !== config.publicOrigin)) {
      await reply.code(403).send({ status: 'forbidden', message: '请通过已配置的 HTTPS 地址访问。' });
    }
  });

  // 追踪默认关闭：注入替身时用替身，否则按配置构造；关闭模式不创建任何出口。
  const rawTracing = options.tracer
    ? { tracer: options.tracer, shutdown: () => options.tracer!.shutdown() }
    : createTracing({
        mode: config.traceMode ?? 'off',
        ...(config.serviceVersion ? { serviceVersion: config.serviceVersion } : {}),
        ...(config.deploymentEnvironment
          ? { deploymentEnvironment: config.deploymentEnvironment }
          : {}),
        ...(config.traceMode === 'langfuse'
          ? {
              langfuse: {
                publicKey: config.langfusePublicKey,
                secretKey: config.langfuseSecretKey,
                ...(config.langfuseBaseUrl ? { baseUrl: config.langfuseBaseUrl } : {})
              }
            }
          : {})
      });
  // 包裹追踪器：每轮请求建立隔离的分段日志，适配器在消费点写入，结算 Span 时合并。
  // 追踪关闭时 noop 句柄不产生记录，分段日志也不会进入导出或响应。
  const tracing = {
    tracer: withUpstreamTiming(rawTracing.tracer),
    shutdown: () => rawTracing.shutdown()
  };
  // 关闭时刷新导出队列；shutdown 内部吞掉导出故障，不影响进程退出。
  app.addHook('onClose', async () => {
    await tracing.shutdown();
  });

  // 缓存连接只在配置启用时创建；替身优先，连接故障不影响服务启动。
  const answerCacheStore =
    options.answerCacheStore ??
    (config.answerCache?.enabled && config.answerCache.url
      ? createRedisAnswerCacheStore(config.answerCache.url)
      : undefined);
  if (answerCacheStore && 'close' in answerCacheStore && !options.answerCacheStore) {
    app.addHook('onClose', async () => {
      await (answerCacheStore as { close: () => Promise<void> }).close();
    });
  }
  // 对照实验必须实际检索，且不能把试验结果写入日常回答缓存。
  const rerankCandidatePool = options.production ? undefined : options.rerankCandidatePool;
  const answerCacheRuntime = rerankCandidatePool === undefined && config.answerCache?.enabled && answerCacheStore
    ? {
        config: config.answerCache,
        store: answerCacheStore,
        fingerprint: answerFingerprint({
          strategy: config.retrievalStrategy,
          answerChain: config.policyAnswerChain,
          rerankEnabled: config.rerankEnabled,
          embeddingModel: config.embeddingProvider === 'local' ? 'local/' + config.embeddingModel : config.embeddingModel,
          rerankModel: config.rerankModel,
          serviceVersion: config.answerCache.serviceVersion ?? config.serviceVersion
        }),
        corpusVersion: FAQ_CORPUS_VERSION,
        corpus: FAQ_CORPUS
      }
    : undefined;

  const databasePath = config.databasePath ?? process.env.DATABASE_PATH ?? DEFAULT_DATABASE_PATH;
  const modelBudgetDb = serverDemo && (config.deepseekApiKey || config.siliconFlowApiKey)
    ? openDatabase(databasePath)
    : undefined;
  const modelBudget = modelBudgetDb
    ? createModelBudget(modelBudgetDb, config.modelBudget ?? DEFAULT_MODEL_BUDGET, options.now)
    : undefined;
  const budgetedFetch = modelBudget?.wrapFetch(fetch);
  if (modelBudgetDb) app.addHook('onClose', async () => modelBudgetDb.close());
  const serviceCircuits = options.serviceCircuit ? createServiceCircuits({
    ...options.serviceCircuit,
    onEvent: recordServiceCircuit
  }) : undefined;
  if (serviceCircuits) app.addHook('onClose', async () => serviceCircuits.close());

  let { generate } = options;
  // 只有真实模式且外部没注入替身时才准备官方客户端；预置模式不触碰密钥。
  if (config.chatMode === 'deepseek' && !generate) {
    // 缺 Key 直接终止构建，避免带着无效凭证启动、到请求期才失败。
    if (!config.deepseekApiKey) {
      throw new ConfigError('真实模式缺少必填环境变量 DEEPSEEK_API_KEY。');
    }
    // createDeepSeekClient 建立服务端直达官方端点的生成器，Key 只留在服务端。
    generate = createDeepSeekClient({ apiKey: config.deepseekApiKey, fetchImpl: budgetedFetch, serviceCircuits });
  }

  // 显式本地优先于云端凭证，推理失败交给既有 BM25 降级。
  // 测试可注入替身验证真实调用路径，Key 只进请求头不进入响应。
  let embeddingClient = options.embeddingClient;
  if (!embeddingClient && config.embeddingProvider === 'local') {
    embeddingClient = createLocalEmbeddings(config.localEmbeddingCacheDir);
  } else if (!embeddingClient && config.siliconFlowApiKey) {
    embeddingClient = createSiliconFlowEmbeddings({
      apiKey: config.siliconFlowApiKey,
      fetchImpl: budgetedFetch,
      serviceCircuits,
      ...(config.embeddingModel ? { model: config.embeddingModel } : {})
    });
  }

  // 预计算索引只在显式配置路径时于启动时只读加载一次：校验失败保持不可用，
  // 绝不在访客请求内重建或外呼。模型与维度按实际查询适配器核对，禁止混用向量空间。
  // 无凭证时仍按部署配置核对制品，避免把跨模型文件判为可用。
  const expectedEmbedding = {
    provider: embeddingClient?.provider ?? 'siliconflow',
    model: embeddingClient?.model ?? config.embeddingModel ?? DEFAULT_EMBEDDING_MODEL,
    dimensions: embeddingClient?.dimensions ?? DEFAULT_EMBEDDING_DIMENSIONS
  } as const;
  const policyVectorIndex =
    options.policyVectorIndex ??
    (config.milvusVector
      ? milvusUnverifiedPolicyVectorIndex()
      : loadRuntimePolicyVectorIndex({
          path: config.policyVectorIndexPath,
          index: POLICY_INDEX,
          expected: expectedEmbedding
        }));
  // 显式 Milvus 只构造只读适配器；工厂不导入 SDK，首次读写绑定或搜索时才连接。
  const vectorStore =
    options.vectorStore ??
    (config.milvusVector ? createMilvusVectorStore({ config: config.milvusVector }) : undefined);
  const onlinePolicyVectorRuntime =
    options.onlinePolicyVectorRuntime ??
    (config.milvusVector && vectorStore
      ? createOnlinePolicyVectorRuntime({
          store: vectorStore,
          target: config.milvusVector,
          index: POLICY_INDEX,
          model: expectedEmbedding.model,
          dimensions: expectedEmbedding.dimensions,
          ...(options.policyVectorRecheckIntervalMs !== undefined
            ? { recheckIntervalMs: options.policyVectorRecheckIntervalMs }
            : {}),
          ...(options.policyVectorBindingTtlMs !== undefined
            ? { bindingTtlMs: options.policyVectorBindingTtlMs }
            : {})
        })
      : undefined);
  onlinePolicyVectorRuntime?.start();
  if (onlinePolicyVectorRuntime) {
    app.addHook('onClose', async () => {
      onlinePolicyVectorRuntime.stop();
    });
  }
  if (vectorStore && !options.vectorStore) {
    app.addHook('onClose', async () => {
      await vectorStore.close();
    });
  }

  // 重排默认关闭；只有显式开启且有凭证时才构造官方适配器。
  const rerankClient =
    options.rerankClient ??
    (config.rerankEnabled && config.siliconFlowApiKey
      ? createSiliconFlowRerank({
          apiKey: config.siliconFlowApiKey,
          fetchImpl: budgetedFetch,
          serviceCircuits,
          ...(config.rerankModel ? { model: config.rerankModel } : {})
        })
      : undefined);

  if (options.logStartup) {
    const strategy = config.retrievalStrategy ?? 'rule';
    let retrievalNote = '';
    if (strategy !== 'rule' && strategy !== 'bm25') {
      if (config.milvusVector) {
        const milvusState = onlinePolicyVectorRuntime?.status().state;
        if (milvusState === 'verified') {
          retrievalNote = '（Milvus 已核验）';
        } else if (milvusState === 'unavailable') {
          retrievalNote = '（Milvus 不可用，回退 BM25）';
        } else {
          retrievalNote = '（Milvus 已配置，核验中）';
        }
      } else if (policyVectorIndex.status === 'unavailable') {
        retrievalNote = '（预计算索引不可用，回退 BM25）';
      } else if (!embeddingClient) {
        retrievalNote = '（缺少 SiliconFlow 凭证，回退 BM25）';
      } else {
        retrievalNote = '（实际路线待请求确认）';
      }
    }
    const keyStatus = (configured: boolean) => (configured ? '已配置，未验证' : '关闭');
    app.addHook('onListen', async () => {
      console.log(
        `[启动] 模式 ${config.chatMode} · 回答链 ${config.policyAnswerChain ?? 'legacy'} · 检索 ${strategy}${retrievalNote} · 重排 ${keyStatus(!!rerankClient)}`
      );
      console.log(
        `[启动] Redis 缓存 ${keyStatus(!!answerCacheRuntime)} · 追踪 ${config.traceMode ?? 'off'}${config.traceMode === 'langfuse' ? '（已配置，未验证）' : ''} · 订单工具 ${keyStatus(!!config.orderMcpUrl)}`
      );
    });
  }

  // 测试可注入替身；生产默认打开配置指向的 SQLite 文件（容器内为持久卷）。

  const repository =
    options.repository ??
    createSqliteDemoRepository({ databasePath });
  // 改地址存储与会话仓储共用同一数据库文件；注入替身时测试自行管理。
  const sharedMemoryDb = databasePath === ':memory:' ? repository.database : undefined;
  const addressDb = options.addressStore ? null : sharedMemoryDb ?? openDatabase(databasePath);
  const returnDb = repository.database ?? addressDb ?? openDatabase(databasePath);
  const returnStore = createReturnStore(returnDb);
  const returnSubmissionStore = createReturnSubmissionStore(returnDb);
  if (returnDb !== repository.database && returnDb !== addressDb) {
    app.addHook('onClose', async () => returnDb.close());
  }
  const handoffDb = options.handoffStore || repository.handoffStore ? null : openDatabase(databasePath);
  const handoffStore = options.handoffStore ?? repository.handoffStore ?? createHandoffStore(handoffDb!);
  if (handoffDb) app.addHook('onClose', async () => handoffDb.close());
  let addressStore: AddressStore;
  try {
    addressStore = options.addressStore ?? createAddressStore(addressDb!, serverDemo);
  } catch (error) {
    if (addressDb !== sharedMemoryDb) addressDb?.close();
    modelBudgetDb?.close();
    if (!options.repository) repository.close();
    throw error;
  }
  // 只有自建的连接才由框架释放；注入的替身由测试自行管理生命周期。
  if (!options.repository || addressDb) {
    app.addHook('onClose', async () => {
      // 关闭数据库连接，让 WAL 数据落盘且不留下文件句柄。
      if (!options.repository) {
        repository.close();
      }
      if (addressDb !== sharedMemoryDb) addressDb?.close();
    });
  }

  // 订单工具客户端：显式配置端点时走真实 MCP；本地开发保留直读替身。
  const orderToolClient =
    options.orderToolClient ??
    (config.orderMcpUrl
      ? createOrderToolClient({
          endpoint: config.orderMcpUrl,
          internalToken: config.mcpInternalToken ?? '',
          delegationSecret: config.delegationSecret ?? '',
          serviceCircuits,
          ...(config.orderToolTimeoutMs ? { timeoutMs: config.orderToolTimeoutMs } : {})
        })
      : createLocalOrderToolClient(repository));
  const returnToolClient = options.returnToolClient ??
    (config.orderMcpUrl && config.mcpInternalToken && config.delegationSecret
      ? createReturnToolClient({
          endpoint: config.orderMcpUrl,
          internalToken: config.mcpInternalToken,
          delegationSecret: config.delegationSecret,
          timeoutMs: config.orderToolTimeoutMs,
          now: options.now
        })
      : undefined);

  // 每个响应使用独立 nonce；页面 HTML 会写入同一值供 antd 注入运行时样式。
  app.decorateRequest('cspNonce', '');
  app.addHook('onRequest', async (request, reply) => {
    // createCspNonce 生成本次响应唯一的随机值，固定值会被注入内容复用。
    const nonce = createCspNonce();
    request.cspNonce = nonce;
    // buildContentSecurityPolicy 按 nonce 生成 CSP 头：脚本仅同源，样式须带 nonce。
    reply.header('content-security-policy', buildContentSecurityPolicy(nonce));
  });

  // 就绪意味着服务能读取到可支撑带出处回答的语料；这里不暴露具体缺项。
  app.get('/healthz', async (_request, reply) => {
    // 构建期关联问题（重复条款、FAQ 指向缺失条款）与条目完整性任一不通过，
    // 都不宣称就绪：损坏语料可能产出被拼接的出处，不能对外服务。
    if (FAQ_CORPUS_PROBLEMS.length > 0 || findCorpusProblems(FAQ_CORPUS).length > 0) {
      return reply.code(503).send({ status: 'unavailable' });
    }

    return {
      status: 'ok',
      faq: {
        version: FAQ_CORPUS_VERSION,
        entries: FAQ_CORPUS.length
      }
    };
  });

  // 领取和问答各自使用独立窗口，避免一个入口的高频请求挤占另一个入口。
  const rateLimitOptions = {
    limit: options.rateLimit?.limit ?? DEFAULT_RATE_LIMIT.limit,
    windowMs: options.rateLimit?.windowMs ?? DEFAULT_RATE_LIMIT.windowMs,
    now: options.now
  };
  // createRateLimiter 建立进程内按来源 IP 计数的固定窗口，各实例互不共享额度。
  const sessionRateLimiter = createRateLimiter(rateLimitOptions);
  const chatRateLimiter = createRateLimiter(rateLimitOptions);
  const exchangeRateLimiter = createRateLimiter(rateLimitOptions);
  const returnRateLimiter = createRateLimiter(rateLimitOptions);
  const addressRateLimiter = createRateLimiter(rateLimitOptions);
  // 咨询记忆：单实例进程内存储，只有同页咨询句柄能读写，不签发业务会话。
  const contextRateLimiter = createRateLimiter(rateLimitOptions);
  const chatContextStore = options.chatContextStore ?? createChatContextStore();
  const feedbackNow = options.now ?? Date.now;
  const feedbackBindings = createFeedbackBindings(repository, feedbackNow);
  registerFeedbackRetention(app, returnDb, feedbackNow);
  registerFeedbackRoute(app, {
    bindings: feedbackBindings,
    store: createFeedbackStore(returnDb, config.serviceVersion ?? config.answerCache?.serviceVersion ?? readServiceVersion() ?? 'unknown'),
    rateLimiter: createRateLimiter(rateLimitOptions),
    now: feedbackNow
  });
  registerHandoffReadRoutes(app, { repository, store: handoffStore, rateLimiter: createRateLimiter(rateLimitOptions), now: options.now, addressDemoOnly: serverDemo, tracer: tracing.tracer });

  // 注册咨询上下文入口：为当前页签发只用于咨询隔离的句柄与浏览器 Cookie。
  registerChatContextRoute(app, {
    store: chatContextStore,
    repository,
    rateLimiter: contextRateLimiter,
    now: options.now
  });

  // 注册领用入口：为浏览器创建或复用演示会话，并绑定一笔练习订单。
  registerDemoSessionRoute(app, {
    repository,
    rateLimiter: sessionRateLimiter,
    now: options.now,
    onSessionChanged: feedbackBindings.browserSessionChanged
  });
  // 注册问答入口：查单、对话换货与政策问答统一由 /api/chat 分发。
  // 预计算索引已显式纳入 ChatRouteDeps，JSON 与 SSE 两个入口共用同一份依赖对象。
  // 仅显式注入的非生产分类器可启用历史回放，正式服务不加载计划校验和多问执行模块。
  const replay = !options.production && options.handoffClassifier && config.chatMode === 'deepseek'
    && options.policyPlanReplay?.enabled ? options.policyPlanReplay : undefined;
  const semanticSafetyEnabled = options.semanticSafetyEnabled === true;
  // 安全 B0 沿用纯意图分类。非生产装配只有显式注入才启用情绪。
  const productionSemanticClassifier = options.production === true && semanticSafetyEnabled;
  const productionEmotionEnabled = productionSemanticClassifier && config.chatMode === 'deepseek'
    && config.emotionAwareEnabled !== false;
  const emotionAwareEnabled = semanticSafetyEnabled &&
    (options.emotionAwareEnabled ?? productionEmotionEnabled);
  // 语义安全版与旧版共用同一脱敏请求体，只切换服务端提示、严格解析与替身包装。
  const resolveHandoffClassifier = ():
    import('./chat/semantic-safety.js').SafetyCapableClassifier | undefined => {
    if (options.handoffClassifier) {
      return options.handoffClassifier;
    }
    if (options.generate) {
      const classify = async (
        input: Parameters<NonNullable<BuildAppOptions['handoffClassifier']>['classify']>[0]
      ) => {
        const question = typeof input === 'string' ? input : input.question;
        const flowState = typeof input === 'string' ? 'none' : input.flowState;
        // 受控替身要接住办理中的步骤补答，同时保留政策插问的既有路径。
        if (flowState !== 'none' && !/期限|条件|政策|规则|怎么|怎么办|吗|呢|？/u.test(question)) {
          return flowState;
        }
        return 'policy';
      };
      return semanticSafetyEnabled
        ? { classify, classifyWithSafety: async (input) => classify(input) }
        : { classify };
    }
    if (config.chatMode === 'deepseek' && config.deepseekApiKey) {
      return createHandoffClassifier({
        apiKey: config.deepseekApiKey,
        fetchImpl: budgetedFetch,
        serviceCircuits,
        // 情绪 A/B 的生产分类使用真机对照的模型。其余客户端保持各自默认值。
        ...(productionSemanticClassifier ? { model: 'deepseek-flash' } : {}),
        ...(semanticSafetyEnabled ? { safetyEnabled: true } : {}),
        ...(emotionAwareEnabled ? { emotionEnabled: true } : {})
      });
    }
    return undefined;
  };
  const chatRouteDeps: import('./chat/route.js').ChatRouteDeps = {
    policy: {
      mode: config.chatMode,
      strategy: config.retrievalStrategy,
      answerChain: config.policyAnswerChain,
      embeddingClient,
      serviceCircuits,
      rerankEnabled: config.rerankEnabled,
      rerankClient,
      rerankCandidatePool,
      contextualQueryGroup: options.contextualQueryGroup,
      directAnswer: config.directAnswer,
      observeRoute: options.observeRoute,
      observePolicyCandidates: options.production ? undefined : options.observePolicyCandidates,
      candidateSelection: options.production ? undefined : options.candidateSelection,
      generate,
      policyVectorIndex,
      vectorStore,
      onlinePolicyVectorRuntime
    },
    policyPreclassificationEnabled: config.policyPreclassificationEnabled,
    answerCache: answerCacheRuntime,
    resolveReplay: replay ? async (...args) => {
      const { resolveReplayIntent } = await import('./policy/replay-intent.js');
      return resolveReplayIntent(replay, ...args);
    } : undefined,
    tracer: tracing.tracer,
    handoffClassifier: resolveHandoffClassifier(),
    semanticSafetyEnabled,
    emotionAwareEnabled,
    productCatalog: options.productCatalog,
    chatContext: chatContextStore,
    feedbackBindings,
    repository,
    handoffStore,
    rateLimiter: chatRateLimiter,
    modelBudget,
    serviceCircuits,
    orderToolClient,
    addressStore,
    returnStore,
    returnSubmissionStore,
    afterSalesSwitch: createAfterSalesSwitch(returnDb, repository, returnStore, options.now ?? Date.now),
    addressDemoOnly: serverDemo,
    now: options.now
  };
  // 两个入口在应用装配处并列注册：普通入口只管 HTTP 状态与 Trace，
  // 流式入口只管响应头、断开信号与阶段帧，业务处理统一走 handle-chat-request。
  registerChatRoute(app, chatRouteDeps);
  registerChatStreamRoute(app, chatRouteDeps);
  // 注册换货入口：提供换货预览与确认，资格和归属由服务端复核。
  registerExchangeRoute(app, {
    repository,
    handoffStore,
    rateLimiter: exchangeRateLimiter,
    tracer: tracing.tracer,
    now: options.now
  });
  registerReturnRoute(app, {
    store: returnSubmissionStore,
    tool: returnToolClient,
    rateLimiter: returnRateLimiter,
    tracer: tracing.tracer,
    now: options.now
  });
  // 注册改地址确认入口：地址摘要绑定访客与会话，写入与幂等同事务完成。
  registerAddressRoute(app, {
    store: addressStore,
    handoffStore,
    rateLimiter: addressRateLimiter,
    findSession: (tokenHash, currentTime) => repository.findSession(tokenHash, currentTime),
    now: options.now
  });
  return app;
}
