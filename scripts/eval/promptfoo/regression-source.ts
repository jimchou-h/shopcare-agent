import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { z } from 'zod';
import { parsePolicyRegressionPlan } from './policy-regression-plan.js';

export const group = 'daily-policy-holdout';
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const file = z.object({ path: z.string(), sha256: digest });
const registered = z.object({ version: z.string(), dataset: file, rubric: file, suiteManifest: file });
const registry = z.object({
  schemaVersion: z.literal(1),
  groups: z.array(
    z.object({
      id: z.string(),
      versions: z.array(z.unknown())
    })
  )
});
const count = z.number().int().nonnegative();
const manifest = z.object({
  schemaVersion: z.literal(1),
  datasetVersion: z.string(),
  datasetSha256: digest,
  evaluationSet: z.literal('reviewed_same_question_regression'),
  rubricVersion: z.literal('daily-policy-judge-v002'),
  corpus: z.object({ version: z.string().regex(/^\d{4}-\d{2}-\d{2}\.\d+$/), contentSnapshotSha256: digest }),
  coverage: z.object({
    total: count.positive(),
    reviewedRevised: count,
    unmodified: count,
    policy: count,
    flow: count,
    answerablePolicy: count,
    insufficientEvidence: count,
    groups: z.strictObject({ routine: count, 'near-clause': count, boundary: count, 'no-evidence': count })
  })
});

function check(ok: boolean): asserts ok {
  if (!ok) throw new Error('invalid_registration');
}

function inside(parent: string, child: string) {
  const path = relative(parent, child);
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
}

// 根目录由独立方通过操作系统权限控制。选择器和登记文件不能将读取范围扩到仓库或另一数据源。
export function loadRegression(root: string, version: string) {
  check(isAbsolute(root) && !lstatSync(root).isSymbolicLink());
  const base = realpathSync(root);
  const repo = realpathSync(process.cwd());
  check(!inside(repo, base) && !inside(base, repo));
  function read(path: string, sha?: string) {
    let current = base;
    check(path.endsWith('.json'));
    for (const part of path.split('/')) {
      check(/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(part) && !part.endsWith('.'));
      current = join(current, part);
      check(!lstatSync(current).isSymbolicLink());
    }
    const stat = lstatSync(current);
    check(
      stat.isFile() && stat.nlink === 1 && stat.size <= 16_777_216 && inside(base, realpathSync(current))
    );
    const data = readFileSync(current);
    check(!sha || createHash('sha256').update(data).digest('hex') === sha);
    return data;
  }
  const json = (path: string, sha?: string): unknown =>
    JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(read(path, sha)));
  const grant = z
    .strictObject({
      collection: z.literal('regression'),
      group: z.literal(group),
      version: z.literal(version),
      manifestSha256: digest,
      rubricSha256: digest.optional()
    })
    .parse(json('promptfoo-access.json'));
  const groups = registry.parse(json('registry.json')).groups.filter((item) => item.id === group);
  check(groups.length === 1);
  const entries = groups[0]!.versions.filter(
    (item) => z.object({ version: z.literal(version) }).safeParse(item).success
  );
  check(entries.length === 1);
  const { suiteManifest, dataset, rubric } = registered.parse(entries[0]);
  check(suiteManifest.sha256 === grant.manifestSha256);
  if (grant.rubricSha256) check(grant.rubricSha256 === rubric.sha256);
  if (version === 'daily-policy-holdout-v002') {
    check(
      suiteManifest.sha256 === '0bbc07542f0662df8a98d73c29837b569683a92012bfc94b5036eee57c89d396' &&
        rubric.sha256 === 'c5e7a5d28d39ffb4457b435ea3b79b957a31cf480cd4538e2455902b01ff9dc1'
    );
  } else check(grant.rubricSha256 === rubric.sha256);
  // 冻结旧版带有说明性字段。扩题只接受明确支持的字段，避免无意丢弃新的时钟或会话前提。
  const schema =
    version === 'daily-policy-holdout-v002'
      ? manifest
      : manifest
          .extend({
            corpus: manifest.shape.corpus.strict(),
            coverage: manifest.shape.coverage.strict()
          })
          .strict();
  const meta = schema.parse(json(suiteManifest.path, suiteManifest.sha256));
  check(meta.datasetVersion === version && meta.datasetSha256 === dataset.sha256);
  z.object({ schemaVersion: z.literal(1), version: z.literal(meta.rubricVersion) }).parse(
    json(rubric.path, rubric.sha256)
  );
  const c = meta.coverage;
  check(c.total === c.policy + c.flow && c.policy === c.answerablePolicy + c.insufficientEvidence);
  const parsed = parsePolicyRegressionPlan(read(dataset.path, dataset.sha256), {
    version,
    sourceSha256: dataset.sha256,
    rubricVersion: meta.rubricVersion,
    coverage: {
      total: c.total,
      groups: c.groups,
      revisions: { revised: c.reviewedRevised, unchanged: c.unmodified },
      outcomes: {
        answered: c.answerablePolicy,
        insufficient_evidence: c.insufficientEvidence,
        address_without_session: c.flow
      }
    }
  });
  if (!parsed.success) return parsed;
  return {
    ...parsed,
    provenance: {
      dataset: dataset.sha256,
      rubric: rubric.sha256,
      manifest: suiteManifest.sha256,
      historicalCorpus: meta.corpus.contentSnapshotSha256
    }
  };
}
