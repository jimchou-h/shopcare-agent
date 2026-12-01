import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from './migrations.js';

/**
 * 打开 SQLite 并执行幂等迁移。`:memory:` 供测试使用，不创建目录。
 * 文件库启用 WAL，容器重建后仍可从数据卷读取未过期会话和订单。
 */
export function openDatabase(databasePath: string): DatabaseSync {
  // 内存库无需建目录；文件库先确保父目录存在，容器里通常是数据卷挂载点。
  if (databasePath !== ':memory:') {
    mkdirSync(dirname(databasePath), { recursive: true });
  }

  const db = new DatabaseSync(databasePath);
  // 订单清理依赖级联删除，连同其换货摘要和申请一起回收。
  db.exec('PRAGMA foreign_keys = ON');
  // WAL 提升并发读写；内存库不涉及跨进程持久化，无需开启。
  if (databasePath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL');
  }
  // runMigrations 按版本补齐表结构，升级镜像后复用数据卷也不会重复建表。
  runMigrations(db);
  return db;
}
