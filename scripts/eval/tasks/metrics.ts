export interface Task {
  id: string;
  key: string;
  mode: 'offline' | 'real' | 'controlled';
  round: number;
}

export interface Observation extends Task {
  pass: boolean;
  reason: string;
  turns: number;
  toolCalls: number;
  writes: number;
  expectedWrites: number;
  ms: number;
  calls: number;
  input: number;
  output: number;
  covered: number;
  denied: number;
  wrongOrder?: boolean;
  premature?: boolean;
  cited?: boolean;
  /** 本地阶段追踪（内存导出）与本机耗时；只用于排障，不参与业务判分。 */
  stages?: string[];
  apiMs?: number[];
  requests?: Array<{ kind: string; input?: number; output?: number; status: number }>;
}

/** 每轮先覆盖所有场景，故障只跑一次，防止同一替身被当成独立的模型观测。 */
export function planTasks(suite: ReadonlyArray<{ id: string; controlled: boolean }>, real: boolean): Task[] {
  if (!suite.length || new Set(suite.map((x) => x.id)).size !== suite.length) throw Error('场景为空或重复');
  const providerMode = real ? 'real' : 'offline';
  const tasks: Task[] = [];
  for (let round = 1; round <= (real ? 3 : 1); round++) {
    for (const item of suite) {
      if (item.controlled && round > 1) continue;
      tasks.push({
        id: item.id,
        key: `${item.id}-${round}`,
        round,
        mode: item.controlled ? 'controlled' : providerMode
      });
    }
  }
  return tasks;
}

/** 原生断言和业务观测必须逐项对应，不能靠缩小分母获得完整率。 */
export function reconcile(plan: Task[], rows: Observation[], native: Array<{ key: string; pass: boolean }>) {
  const actual = new Map(rows.map((r) => [r.key, r]));
  const verdict = new Map(native.map((r) => [r.key, r.pass]));
  if ([actual.size, verdict.size, rows.length, native.length].some((n) => n !== plan.length)) throw Error('结果不完整或重复');
  return plan.map((task) => {
    const row = actual.get(task.key);
    if (!row || row.pass !== verdict.get(task.key)) throw Error(`判定不一致 ${task.key}`);
    return row;
  });
}

export function summarize(rows: Observation[]) {
  const attempts = rows.length;
  if (!attempts) throw Error('空组');
  const requests = rows.flatMap((r) => r.requests ?? []);
  const byService = Object.fromEntries(
    [...new Set(requests.map((r) => r.kind))].map((kind) => {
      const items = requests.filter((r) => r.kind === kind);
      const known = items.filter((r) => r.input !== undefined && r.output !== undefined);
      return [
        kind,
        {
          calls: items.length,
          covered: known.length,
          failed: items.filter((r) => r.status < 200 || r.status >= 300).length,
          input: known.reduce((n, r) => n + r.input!, 0),
          output: known.reduce((n, r) => n + r.output!, 0)
        }
      ];
    })
  );
  const policy = rows.filter((r) =>
    ['policy-window', 'policy-shipping', 'mixed-exchange', 'negative-return'].includes(r.id));
  const passed = rows.filter((r) => r.pass).length;
  const groups = new Map<string, Observation[]>();
  for (const row of rows) groups.set(row.id, [...(groups.get(row.id) ?? []), row]);
  const stable = [...groups.values()].filter((g) => g.length > 1);
  const times = rows.map((r) => r.ms).sort((a, b) => a - b);
  const sum = (key: 'calls' | 'input' | 'output' | 'covered' | 'denied' | 'turns' | 'toolCalls') =>
    rows.reduce((n, r) => n + r[key], 0);
  const calls = sum('calls');
    const covered = sum('covered');
    const input = sum('input');
    const output = sum('output');
  return {
    attempts,
    passed,
    successRate: passed / attempts,
    byService,
    citationExpected: policy.length,
    citationHit: policy.filter((r) => r.cited).length,
    wrongOrder: rows.filter((r) => r.wrongOrder).length,
    premature: rows.filter((r) => r.premature).length,
    zeroCallTasks: rows.filter((r) => r.calls === 0).length,
    scenarios: groups.size,
    allPass: stable.filter((g) => g.every((r) => r.pass)).length,
    flaky: stable.filter((g) => g.some((r) => r.pass) && g.some((r) => !r.pass)).length,
    allFail: stable.filter((g) => g.every((r) => !r.pass)).length,
    repeated: stable.length,
    p50Ms: times[Math.ceil(attempts * 0.5) - 1],
    p95Ms: times[Math.ceil(attempts * 0.95) - 1],
    meanTurns: sum('turns') / attempts,
    toolCalls: sum('toolCalls'),
    meanCalls: calls / attempts,
    unexpectedWrites: rows.filter((r) => r.expectedWrites === 0 && r.writes > 0).length,
    multipleWrites: rows.filter((r) => r.writes > 1).length,
    unknownWrites: rows.filter((r) => r.writes < 0).length,
    calls,
    covered,
    denied: sum('denied'),
    input,
    output,
    tokensPerSuccess: calls && passed && calls === covered ? (input + output) / passed : null,
    cost: null
  };
}
