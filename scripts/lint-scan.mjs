import { globSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { z } from 'zod';

const count = z.number().int().nonnegative();
const styleFile = (file) => file.endsWith('.css');
const codeFile = (file) => !styleFile(file);
const position = { line: count.optional(), column: count.optional() };
const text = z.string();
const engineName = z.enum(['eslint', 'stylelint', 'markdownlint']);
const states = z.enum(['completed', 'empty', 'error', 'skipped']);
const totals = { errorCount: count, warningCount: count };
const fixes = { fixableErrorCount: count, fixableWarningCount: count };
const message = z.object({
  line: count, column: count, rule: text.nullable(), url: text, message: text, errored: z.boolean()
});
const engineSchema = z.object({ state: states, checkedFiles: count, files: z.array(text) });
const reportSchema = z.object({
  schemaVersion: z.literal(1),
  status: z.enum(['passed', 'failed', 'error']),
  exitCode: z.union([z.literal(0), z.literal(1), z.literal(2)]),
  ...totals,
  engines: z.object({ eslint: engineSchema, stylelint: engineSchema, markdownlint: engineSchema }),
  results: z.array(z.object({ filePath: text, messages: z.array(message), ...totals, ...fixes })),
  runErrors: z.array(z.object({
    stage: text, code: text, engine: engineName.optional(), message: text
  }))
});

export function lintFiles(scope) {
  return globSync(`${scope}/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts,css}`, {
    exclude: ['**/node_modules/**', '**/dist/**', '**/coverage/**', '**/build/**']
  }).map((file) => file.split(sep).join('/')).sort();
}

function projectPath(cwd, file) {
  const path = relative(cwd, resolve(cwd, file)).split(sep).join('/');
  if (!path || isAbsolute(path) || path.startsWith('../') || path === '..') {
    throw new Error(`报告路径超出项目范围 ${file}`);
  }
  return path;
}

function checkCoverage(expected, actual) {
  const pending = new Set(expected);
  const extra = actual.filter((file) => !pending.delete(file));
  if (pending.size || extra.length) {
    throw new Error(`缺少 [${[...pending].join(', ')}]，额外或重复 [${extra.join(', ')}]`);
  }
}

const diagnostics = z.object({
  ...position,
  ruleId: text.nullable(),
  message: text,
  fatal: z.boolean().optional(),
  severity: z.union([z.literal(1), z.literal(2)])
});

async function scanCode(cwd, files) {
  const { ESLint } = await import('eslint');
  const eslint = new ESLint({ cwd, globInputPaths: false, warnIgnored: false });
  const raw = await eslint.lintFiles(files);
  const results = z.array(z.object({
    filePath: text, messages: z.array(diagnostics), ...totals, ...fixes, fatalErrorCount: count
  })).parse(raw);
  const rules = eslint.getRulesMetaForResults(raw);
  const configs = await Promise.all(
    results.map(({ filePath }) => eslint.calculateConfigForFile(filePath))
  );
  return results.map(({ fatalErrorCount, ...file }, index) => ({
    ...file,
    filePath: projectPath(cwd, file.filePath),
    parseFailed: fatalErrorCount > 0,
    configured: Object.values(configs[index]?.rules ?? {}).some(([severity]) => severity > 0),
    messages: file.messages.map(({ line = 0, column = 0, ruleId, message: detail, severity }) => ({
      line,
      column,
      rule: ruleId,
      url: rules[ruleId]?.docs?.url ?? '',
      message: detail,
      errored: severity === 2
    }))
  }));
}

const cssWarning = z.object({
  ...position, rule: text, text, severity: z.enum(['warning', 'error'])
});
const cssOutput = z.object({
  results: z.array(z.object({
    source: text,
    ignored: z.boolean().optional(),
    warnings: z.array(cssWarning),
    parseErrors: z.array(z.object(position)),
    invalidOptionWarnings: z.array(z.object({ text }))
  }))
});

function cssMessage({ line = 0, column = 0, rule, text: detail, severity }) {
  const syntaxError = rule === 'CssSyntaxError';
  return {
    line,
    column,
    rule,
    url: syntaxError ? '' : `https://stylelint.io/user-guide/rules/list/${rule}`,
    message: detail.replace(` (${rule})`, ''),
    errored: severity === 'error'
  };
}

async function scanCss(cwd, files) {
  const { default: stylelint } = await import('stylelint');
  const raw = await stylelint.lint({
    cwd,
    files,
    globbyOptions: { cwd, expandDirectories: false },
    allowEmptyInput: true,
    quietDeprecationWarnings: true
  });
  const checked = cssOutput.parse(raw).results.filter((file) => !file.ignored);
  const configs = await Promise.all(
    checked.map(({ source }) => stylelint.resolveConfig(source, { cwd }))
  );
  return checked.map((file, index) => {
    if (file.invalidOptionWarnings.length) throw new Error(file.invalidOptionWarnings[0].text);
    const messages = file.warnings.map(cssMessage);
    for (const point of file.parseErrors) {
      messages.push(cssMessage({
        ...point, rule: 'CssSyntaxError', text: 'Cannot parse CSS selector', severity: 'error'
      }));
    }
    const errorCount = messages.filter(({ errored }) => errored).length;
    return {
      filePath: projectPath(cwd, file.source),
      parseFailed: messages.some(({ rule }) => rule === 'CssSyntaxError'),
      configured: Object.values(configs[index]?.rules ?? {}).some((value) => value !== null),
      messages,
      errorCount,
      warningCount: messages.length - errorCount,
      fixableErrorCount: 0,
      fixableWarningCount: 0
    };
  });
}

const empty = () => ({ state: 'empty', checkedFiles: 0, files: [] });

function status(exitCode) {
  if (exitCode === 2) return 'error';
  return exitCode === 1 ? 'failed' : 'passed';
}

function addFailure(report, stage, code, detail, engine) {
  report.runErrors.push({ stage, code, engine, message: detail });
}

function normalizeDiagnostics(raw, cwd) {
  const file = { ...raw };
  delete file.parseFailed;
  delete file.configured;
  if (!file.messages.length) return null;
  for (const entry of file.messages) {
    entry.message = entry.message.split(/\r?\n/u)[0].split(cwd).join('.').replace(/([^ ])\.$/u, '$1');
  }
  file.messages.sort((a, b) => a.line - b.line || a.column - b.column
    || String(a.rule).localeCompare(String(b.rule)) || a.message.localeCompare(b.message));
  return file;
}

async function runEngine(report, name, scan, cwd, files) {
  if (!files.length) return;
  const summary = report.engines[name];
  try {
    const results = await scan(cwd, files);
    summary.files = results.map(({ filePath }) => filePath).sort();
    summary.checkedFiles = summary.files.length;
    for (const result of results) {
      const file = normalizeDiagnostics(result, cwd);
      if (file) report.results.push(file);
    }
    checkCoverage(files, summary.files);
    const invalid = results.filter(({ parseFailed }) => parseFailed)
      .map(({ filePath }) => filePath);
    if (invalid.length) addFailure(report, 'engine', 'PARSE_FAILED', invalid.join(', '), name);
    const unconfigured = results.filter(({ configured }) => !configured)
      .map(({ filePath }) => filePath);
    if (unconfigured.length) {
      addFailure(report, 'config', 'MISSING_CONFIG', unconfigured.join(', '), name);
    }
    summary.state = invalid.length || unconfigured.length ? 'error' : 'completed';
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    const missing = /Cannot find (?:module|package)|Could not find|Cannot resolve/iu.test(detail);
    addFailure(report, 'engine', missing ? 'MISSING_DEPENDENCY' : 'ENGINE_FAILED', detail, name);
    summary.state = 'error';
  }
}

export async function scanScope(scope, cwd) {
  const report = {
    schemaVersion: 1,
    status: 'passed',
    exitCode: 0,
    errorCount: 0,
    warningCount: 0,
    engines: { eslint: empty(), stylelint: empty(), markdownlint: empty() },
    results: [],
    runErrors: []
  };
  const files = lintFiles(scope);
  const code = files.filter(codeFile);
  if (!code.length) addFailure(report, 'arguments', 'NO_FILES', `${scope} 没有可检查的 JS 或 TS 文件`);
  await runEngine(report, 'eslint', scanCode, cwd, code);
  await runEngine(report, 'stylelint', scanCss, cwd, files.filter(styleFile));
  report.results.sort((a, b) => a.filePath.localeCompare(b.filePath));
  for (const file of report.results) {
    report.errorCount += file.errorCount;
    report.warningCount += file.warningCount;
  }
  if (report.runErrors.length) report.exitCode = 2;
  else if (report.errorCount) report.exitCode = 1;
  report.status = status(report.exitCode);
  return report;
}

export function parseScopeReport(input, exitCode, scope) {
  const report = reportSchema.parse(JSON.parse(input));
  const expected = lintFiles(scope);
  const seen = new Set();
  const classified = { eslint: expected.filter(codeFile),
    stylelint: expected.filter(styleFile),
    markdownlint: [] };
  let errors = 0;
  let warnings = 0;
  for (const file of report.results) {
    if (!expected.includes(file.filePath) || seen.has(file.filePath) || !file.messages.length) {
      throw new Error(`非预期诊断文件 ${file.filePath}`);
    }
    seen.add(file.filePath);
    const errorCount = file.messages.filter(({ errored }) => errored).length;
    if (file.errorCount !== errorCount || file.warningCount !== file.messages.length - errorCount) {
      throw new Error(`诊断统计不符 ${file.filePath}`);
    }
    errors += file.errorCount;
    warnings += file.warningCount;
  }
  let expectedExit = Number(errors > 0);
  if (report.runErrors.length) expectedExit = 2;
  const wrongStatus = report.exitCode !== expectedExit || exitCode !== expectedExit
    || report.status !== status(expectedExit);
  if (wrongStatus
      || report.errorCount !== errors || report.warningCount !== warnings) {
    throw new Error('退出码、状态或诊断统计不符');
  }
  for (const [name, summary] of Object.entries(report.engines)) {
    if (summary.checkedFiles !== summary.files.length) throw new Error(`${name} 检查数不符`);
    const engineFailed = report.runErrors.some((failure) => failure.engine === name);
    if ((summary.state === 'error') !== engineFailed) throw new Error(`${name} 状态与故障不符`);
    if (engineFailed) continue;
    checkCoverage(classified[name], summary.files);
    const expectedState = summary.files.length ? 'completed' : 'empty';
    if (summary.state !== expectedState) throw new Error(`${name} 状态不符`);
  }
  if (!classified.eslint.length && !report.runErrors.some(({ code }) => code === 'NO_FILES')) {
    throw new Error(`${scope} 没有可检查的 JS 或 TS 文件`);
  }
  return report;
}
