import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

const projectPackage = fileURLToPath(new URL('./package.json', import.meta.url));
const requireFromConfig = createRequire(projectPackage);

const REACT_VIRTUAL_IDS = new Map<string, string>([
  ['\0shopcare-react', 'react'],
  ['\0shopcare-react-jsx-runtime', 'react/jsx-runtime'],
  ['\0shopcare-react-jsx-dev-runtime', 'react/jsx-dev-runtime']
]);

/** 仅测试解析：让 Vite 源码侧与测试库共同复用 Node 加载的项目根同一 React 实例。 */
function reactNodeBridge() {
  const modules = new Map<string, string>();
  for (const [virtualId, specifier] of REACT_VIRTUAL_IDS) {
    const exported = Object.keys(requireFromConfig(specifier))
      .filter((name) => /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(name) && name !== 'default');
    modules.set(
      virtualId,
      [
        `const __nodeRequire = process.getBuiltinModule('node:module').createRequire(${JSON.stringify(projectPackage)});`,
        `const __module = __nodeRequire(${JSON.stringify(specifier)});`,
        'export default __module;',
        ...exported.map((name) => `export const ${name} = __module[${JSON.stringify(name)}];`)
      ].join('\n')
    );
  }
  return {
    name: 'shopcare-vitest-react-node-bridge',
    enforce: 'pre' as const,
    resolveId(id: string) {
      if (id === 'react') return '\0shopcare-react';
      if (id === 'react/jsx-runtime') return '\0shopcare-react-jsx-runtime';
      if (id === 'react/jsx-dev-runtime') return '\0shopcare-react-jsx-dev-runtime';
      if (id.startsWith('\0shopcare-react')) return id;
    },
    load(id: string) {
      return modules.get(id);
    }
  };
}

export default defineConfig({
  plugins: [react(), reactNodeBridge()],
  resolve: {
    dedupe: ['react', 'react-dom']
  },
  test: {
    include: ['tests/**/*.test.{ts,tsx}'],
    environment: 'node',
    deps: {
      optimizer: {
        web: { enabled: false },
        ssr: { enabled: false }
      }
    },
    // 全量并行时 jsdom 与评测用例会被机器负载拖慢，统一放宽超时避免偶发超时。
    testTimeout: 15_000,
    setupFiles: ['tests/setup.ts']
  }
});
