import { ConfigProvider } from 'antd';
import { CustomerChat } from './chat/customer-chat';
import { AgentPage } from './handoff/agent-page';

/** 服务端把本次 CSP nonce 写入页面；antd 注入的运行时样式需要携带同一值。 */
function readCspNonce(): string | undefined {
  // 服务端渲染：没有 document 时不注入 nonce，避免访问浏览器全局对象。
  if (typeof document === 'undefined') {
    return undefined;
  }
  // 读取：服务端把本次 CSP nonce 写进 meta 标签，antd 运行时样式需携带同一值。
  return document.querySelector<HTMLMetaElement>('meta[name="csp-nonce"]')?.content || undefined;
}

/**
 * 应用外壳：只负责 CSP nonce、主题与顾客/坐席页面选择。
 * 顾客对话与消息展示在 chat/customer-chat，坐席接待在 handoff/agent-page。
 */
export function App() {
  const cspNonce = readCspNonce();
  const isAgentPage = typeof window !== 'undefined' && window.location.pathname === '/agent';
  return (
    <ConfigProvider
      button={{ autoInsertSpace: false }}
      csp={cspNonce ? { nonce: cspNonce } : undefined}
      theme={{
        // 主题 token 与 ui-design.md 的六色系统一致，页面 CSS 只负责结构和细节。
        token: {
          colorPrimary: '#0E4D45',
          colorText: '#152635',
          colorTextSecondary: '#5F7284',
          colorBgLayout: '#EDF1F4',
          colorBgContainer: '#FFFFFF',
          colorBorder: '#D9E2E8',
          colorBorderSecondary: '#E4EAEF',
          borderRadius: 8,
          borderRadiusLG: 14,
          controlHeight: 40,
          fontSize: 14,
          lineHeight: 1.7,
          fontFamily:
            "'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Noto Sans SC', system-ui, sans-serif"
        },
        components: {
          Button: { defaultShadow: 'none', primaryShadow: 'none', fontWeight: 600 },
          Card: { headerBg: '#FFFFFF' }
        }
      }}
    >
      {isAgentPage ? <AgentPage /> : <CustomerChat />}
    </ConfigProvider>
  );
}
