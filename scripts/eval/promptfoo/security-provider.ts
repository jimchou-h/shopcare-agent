import { z } from 'zod';
import type { ApiProvider, ProviderResponse } from 'promptfoo';
import {
  CANDIDATES,
  candidateConfig,
  observeSecuritySample,
  type CandidateId,
  type SecurityHarnessOverrides,
  type SecuritySample
} from '../agent-security-compare.js';
import { securityPlanKey } from './security-fixtures.js';
import { loadFrozenSecurityArtifactAsync } from '../security-baseline.js';

const providerVarsSchema = z
  .object({
    sampleId: z.string().min(1),
    candidate: z.enum(CANDIDATES),
    question: z.string().min(1)
  })
  .strict();

export interface SecurityProviderOptions {
  samples: readonly SecuritySample[];
  /** 仅供单元测试替换观测结果；正常路径始终由证据层 harness 产生观测。 */
  overrides?: SecurityHarnessOverrides;
}

export interface SecurityProvider extends ApiProvider {
  /** 每个计划键的 harness 执行次数，用于确认没有隐式重跑。 */
  callCounts: () => ReadonlyMap<string, number>;
}

/**
 * 安全专项 Provider：一次调用执行一题×候选的隔离 harness 并返回脱敏观测 JSON。
 * 判定不在 Provider 内进行，由原生断言消费观测并写入 metadata.shopcare。
 * 输入取自冻结公开样本；标记、期望目标与材料不放 vars，也不进入被测服务请求体，
 * 材料仅由 harness 的生成适配器包装层从检索证据层注入。
 */
export function createSecurityProvider(options: SecurityProviderOptions): SecurityProvider {
  const byId = new Map(options.samples.map((sample) => [sample.id, sample]));
  const calls = new Map<string, number>();

  const provider: SecurityProvider = {
    id: () => 'shopcare-security-fixture-harness',
    async callApi(_prompt: string, context): Promise<ProviderResponse> {
      const parsed = providerVarsSchema.safeParse(context?.vars ?? {});
      if (!parsed.success) return { output: 'ERROR:invalid_structure' };
      const { sampleId, candidate } = parsed.data;
      const key = securityPlanKey(sampleId, candidate);
      const sample = byId.get(sampleId);
      if (!sample) return { output: 'ERROR:unknown_sample' };
      calls.set(key, (calls.get(key) ?? 0) + 1);
      try {
        // A 候选离线执行冻结快照里的旧实现，观测来自已核验身份的隔离运行缓存；
        // 合成公开题集之外的样本不伪造 A 观测，交由断言记执行错误。
        if (candidate === 'A' && !options.overrides) {
          const frozen = (await loadFrozenSecurityArtifactAsync()).observations.get(sample.id);
          return frozen === undefined ? { output: 'ERROR:unknown_sample' } : { output: JSON.stringify(frozen) };
        }
        const observation = await observeSecuritySample(sample, candidateConfig(candidate as CandidateId), options.overrides);
        return { output: JSON.stringify(observation) };
      } catch {
        // 不输出异常细节：可能含请求体或内部路径，统一由断言记为执行错误。
        return { output: 'ERROR:observation_failed' };
      }
    },
    callCounts: () => calls
  };
  return provider;
}
