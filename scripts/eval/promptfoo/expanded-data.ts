import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { FAQ_CORPUS } from '../../../src/server/faq/corpus.js';
import { evaluationDatasetSchema, policySampleSchema, type PolicySample } from '../contracts.js';
import { DEFAULT_DATASET_PATH } from '../dataset.js';
import {
  FLOW_STATES,
  INTENT_LABELS,
  intentDatasetSchema,
  intentSampleSchema,
  policyGroupManifestSchema,
  toIntentModelInput,
  type IntentSample
} from './contracts.js';
import { INTENT_DATASET_PATH, POLICY_GROUP_MANIFEST_PATH, type FrozenPolicySample } from './dataset.js';
import { INTENT_FIXTURES_PATH, intentFixturesSchema, type IntentFixtureSet } from './intent-fixtures.js';
import {
  POLICY_FIXTURES_PATH,
  policyFixturesSchema,
  questionDigest,
  type PolicyFixtureSet
} from './policy-fixtures.js';
import { EXPANDED_PROFILE, type PromptfooSuite } from './manifest.js';

export const expandedCounts = {
  intent: { core: 50, near_neighbor: 50, total: 100 },
  policy: { answered: 75, no_evidence: 24, diagnosis: 1, total: 100 }
} as const;
const root = new URL('./dataset/expanded-v1/', import.meta.url);
const pair = z.object({ left: z.string(), right: z.string(), reason: z.string().trim().min(1) }).strict();
const rows = z.object({ samples: z.array(z.unknown()), pairs: z.array(pair) }).strict();
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const frozen = z.object({ profile: z.literal(EXPANDED_PROFILE), intent: digest, policy: digest }).strict();
const response = z
  .object({ sampleId: z.string(), completion: z.object({ intent: z.enum(INTENT_LABELS) }).strict() })
  .strict();
const policyResponse = z.object({ sampleId: z.string(), records: z.array(z.unknown()) }).strict();

function read(file: URL): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error('公开数据无法读取或 JSON 无效：' + file.pathname.split('/').at(-1));
  }
}

function parse<T>(schema: z.ZodType<T>, raw: unknown, name: string): T {
  const value = schema.safeParse(raw);
  if (!value.success)
    throw new Error(
      name +
        ' ' +
        value.error.issues
          .map(
            (i) =>
              i.path.map((p) => (typeof p === 'number' ? '第' + (p + 1) + '行' : p)).join('.') || '结构错误'
          )
          .join('、')
    );
  return value.data;
}

const evidence = new Set(FAQ_CORPUS.map((item) => item.id));
type PublicRow = {
  id: string;
  subset: string;
  question: string;
  flowState?: string;
  hasSession?: boolean;
  contextHint?: unknown;
  expectation?: { evidenceIds?: string[]; response?: string; keyFacts?: string[] } | { label: string };
};

function inputKey(s: PublicRow) {
  const text = s.question.normalize('NFKC').replace(/[\p{P}\s]/gu, '');
  return text ? JSON.stringify([text, s.flowState, s.hasSession, s.contextHint]) : '';
}

/** 错误按文件内记录序号报告，避免打印题干。标点规范化只用于发现重复题。 */
export function validatePublicRows(samples: PublicRow[]): string[] {
  const errors: string[] = [];
  const ids = new Map<string, number>();
  const texts = new Map<string, number>();
  samples.forEach((s, index) => {
    const row = '第' + (index + 1) + '行 ';
    if (s.subset !== 'dev') errors.push(row + 'subset');
    if (ids.has(s.id)) errors.push(row + 'id 重复于第' + ids.get(s.id) + '行');
    else ids.set(s.id, index + 1);
    const key = inputKey(s);
    if (!key || texts.has(key)) errors.push(row + 'question 为空或重复于第' + texts.get(key) + '行');
    else texts.set(key, index + 1);
    if (s.expectation && 'response' in s.expectation) {
      const refs = s.expectation.evidenceIds ?? [];
      const answered = s.expectation.response === 'answered';
      if (
        refs.some((id) => !evidence.has(id)) ||
        new Set(refs).size !== refs.length ||
        answered !== refs.length > 0
      )
        errors.push(row + 'expectation.evidenceIds');
      if (
        answered !== Boolean(s.expectation.keyFacts?.length) ||
        s.expectation.keyFacts?.some((f) => !f.trim())
      )
        errors.push(row + 'expectation.keyFacts');
    }
  });
  return errors;
}

