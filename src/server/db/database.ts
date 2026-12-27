import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from './migrations.js';

/**
 * 打开 SQLite 并执行幂等迁移。`:memory:` 供测试使用，不创建目录。
 * 文件库启用 WAL，容器重建后仍可从数据卷读取未过期会话和订单。
 */
export function openDatabase(
  databasePath: string,
  options: { readOnly?: boolean } = {}
): DatabaseSync {
  // 只读连接不建目录、不改 journal、不跑迁移；这些写操作由可写的应用进程完成。
  if (!options.readOnly && databasePath !== ':memory:') {
    mkdirSync(dirname(databasePath), { recursive: true });
  }

  const db = new DatabaseSync(databasePath, options.readOnly ? { readOnly: true } : {});
  if (options.readOnly) {
    return db;
  }
  // 应用与内网工具可能同时启动短写事务。给 SQLite 有界等待时间，仍小于工具请求预算。
  db.exec('PRAGMA busy_timeout = 2000');
  // 订单清理依赖级联删除，连同其换货摘要和申请一起回收。
  db.exec('PRAGMA foreign_keys = ON');
  // WAL 提升并发读写；内存库不涉及跨进程持久化，无需开启。
  if (databasePath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL');
  }
  // runMigrations 按版本补齐表结构，升级镜像后复用数据卷也不会重复建表。
  try {
    runMigrations(db);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}
