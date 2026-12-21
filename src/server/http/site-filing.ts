import { ConfigError } from '../config.js';

/** 只接受纯文本备案编号。查询地址固定，避免把部署变量当 HTML 或外链写入页面。 */
export function renderFilingFooter(value: string | undefined): string {
  const number = value?.trim();
  if (!number) return '';
  if (number.length > 48 || !/^[\p{Script=Han}]{1,4}ICP备[0-9]+号(?:-[0-9]+)?$/u.test(number)) {
    throw new ConfigError('ICP_FILING_NUMBER 格式不正确');
  }
  return '<footer class="site-filing">' +
    '<a href="https://beian.miit.gov.cn/" target="_blank" rel="noopener noreferrer">' +
    number + '</a></footer>';
}

/** 页面自带本站备案号，部署配置只替换既有页脚，避免重复展示。 */
export function applyFilingFooter(html: string, footer: string): string {
  return footer ? html.replace(/<footer class="site-filing">[\s\S]*?<\/footer>/, footer) : html;
}