function readAdded<T extends PublicRow>(
  dir: URL,
  suite: PromptfooSuite,
  schema: z.ZodType<T>,
  base: PublicRow[],
  count: number,
  compatible: (left: T, right: T) => boolean
) {
  const file = suite + '.json';
  const source = parse(rows, read(new URL(file, dir)), file);
  const samples = parse(z.array(schema), source.samples, file);
  const errors = validatePublicRows(samples);
  const byId = new Map(samples.map((s) => [s.id, s]));
  const oldKeys = new Set(base.map(inputKey));
  const taken = new Set<string>();
  samples.forEach((s, i) => {
    if (!s.id.startsWith(suite + '-') || base.some((b) => b.id === s.id))
      errors.push('第' + (i + 1) + '行 id');
    if (oldKeys.has(inputKey(s))) errors.push('第' + (i + 1) + '行 question 与原集重复');
  });
  if (source.pairs.length !== count) errors.push('pairs 数量');
  source.pairs.forEach(({ left, right }, i) => {
    const a = byId.get(left),
      b = byId.get(right);
    if (!a || !b || left === right || taken.has(left) || taken.has(right) || !compatible(a, b))
      errors.push('pairs 第' + (i + 1) + '行 配对无效');
    taken.add(left);
    taken.add(right);
  });
  if (errors.length) throw new Error(file + ' ' + errors.join('、'));
  return { samples, pairs: source.pairs };
}

/** 通过 ID 连接独立编写的响应。传给现有 transport 的 match 只由请求输入组成。 */
function link<T extends { sampleId: string }>(
  dir: URL,
  suite: PromptfooSuite,
  samples: PublicRow[],
  schema: z.ZodType<T>
) {
  const file = suite + '-responses.json';
  const { responses } = parse(
    z.object({ responses: z.array(schema) }).strict(),
    read(new URL(file, dir)),
    file
  );
  const map = new Map<string, T>();
  for (const [index, r] of responses.entries()) {
    if (map.has(r.sampleId) || !samples.some((s) => s.id === r.sampleId))
      throw new Error(file + ' 第' + (index + 1) + '行 sampleId 重复或未知');
    map.set(r.sampleId, r);
  }
  return samples.map((s, index) => {
    const result = map.get(s.id);
    if (!result) throw new Error(file + ' 缺少第' + (index + 1) + '行 sampleId 对应的固定响应');
    return result;
  });
}

function fingerprint(data: unknown) {
  return createHash('sha256').update(JSON.stringify(data)).digest('hex');
}

function intentData(dir: URL) {
  const old = parse(intentDatasetSchema, read(INTENT_DATASET_PATH), 'intent-dev-v1');
  const added = readAdded<IntentSample>(
    dir,
    'intent',
    intentSampleSchema,
    old.samples,
    22,
    (a, b) =>
      a.group === 'near_neighbor' &&
      b.group === 'near_neighbor' &&
      a.expectation.label !== b.expectation.label
  );
  const samples = [...old.samples, ...added.samples];
  const q = expandedCounts.intent;
  if (
    samples.length !== q.total ||
    samples.filter((s) => s.group === 'core').length !== q.core ||
    INTENT_LABELS.some((label) => samples.filter((s) => s.expectation.label === label).length < 10) ||
    FLOW_STATES.some(
      (state) => state !== 'none' && samples.filter((s) => s.flowState === state).length < 2
    ) ||
    new Set(samples.map((s) => s.hasSession)).size !== 2
  )
    throw new Error('intent.json 分组、标签或上下文配额不符');
  const fixed = parse(intentFixturesSchema, read(INTENT_FIXTURES_PATH), 'intent-fixtures-v1');
  const appended = link(dir, 'intent', added.samples, response).map((r, i) => ({
    match: toIntentModelInput(added.samples[i]!),
    completion: r.completion
  }));
  const parsed = parse(
    intentFixturesSchema,
    { ...fixed, responses: [...fixed.responses, ...appended] },
    'intent-responses.json'
  );
  if (
    parsed.responses.length !== q.total ||
    samples.some(
      (s) => !parsed.responses.some((r) => JSON.stringify(r.match) === JSON.stringify(toIntentModelInput(s)))
    )
  )
    throw new Error('intent-responses.json match 不完整');
  const fixtures: IntentFixtureSet = { ...parsed, version: 'intent-fixtures-expanded-v1' };
  return { samples, fixtures, pairs: added.pairs };
}

