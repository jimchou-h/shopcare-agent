import { readFile } from 'node:fs/promises';
import type { z } from 'zod';
import type { PolicySample } from '../contracts.js';
import { DEFAULT_DATASET_PATH, readEvaluationDataset, selectSamples } from '../dataset.js';
import {
  intentDatasetSchema,
  policyGroupManifestSchema,
  type IntentDataset,
  type PolicyGroup,
  type PolicyGroupManifest
} from './contracts.js';

export const INTENT_DATASET_PATH = new URL('./dataset/intent-dev-v1.json', import.meta.url);
export const POLICY_GROUP_MANIFEST_PATH = new URL('./dataset/policy-groups-v1.json', import.meta.url);

/** 数据文件属于外部输入：解析失败只报字段路径，不回显整份原文。 */
async function readValidated<T>(path: string | URL, schema: z.ZodType<T>): Promise<T> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`评测数据读取失败：${message}`);
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new Error(`评测数据未通过契约校验：${issues}`);
  }
  return parsed.data;
}

export function readIntentDataset(path: string | URL = INTENT_DATASET_PATH): Promise<IntentDataset> {
  return readValidated(path, intentDatasetSchema);
}

export function readPolicyGroupManifest(
  path: string | URL = POLICY_GROUP_MANIFEST_PATH
): Promise<PolicyGroupManifest> {
  return readValidated(path, policyGroupManifestSchema);
}

export interface FrozenPolicySample {
  sampleId: string;
  group: PolicyGroup;
  question: string;
  /** 原标注仅用于断言侧，不进入被测请求。 */
  expectation: PolicySample['expectation'];
}

/**
 * 分组清单必须与既有开发集一一对应。引用测试题、漏题或改组都在执行前失败，
 * 避免结果出来后再调整分母。
 */
export async function readFrozenPolicySamples(
  manifestPath: string | URL = POLICY_GROUP_MANIFEST_PATH
): Promise<FrozenPolicySample[]> {
  const manifest = await readPolicyGroupManifest(manifestPath);
  const dataset = await readEvaluationDataset(DEFAULT_DATASET_PATH);
  const devPolicy = selectSamples(dataset.samples, 'dev').filter(
    (sample): sample is PolicySample => sample.kind === 'policy'
  );
  const byId = new Map(devPolicy.map((sample) => [sample.id, sample]));

  const frozen = manifest.samples.map((entry) => {
    const sample = byId.get(entry.sampleId);
    if (!sample) {
      throw new Error(`政策分组引用非开发题：${entry.sampleId}`);
    }
    return {
      sampleId: sample.id,
      group: entry.group,
      question: sample.question,
      expectation: sample.expectation
    };
  });

  if (frozen.length !== devPolicy.length) {
    throw new Error(
      `政策冻结分组未覆盖全部开发题：源集 ${devPolicy.length} 条，清单 ${frozen.length} 条`
    );
  }
  return frozen;
}
