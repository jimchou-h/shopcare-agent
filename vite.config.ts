import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// 开发时 API 端口由 dev 脚本注入；单独启动 Vite 时仍指向默认 3000。
const apiPort = process.env.API_PORT?.trim() || '3000';

export default defineConfig({
  root: 'src/web',
  plugins: [react()],
  server: {
    port: Number(process.env.VITE_PORT?.trim() || 5173),
    proxy: {
      // 保留浏览器原始 Host，让服务端的同源校验看到页面端口而非后端端口。
      '/api': { target: `http://127.0.0.1:${apiPort}`, changeOrigin: false }
    }
  },
  build: {
    outDir: '../../dist/web',
    emptyOutDir: true
  }
});
