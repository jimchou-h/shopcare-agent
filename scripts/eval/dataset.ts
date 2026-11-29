import { readFile } from 'node:fs/promises';
import { evaluationDatasetSchema, type EvaluationDataset, type EvalSample, type EvalSubset } from './contracts.js';

/** 默认标注集随脚本一起版本化；复跑时可用 datasetPath 显式指定别的版本。 */
export const DEFAULT_DATASET_PATH = new URL('./dataset/v1.json', import.meta.url);

/** 数据集是外部输入：解析失败只报告字段路径，不回显整份原文。 */
export async function readEvaluationDataset(path: string | URL = DEFAULT_DATASET_PATH): Promise<EvaluationDataset> {
  const raw: unknown = JSON.parse(await readFile(path, 'utf8'));
  const parsed = evaluationDatasetSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new Error(`评测标注集未通过契约校验：${issues}`);
  }

  const seen = new Set<string>();
  for (const sample of parsed.data.samples) {
    if (seen.has(sample.id)) {
      throw new Error(`评测标注集存在重复样本 ID：${sample.id}`);
    }
    seen.add(sample.id);
  }

  return parsed.data;
}

export function selectSamples(samples: readonly EvalSample[], subset: EvalSubset): EvalSample[] {
  return subset === 'all' ? [...samples] : samples.filter((sample) => sample.subset === subset);
}
