import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { V1_COLUMNS, V1_CORE_SQL, V2_COLUMNS, V2_SQL } from './schema.ts';

export type Db = DatabaseSync;

export function openDatabase(dataDir: string, file = 'tabot.db'): Db {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, file));
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  migrate(db);
  return db;
}

export function openMemoryDatabase(): Db {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  migrate(db);
  return db;
}

function hasColumn(db: Db, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return rows.some((r) => r.name === column);
}

export function ensureColumn(db: Db, table: string, column: string, ddl: string) {
  if (!hasColumn(db, table, column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
}

export function migrate(db: Db) {
  db.exec(V1_CORE_SQL);
  for (const [table, column, ddl] of V1_COLUMNS) ensureColumn(db, table, column, ddl);
  for (const [table, column, ddl] of V2_COLUMNS) ensureColumn(db, table, column, ddl);
  db.exec(V2_SQL);
}

export const nowIso = () => new Date().toISOString();
