import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import legacy from '../fixtures/commerce/parent-v15.json';

export const commerceParent = legacy;
export const commerceParentHost = 'commerce-fixture.test';

/** 从冻结的实际父版 schema 及公开 API 生成的合成记录恢复测试文件。 */
export function writeCommerceParentFixture(path: string): void {
  const db = new DatabaseSync(path);
  try {
    const snapshot = readFileSync(new URL('../fixtures/commerce/parent-v15.sql', import.meta.url), 'utf8');
    db.exec(snapshot);
  } finally {
    db.close();
  }
}
