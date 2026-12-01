import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles.css';

// 挂载点：查找页面中的 #root 节点，作为整棵 React 树的容器。
const container = document.getElementById('root');
// 守卫：容器缺失时直接抛错，避免把应用渲染到空节点而留下难以定位的白屏。
if (!container) {
  throw new Error('缺少 #root 挂载节点');
}

// 渲染：把 App 挂到容器上，StrictMode 帮助在开发期暴露不安全的副作用。
createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>
);
