import { resolve } from 'node:path';

/**
 * Promptfoo 原生结果库（SQLite 运行历史与 latest.json）与查看器共用的受控目录。
 *
 * 评测入口与 `eval:view` 必须用同一个函数解析目录，否则查看器读不到刚写入的运行。
 * 逐题导出报告仍按运行 ID 与套件隔离在本目录的子路径下，互不覆盖；原生库只保存
 * 公开题集经脱敏后的输出，不写凭证、原始响应正文或私有样本。
 */
export function promptfooProjectDir(outDir: string): string {
  return resolve(outDir);
}
