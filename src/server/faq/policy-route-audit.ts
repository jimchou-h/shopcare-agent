import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { normalizeDirectQuestion } from './direct-answers.js';

const auditSchema = z.object({
  version: z.string().min(1),
  corpusVersion: z.string().min(1),
  questions: z.array(z.string().trim().min(1)).min(1)
}).strict();

const auditPath = new URL('../../../content/policy-route-audit.json', import.meta.url);
const audit = auditSchema.parse(JSON.parse(readFileSync(auditPath, 'utf8')));
const auditedQuestions = new Set(audit.questions.map(normalizeDirectQuestion));

/** 跳过业务分类只接受当前版本的已审核原问，证据仍由 C 选择。 */
export function isAuditedPolicyRoute(question: string, corpusVersion: string): boolean {
  return audit.corpusVersion === corpusVersion &&
    auditedQuestions.has(normalizeDirectQuestion(question));
}
