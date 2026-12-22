import crypto from 'node:crypto';
import type { Db } from './index.ts';

export const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

/** Cookie sessions, byte-compatible with v1: the cookie holds a random token, the table its sha256. */
export function tokensRepo(db: Db) {
  const insert = db.prepare('INSERT INTO auth_tokens (token_hash, user_id, expires_at) VALUES (?, ?, ?)');
  const lookup = db.prepare(
    `SELECT u.id FROM auth_tokens t JOIN users u ON u.id = t.user_id
      WHERE t.token_hash = ? AND t.expires_at > ? AND u.disabled = 0`,
  );
  const remove = db.prepare('DELETE FROM auth_tokens WHERE token_hash = ?');
  const purge = db.prepare('DELETE FROM auth_tokens WHERE expires_at <= ?');
  return {
    issue: (userId: number): string => {
      const token = crypto.randomBytes(32).toString('hex');
      insert.run(sha256(token), userId, Date.now() + TOKEN_TTL_MS);
      return token;
    },
    userIdFor: (token: string): number | null => {
      const row = lookup.get(sha256(token), Date.now()) as { id: number } | undefined;
      return row?.id ?? null;
    },
    revoke: (token: string) => remove.run(sha256(token)),
    purgeExpired: () => purge.run(Date.now()),
  };
}
