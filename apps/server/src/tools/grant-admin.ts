/**
 * Make an existing account a course-wide admin in v2 (platform_admins) without
 * touching its password. ADMIN_EMAILS in .env does the same declaratively.
 *
 *   pnpm --filter @coursedock/server exec tsx src/tools/grant-admin.ts <email> [--revoke]
 */
import { loadEnv } from '../env.ts';
import { openDatabase } from '../db/index.ts';

for (const file of (process.env.ENV_FILES ?? '.env').split(':').filter(Boolean)) { try { process.loadEnvFile?.(file); } catch { /* absent */ } }
const [email, flag] = process.argv.slice(2);
if (!email) { console.error('usage: grant-admin <email> [--revoke]'); process.exit(2); }
const env = loadEnv();
const db = openDatabase(env.dataDir);
const user = db.prepare('SELECT id, email, affiliation, staff_role FROM users WHERE email = ?').get(email.toLowerCase()) as { id: number; email: string; affiliation: string | null; staff_role: string } | undefined;
if (!user) { console.error(`no account with email ${email}`); process.exit(1); }
if (flag === '--revoke') {
  db.prepare('DELETE FROM platform_admins WHERE user_id = ?').run(user.id);
  console.log(`revoked platform admin from ${user.email} (id ${user.id})`);
} else {
  db.prepare('INSERT OR IGNORE INTO platform_admins (user_id) VALUES (?)').run(user.id);
  console.log(`granted platform admin to ${user.email} (id ${user.id}, institute ${user.affiliation ?? 'none'}, v1 staff_role ${user.staff_role})`);
}
