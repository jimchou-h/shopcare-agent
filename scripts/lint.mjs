import { globSync } from 'node:fs';
import { scan } from 'code-lint-fs';

const scope = process.argv[2];
if (!['src', 'tests', 'scripts'].includes(scope)) {
  process.stderr.write('请指定 src、tests 或 scripts\n');
  process.exitCode = 2;
} else {
  // 3.0.0 在发现文件和加载 Stylelint 时都默认排除 lib。这里的 lib 可能是源码。
  // 显式列出受检文件，并让 Stylelint 读取仓库配置。诊断、路径校验和判定仍由脚手架负责。
  const files = globSync(`${scope}/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts,css}`, {
    exclude: ['**/node_modules/**', '**/dist/**', '**/coverage/**', '**/build/**']
  });
  const report = await scan({
    cwd: process.cwd(),
    include: scope,
    files,
    config: { stylelintOptions: {} }
  });
  process.stdout.write(`${JSON.stringify(report)}\n`);
  process.exitCode = report.exitCode;
}
