import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { renderFilingFooter } from '../src/server/http/site-filing.js';

it('不配置备案号时不占位', () => {
  expect(renderFilingFooter(undefined)).toBe('');
  expect(renderFilingFooter('  ')).toBe('');
});

it('显示完整网站备案号且只链接工信部系统', () => {
  const footer = renderFilingFooter(' 粤ICP备00000000号-12 ');
  expect(footer).toContain('>粤ICP备00000000号-12</a>');
  expect(footer).toContain('href="https://beian.miit.gov.cn/"');
  expect(footer).toContain('target="_blank" rel="noopener noreferrer"');
});

it('非法配置拒绝启动，错误不包含原值', () => {
  for (const value of ['粤ICP备00000000号-1<script>', 'secret-sentinel', 'https://example.com/']) {
    expect(() => renderFilingFooter(value)).toThrow(/^ICP_FILING_NUMBER 格式不正确$/);
  }
});

it('Compose 只把备案号传给网站应用', () => {
  const [other, app] = readFileSync('docker-compose.yml', 'utf8').split('\n  app:');
  expect(other).not.toContain('ICP_FILING_NUMBER');
  expect(app).toContain('ICP_FILING_NUMBER: "${ICP_FILING_NUMBER:-}"');
});
