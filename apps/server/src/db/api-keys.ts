import crypto from 'node:crypto';
import type { Db } from './index.ts';
import { sha256 } from './tokens.ts';

/** Every key starts with this, so one is recognisable in a shell history or a log and can be redacted. */
export const API_KEY_PREFIX = 'd8014_';

export type ApiKeyRow = {
  id: number;
  user_id: number;
  label: string;
  /** The first characters of the secret, for telling keys apart in a list. */
  key_prefix: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
};

const COLS = 'id, user_id, label, key_prefix, created_at, last_used_at, revoked_at';

/**
 * Personal API keys for course staff (docs/grading.md). Like cookie sessions,
 * the table holds a sha256 of the secret; the secret itself is shown once, when
 * the key is made. A key acts as its owner with whatever rank the owner holds
 * at the time of the request, so demoting the owner disarms every key.
 */
export function apiKeysRepo(db: Db) {
  const insert = db.prepare('INSERT INTO api_keys (user_id, label, key_hash, key_prefix, created_at) VALUES (?, ?, ?, ?, ?)');
  const byHash = db.prepare(`SELECT ${COLS} FROM api_keys WHERE key_hash = ?`);
  const byId = db.prepare(`SELECT ${COLS} FROM api_keys WHERE id = ? AND user_id = ?`);
  const listFor = db.prepare(`SELECT ${COLS} FROM api_keys WHERE user_id = ? ORDER BY id`);
  const revoke = db.prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL');
  const touch = db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?');
  return {
    /** Makes a key and returns the secret, the only time it exists in clear. */
    issue: (userId: number, label: string): { row: ApiKeyRow; secret: string } => {
      const secret = `${API_KEY_PREFIX}${crypto.randomBytes(20).toString('hex')}`;
      const prefix = secret.slice(0, API_KEY_PREFIX.length + 6);
      const id = Number(insert.run(userId, label, sha256(secret), prefix, new Date().toISOString()).lastInsertRowid);
      return { row: byId.get(id, userId) as ApiKeyRow, secret };
    },
    /** The live key behind a secret, or null when there is none or it was revoked. */
    resolve: (secret: string): ApiKeyRow | null => {
      if (!secret.startsWith(API_KEY_PREFIX)) return null;
      const row = byHash.get(sha256(secret)) as ApiKeyRow | undefined;
      return row && row.revoked_at === null ? row : null;
    },
    get: (id: number, userId: number) => (byId.get(id, userId) as ApiKeyRow | undefined) ?? null,
    listFor: (userId: number) => listFor.all(userId) as ApiKeyRow[],
    revoke: (id: number, userId: number) => revoke.run(new Date().toISOString(), id, userId).changes > 0,
    touch: (id: number) => touch.run(new Date().toISOString(), id),
  };
}
