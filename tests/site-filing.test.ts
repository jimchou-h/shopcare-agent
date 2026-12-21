import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { applyFilingFooter, renderFilingFooter } from '../src/server/http/site-filing.js';

it('页面自带本站备案号，部署覆盖时仍只有一个工信部链接', () => {
  const html = readFileSync('src/web/index.html', 'utf8');
  expect(html).toContain(renderFilingFooter('粤ICP备2026210735号-1'));
  expect(applyFilingFooter(html, renderFilingFooter(undefined))).toBe(html);
  const custom = applyFilingFooter(html, renderFilingFooter('粤ICP备00000000号-12'));
  expect(custom).toContain('粤ICP备00000000号-12');
  expect(custom).not.toContain('粤ICP备2026210735号-1');
  expect(custom.match(/beian\.miit\.gov\.cn/g)).toHaveLength(1);
  expect(html.match(/class="site-filing"/g)).toHaveLength(1);
});

it('空配置不生成替换内容', () => {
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
