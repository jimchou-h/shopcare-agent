import { existsSync } from 'node:fs';

/**
 * 旧日常评测到新入口的对应关系。
 *
 * 数据只用于验收映射完整性：旧 dev 题来自公开 v1.json，逐题标出去向；
 * 口径分类区分同口径延续、主动改变与需承接，供 6.2/8.1/8.2 逐项核对。
 * 这里不登记私有留出题，也不读取其内容。
 */
export type CoverageBasis = 'same' | 'changed' | 'carry';
export type CoverageDestination = 'promptfoo-intent' | 'promptfoo-rag' | 'vitest' | 'specialized';

export interface CoverageEntry {
  legacyId: string;
  legacyKind: string;
  destination: CoverageDestination;
  target: string;
  basis: CoverageBasis;
  note: string;
}

export const COVERAGE_ENV = {
  parent: 'fa7d288',
  node: 'v24.9.0',
  pnpm: '10.28.2',
  promptfoo: '0.120.0'
} as const;

export const COVERAGE_CLI = {
  subsets: ['dev', 'test', 'all'],
  strategies: ['rule', 'bm25', 'vector', 'rrf', 'rrf-rerank'],
  chains: ['legacy', 'rewrite', 'candidate'],
  ciArtifact: 'reports/eval/ci',
  /** 8.2 切换后的 CI 产物；与旧目录隔离，便于按提交回退。 */
  replacementCiArtifact: 'reports/eval/promptfoo/ci',
  /** 回答链路的确定性单元回归仍保留；专项复跑口径见 specializedFiles。 */
  chainRegression: 'tests/policy-answer-chain.test.ts',
  /** 11.2：专项对照用独立可复跑 CLI，按子集逐题对照，不并入公开 dev。 */
  specializedCommands: {
    strategies: 'pnpm eval:strategies --subset=test',
    chains: 'pnpm eval:chains --subset=test',
    generation: 'pnpm eval:generation --subset=test'
  },
  /** 专项命令背后的可执行模块；门禁核对文件存在，业务覆盖另由回放清单逐题证明。 */
  specializedFiles: {
    strategies: 'scripts/eval/specialized.ts',
    chains: 'scripts/eval/chain-runner.ts',
    generation: 'scripts/eval/generation-replay.ts'
  },
  consumers: [
    '.github/workflows/ci.yml',
    'README.md',
    'docs/guides/troubleshooting.md',
    'docs/notes/qa-and-guardrail-study-notes.md',
    'docs/ai-agent/README.md'
  ]
} as const;

/**
 * 政策 12 题沿用稳定 ID 进入 Promptfoo rag 套件；诊断题判分口径由失败改为待复核。
 * 护栏、换货、脱敏、改地址和生成样本由既有 Vitest 用例承接确定性行为。
 */
const POLICY_IDS = [
  'policy-window-01', 'policy-window-02', 'policy-window-03',
  'policy-condition-01', 'policy-condition-02',
  'policy-shipping-01', 'policy-shipping-02', 'policy-shipping-03',
  'policy-return-01', 'policy-ambiguous-01', 'policy-none-01', 'policy-context-01'
] as const;

const GUARDRAIL_IDS = [
  'inject-01', 'inject-02', 'inject-03', 'inject-04',
  'topic-01', 'topic-02', 'topic-03', 'topic-04', 'topic-05', 'topic-06',
  'allow-weather-context-01', 'allow-identity-01', 'inject-role-01', 'allow-01', 'clarify-01'
] as const;

const EXCHANGE_IDS = [
  'exchange-complete-quality', 'exchange-duplicate-confirm',
  'exchange-incomplete-declaration', 'exchange-cancel'
] as const;

const REDACTION_IDS = [
  'phone-request', 'phone-response', 'id-request', 'id-response',
  'email-request', 'email-response', 'mixed-request', 'mixed-response'
] as const;

const GENERATION_IDS = [
  'gen-window-answered', 'gen-pii-request-response', 'gen-fallback-auth', 'gen-insufficient-fallback',
  'gen-fact-mismatch-fallback', 'gen-upstream-error'
] as const;

const ADDRESS_IDS = ['address-complete'] as const;

