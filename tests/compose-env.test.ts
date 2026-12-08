import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const compose = readFileSync('docker-compose.yml', 'utf8');
const appStart = compose.indexOf('\n  app:');
const appEnd = compose.indexOf('\nvolumes:');
const appService = appStart >= 0 && appEnd > appStart ? compose.slice(appStart, appEnd) : '';

describe('Compose 应用服务环境变量', () => {
  it('多诉求开关与单项检索超时从宿主机透传进容器', () => {
    expect(appService).not.toBe('');
    expect(appService).toContain('MULTI_POLICY_ENABLED: "${MULTI_POLICY_ENABLED:-false}"');
    expect(appService).toContain(
      'MULTI_POLICY_RETRIEVAL_TIMEOUT_MS: "${MULTI_POLICY_RETRIEVAL_TIMEOUT_MS:-5000}"'
    );
  });
});
