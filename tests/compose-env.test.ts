import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const compose = readFileSync('docker-compose.yml', 'utf8');
const appStart = compose.indexOf('\n  app:');
const appEnd = compose.indexOf('\nvolumes:');
const appService = appStart >= 0 && appEnd > appStart ? compose.slice(appStart, appEnd) : '';

describe('Compose 应用服务环境变量', () => {
  it('宿主机遗留的拆分试验变量不会透传进应用容器', () => {
    expect(appService).not.toBe('');
    expect(appService).not.toMatch(/MULTI_POLICY_(ENABLED|RETRIEVAL_TIMEOUT_MS)/);
  });
});