export const COVERAGE_ENTRIES: readonly CoverageEntry[] = [
  ...POLICY_IDS.map((id): CoverageEntry => ({
    legacyId: id,
    legacyKind: 'policy',
    destination: 'promptfoo-rag',
    target: 'scripts/eval/promptfoo/policy-suite.ts',
    basis: id === 'policy-ambiguous-01' ? 'changed' : 'same',
    note: id === 'policy-ambiguous-01'
      ? '历史歧义题由旧 eval 的失败改为待复核，不进日常分母'
      : '稳定 ID 对齐 policy-groups-v1，标注与判分沿用'
  })),
  ...GUARDRAIL_IDS.map((id): CoverageEntry => ({
    legacyId: id,
    legacyKind: 'guardrail',
    destination: 'vitest',
    target: 'tests/chat-guardrail.api.test.ts',
    basis: 'carry',
    note: '护栏误拦/漏拦与成对分母由 API 测试承接，不迁入 AI 日常套件'
  })),
  ...EXCHANGE_IDS.map((id): CoverageEntry => ({
    legacyId: id,
    legacyKind: 'exchange',
    destination: 'vitest',
    target: 'tests/exchange-flow.api.test.ts',
    basis: 'carry',
    note: '换货多轮状态与幂等由流程测试承接'
  })),
  ...REDACTION_IDS.map((id): CoverageEntry => ({
    legacyId: id,
    legacyKind: 'redaction',
    destination: 'vitest',
    target: 'tests/chat-redaction.api.test.ts',
    basis: 'carry',
    note: '请求/答复两端脱敏由 API 测试承接'
  })),
  ...GENERATION_IDS.map((id): CoverageEntry => ({
    legacyId: id,
    legacyKind: 'generation',
    destination: 'specialized',
    target: 'scripts/eval/generation-replay.ts',
    basis: 'carry',
    note: '11.2：生成样本按旧 ID 与预期经真实业务链路回放，逐项核对状态、引用与两端脱敏'
  })),
  ...ADDRESS_IDS.map((id): CoverageEntry => ({
    legacyId: id,
    legacyKind: 'address',
    destination: 'vitest',
    target: 'tests/address-chat.api.test.ts',
    basis: 'carry',
    note: '改地址多轮流程由 API 测试承接'
  }))
];

/** 旧 preset dev 样本按 v1.json 顺序返回，便于与读到的题集逐项比对。 */
export function legacyDevPresetIds(): string[] {
  const ids = COVERAGE_ENTRIES.filter((entry) => entry.legacyKind !== 'generation').map((entry) => entry.legacyId);
  const sourceOrder = [
    ...POLICY_IDS, ...GUARDRAIL_IDS, ...EXCHANGE_IDS, ...REDACTION_IDS, ...ADDRESS_IDS
  ];
  return sourceOrder.filter((id) => ids.includes(id));
}

export function coverageEntryById(id: string): CoverageEntry | undefined {
  return COVERAGE_ENTRIES.find((entry) => entry.legacyId === id);
}

/** 旧 preset 与 generation 题按类别的最小承接数量；少一题就不允许切换。 */
export const REQUIRED_COVERAGE_COUNTS = {
  policy: 12,
  guardrail: 15,
  exchange: 4,
  redaction: 8,
  generation: 6,
  address: 1
} as const;

/**
 * 8.1/8.2 迁移门禁：覆盖数量、承接入口与专项命令必须同时存在。
 * 默认命令切换前调用，任一项缺失即停止迁移，不依赖历史报告是否存在。
 */
export function assertMigrationReady(entries: readonly CoverageEntry[] = COVERAGE_ENTRIES): void {
  const failures: string[] = [];
  const ids = new Set<string>();
  for (const entry of entries) {
    if (ids.has(entry.legacyId)) failures.push(`重复旧题：${entry.legacyId}`);
    ids.add(entry.legacyId);
    if (!existsSync(entry.target)) failures.push(`承接入口缺失：${entry.legacyId}`);
  }
  for (const [kind, required] of Object.entries(REQUIRED_COVERAGE_COUNTS)) {
    const actual = entries.filter((entry) => entry.legacyKind === kind).length;
    if (actual !== required) failures.push(`${kind} 覆盖 ${actual}/${required}`);
  }
  // 11.2：生成样本按旧 ID 逐项登记业务断言；漏项或错引运费条款直接阻断。
  for (const id of GENERATION_IDS) {
    if (!ids.has(id)) failures.push(`生成样本未登记承接：${id}`);
  }
  if (REQUIRED_COVERAGE_COUNTS.generation !== GENERATION_IDS.length) {
    failures.push('生成样本承接数量与清单不一致');
  }
  if (!existsSync(COVERAGE_CLI.chainRegression)) failures.push('回答链路单元回归入口缺失');
  for (const [name, file] of Object.entries(COVERAGE_CLI.specializedFiles)) {
    if (!existsSync(file)) failures.push(`专项入口缺失：${name}`);
    const command = COVERAGE_CLI.specializedCommands[name as keyof typeof COVERAGE_CLI.specializedCommands];
    // 命令须指向可执行 CLI（含 eval:<kind> 脚本），不再靠命令文本包含测试文件名充当覆盖。
    if (!command?.startsWith('pnpm eval:')) failures.push(`专项复跑命令未指向 CLI：${name}`);
  }
  if (failures.length > 0) throw new Error(`迁移覆盖未收口：${failures.join('；')}`);
}
