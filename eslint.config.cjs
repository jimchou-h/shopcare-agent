const { defineConfig } = require('eslint/config');
const globals = require('globals');
const typescript = require('eslint-config-format-scaffolding/typescript');
const react = require('eslint-config-format-scaffolding/typescript/react');

// 公共预设自带浏览器全局变量。共享模块和服务端不应因此获得 window、document。
const withoutBrowser = Object.fromEntries(Object.keys(globals.browser).map(name => [name, 'off']));
const ui = ['src/web/**', 'tests/**/*.{jsx,tsx}'];

module.exports = defineConfig(
  { files: ui, extends: react },
  {
    files: ['src/**', 'scripts/**', 'tests/**'],
    ignores: ui,
    extends: typescript,
    languageOptions: { globals: withoutBrowser }
  },
  {
    files: ['src/server/**', 'scripts/**', 'tests/**'],
    languageOptions: { globals: globals.nodeBuiltin }
  },
  {
    // @types/node 声明的类型命名空间由 tsc 核验。普通 JS 仍须报告未声明变量。
    files: ['src/server/**/*.ts', 'scripts/**/*.ts', 'tests/**/*.{ts,tsx}'],
    languageOptions: { globals: { NodeJS: 'readonly' } }
  },
  {
    // setup 同时服务 Node 和 jsdom，仅在 typeof window 守卫内补齐 matchMedia。
    files: ['tests/setup.ts'],
    languageOptions: { globals: { window: 'readonly' } }
  },
  {
    files: ['**/*.cjs', '**/*.cts'],
    languageOptions: { globals: globals.commonjs }
  },
  {
    // 商品构建脚本直接导入 .ts，单独检查，保持应用的导入约束和服务端发射范围。
    files: ['scripts/*.ts'],
    languageOptions: {
      parserOptions: { projectService: false, project: './tsconfig.scripts.json', tsconfigRootDir: __dirname }
    }
  },
  {
    // 这些 ESM 入口使用包导出中的 import 分支，按实际 Node 条件解析。
    files: [
      'src/server/orders-mcp/{client,server}.ts',
      'tests/{order-mcp-isolation,return-confirm.api}.test.ts',
      'scripts/{dev,lint-scan}.mjs'
    ],
    settings: { 'import/resolver': { typescript: { conditionNames: ['import', 'node', 'default'] } } }
  },
  {
    files: ['**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}'],
    rules: {
      // 本仓库的多行导入、对象和调用通常不写尾逗号，允许保留两种多行写法。
      'comma-dangle': ['error', 'only-multiline']
    }
  }
);
