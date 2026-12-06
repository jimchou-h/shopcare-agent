import type { ServerConfig } from '../../src/server/config.js';
import { DEFAULT_MODEL } from '../../src/server/deepseek/client.js';
import { SHADOW_EVAL_CONFIG } from './shadow.js';
import type { ThreeWayRunConfig } from './three-way-contracts.js';

/**
 * 三路评测运行时配置。
 *
 * real 模式只校验本地凭证是否存在并交给服务端客户端构造请求；这里不联网验证，
 * 也不把任何 Key 写进报告配置。报告只保留模型名、检索模型名和生成模式。
 */

export interface ThreeWayRuntimeOptions {
  generationMode: 'stub' | 'real';
}

export type ThreeWayReportRuntimeConfig = Omit<
  ThreeWayRunConfig,
  'datasetVersion' | 'corpusVersion' | 'codeVersion' | 'evaluationSet' | 'evaluator'
>;

export interface ThreeWayRuntime {
  /** 只传给 buildApp 的内部配置，可能含密钥；绝不进入报告。 */
  config: ServerConfig;
  /** 报告里的生成模型名或替身标识。 */
  model: string;
  reportConfig: ThreeWayReportRuntimeConfig;
}

const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/;

function requireEnv(name: 'DEEPSEEK_API_KEY' | 'SILICONFLOW_API_KEY', env: NodeJS.ProcessEnv): string {
  const value = env[name]?.trim();
  if (!value) {
    throw new Error(`真实模式缺少必填环境变量 ${name}。`);
  }
  return value;
}

function optionalModel(name: string, env: NodeJS.ProcessEnv, fallback: string): string {
  const value = env[name]?.trim() || fallback;
  if (!MODEL_NAME.test(value)) {
    throw new Error(`${name} 只支持模型标识。`);
  }
  return value;
}

export function resolveThreeWayRuntime(
  options: ThreeWayRuntimeOptions,
  env: NodeJS.ProcessEnv = process.env
): ThreeWayRuntime {
  if (options.generationMode === 'stub') {
    return {
      config: { ...SHADOW_EVAL_CONFIG, rerankEnabled: false },
      model: 'evaluation-stub',
      reportConfig: {
        retrievalStrategy: SHADOW_EVAL_CONFIG.retrievalStrategy,
        answerChain: SHADOW_EVAL_CONFIG.policyAnswerChain,
        candidateBudget: 5,
        model: 'evaluation-stub',
        generationMode: 'stub'
      }
    };
  }

  const deepseekApiKey = requireEnv('DEEPSEEK_API_KEY', env);
  const siliconFlowApiKey = requireEnv('SILICONFLOW_API_KEY', env);
  const model = optionalModel('DEEPSEEK_MODEL', env, DEFAULT_MODEL);
  const embeddingModel = optionalModel(
    'EMBEDDING_MODEL',
    env,
    'BAAI/bge-large-zh-v1.5'
  );
  const rerankModel = optionalModel(
    'RERANK_MODEL',
    env,
    'BAAI/bge-reranker-v2-m3'
  );
  return {
    config: {
      ...SHADOW_EVAL_CONFIG,
      deepseekApiKey,
      siliconFlowApiKey,
      rerankEnabled: true,
      embeddingModel,
      rerankModel
    },
    model,
    reportConfig: {
      retrievalStrategy: SHADOW_EVAL_CONFIG.retrievalStrategy,
      answerChain: SHADOW_EVAL_CONFIG.policyAnswerChain,
      candidateBudget: 5,
      model,
      generationMode: 'real',
      embeddingModel,
      rerankModel
    }
  };
}