function policyData(dir: URL) {
  const dataset = parse(evaluationDatasetSchema, read(DEFAULT_DATASET_PATH), 'v1');
  const groups = parse(policyGroupManifestSchema, read(POLICY_GROUP_MANIFEST_PATH), 'policy-groups-v1');
  const base = dataset.samples.filter((s): s is PolicySample => s.kind === 'policy' && s.subset === 'dev');
  if (groups.samples.length !== base.length) throw new Error('policy-groups-v1 覆盖不完整');
  const samples: FrozenPolicySample[] = groups.samples.map(({ sampleId, group }) => {
    const row = base.find((s) => s.id === sampleId);
    if (!row) throw new Error('policy-groups-v1 引用无效');
    return { sampleId, group, question: row.question, expectation: row.expectation };
  });
  const added = readAdded<PolicySample>(
    dir,
    'policy',
    policySampleSchema,
    base,
    23,
    (a, b) => a.expectation.response === 'answered' && b.expectation.response === 'insufficient_evidence'
  );
  for (const row of added.samples)
    samples.push({
      sampleId: row.id,
      group: row.expectation.response === 'answered' ? 'answered' : 'no_evidence',
      question: row.question,
      expectation: row.expectation
    });
  const q = expandedCounts.policy;
  if (
    samples.length !== q.total ||
    samples.filter((s) => s.group === 'answered').length !== q.answered ||
    samples.filter((s) => s.group === 'no_evidence').length !== q.no_evidence ||
    samples.find((s) => s.group === 'diagnosis')?.sampleId !== 'policy-ambiguous-01'
  )
    throw new Error('policy.json 分组配额不符');
  const fixed = parse(policyFixturesSchema, read(POLICY_FIXTURES_PATH), 'policy-fixtures-v1');
  const appended = link(dir, 'policy', added.samples, policyResponse).map((r, i) => ({
    match: { questionDigest: questionDigest(added.samples[i]!.question), wholeQuestion: true, itemId: 'q1' },
    records: r.records
  }));
  const parsed = parse(
    policyFixturesSchema,
    { ...fixed, responses: [...fixed.responses, ...appended] },
    'policy-responses.json'
  );
  if (
    parsed.responses.length !== q.total ||
    samples.some((s) => !parsed.responses.some((r) => r.match.questionDigest === questionDigest(s.question)))
  )
    throw new Error('policy-responses.json match 不完整');
  const fixtures: PolicyFixtureSet = { ...parsed, version: 'policy-fixtures-expanded-v1' };
  return { samples, fixtures, pairs: added.pairs };
}

/** 供复核后生成冻结清单。只返摘要，不提供绕过运行前校验的样本入口。 */
export function expandedFingerprint(suite: PromptfooSuite, dir = root) {
  return fingerprint(suite === 'intent' ? intentData(dir) : policyData(dir));
}

function verify<T>(suite: PromptfooSuite, dir: URL, data: T): T {
  const manifest = parse(frozen, read(new URL('manifest.json', dir)), 'manifest.json');
  if (manifest[suite] !== fingerprint(data)) throw new Error('manifest.json ' + suite + ' 冻结摘要不符');
  return data;
}

export function loadExpandedIntent(dir = root) {
  return verify('intent', dir, intentData(dir));
}

export function loadExpandedPolicy(dir = root) {
  return verify('policy', dir, policyData(dir));
}
