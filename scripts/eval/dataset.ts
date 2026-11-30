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

  // 重复 ID 与「故障期望不得进入 real」的约束已下沉到 schema 的 superRefine，
  // 保证经 --dataset 加载与程序化直传走同一套校验。
  return parsed.data;
}

export function selectSamples(samples: readonly EvalSample[], subset: EvalSubset): EvalSample[] {
  return subset === 'all' ? [...samples] : samples.filter((sample) => sample.subset === subset);
}
