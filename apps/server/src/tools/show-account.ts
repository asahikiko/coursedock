/**
 * Print how one account is classified: institute, enrolment, staff rank, admin
 * rank and access. Read-only; the first step of every procedure in
 * skills/manage-accounts/SKILL.md, and the check after one.
 *
 *   pnpm --filter @coursedock/server exec tsx src/tools/show-account.ts <email>
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadEnv } from '../env.ts';
import { openDatabase, type Db } from '../db/index.ts';

export type AccountSummary = {
  id: number;
  email: string;
  affiliation: string | null;
  enrollmentStatus: string;
  staffRole: string;
  /** How the course-wide rank is held, or null. */
  admin: 'ADMIN_EMAILS' | 'platform_admins' | 'ADMIN_EMAILS + platform_admins' | null;
  disabled: boolean;
  createdAt: string;
};

export function showAccount(db: Db, email: string, adminEmails: Set<string> = new Set()): AccountSummary | null {
  const normalized = email.trim().toLowerCase();
  const row = db
    .prepare('SELECT id, email, affiliation, enrollment_status, staff_role, disabled, created_at FROM users WHERE email = ?')
    .get(normalized) as
    | { id: number; email: string; affiliation: string | null; enrollment_status: string; staff_role: string; disabled: number; created_at: string }
    | undefined;
  if (!row) return null;
  const byEnv = adminEmails.has(normalized);
  const byTable = Boolean(db.prepare('SELECT 1 FROM platform_admins WHERE user_id = ?').get(row.id));
  return {
    id: row.id,
    email: row.email,
    affiliation: row.affiliation,
    enrollmentStatus: row.enrollment_status,
    staffRole: row.staff_role,
    admin: byEnv && byTable ? 'ADMIN_EMAILS + platform_admins' : byEnv ? 'ADMIN_EMAILS' : byTable ? 'platform_admins' : null,
    disabled: row.disabled !== 0,
    createdAt: row.created_at,
  };
}

function main() {
  for (const file of (process.env.ENV_FILES ?? '.env').split(':').filter(Boolean)) { try { process.loadEnvFile?.(file); } catch { /* absent */ } }
  const [email] = process.argv.slice(2);
  if (!email) { console.error('usage: show-account <email>'); process.exit(2); }
  const env = loadEnv();
  const db = openDatabase(env.dataDir);
  console.log(`database: ${path.join(env.dataDir, 'tabot.db')}`);
  const a = showAccount(db, email, env.adminEmails);
  if (!a) { console.error(`no account with email ${email.trim().toLowerCase()}`); process.exit(1); }
  console.log(`id ${a.id}  ${a.email}`);
  console.log(`institute:  ${a.affiliation ?? 'none'}`);
  console.log(`enrolment:  ${a.enrollmentStatus}`);
  console.log(`staff role: ${a.staffRole}`);
  console.log(`admin:      ${a.admin ?? 'no'}`);
  console.log(`access:     ${a.disabled ? 'DISABLED (kicked)' : 'active'}`);
  console.log(`created:    ${a.createdAt}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
