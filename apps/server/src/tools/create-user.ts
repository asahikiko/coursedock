/**
 * Create or update an account from the command line, for local testing and for
 * bootstrapping staff before registration exists in v2.
 *
 *   pnpm --filter @coursedock/server exec tsx src/tools/create-user.ts <email> <password> [--institute demo] [--audit] [--ta] [--admin]
 */
import bcrypt from 'bcryptjs';
import { loadEnv } from '../env.ts';
import { openDatabase } from '../db/index.ts';

for (const file of (process.env.ENV_FILES ?? '.env').split(':').filter(Boolean)) { try { process.loadEnvFile?.(file); } catch { /* absent */ } }
const [email, password, ...rest] = process.argv.slice(2);
if (!email || !password) {
  console.error('usage: create-user <email> <password> [--institute code] [--audit] [--ta] [--admin]');
  process.exit(2);
}
const audit = rest.includes('--audit');
if (audit && (rest.includes('--ta') || rest.includes('--admin'))) {
  console.error('--audit cannot be combined with --ta or --admin');
  process.exit(2);
}
const institute = rest.includes('--institute') ? rest[rest.indexOf('--institute') + 1] ?? null : null;
const env = loadEnv();
const db = openDatabase(env.dataDir);
const hash = bcrypt.hashSync(password, 10);
const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email.toLowerCase()) as { id: number } | undefined;
if (audit && existing) {
  console.error('--audit only creates new accounts; the existing account was not changed');
  process.exit(2);
}
let id: number;
if (existing) {
  id = existing.id;
  db.prepare('UPDATE users SET password_hash = ?, affiliation = COALESCE(?, affiliation), staff_role = ? WHERE id = ?')
    .run(hash, institute, rest.includes('--ta') ? 'institute_ta' : 'student', id);
} else {
  id = Number(db.prepare('INSERT INTO users (email, password_hash, affiliation, staff_role, enrollment_status, role) VALUES (?, ?, ?, ?, ?, ?)')
    .run(email.toLowerCase(), hash, institute, rest.includes('--ta') ? 'institute_ta' : 'student', audit ? 'audit' : 'confirmed', rest.includes('--ta') || rest.includes('--admin') ? 'staff' : null).lastInsertRowid);
}
if (rest.includes('--admin')) db.prepare('INSERT OR IGNORE INTO platform_admins (user_id) VALUES (?)').run(id);
console.log(`${existing ? 'updated' : 'created'} user ${email} (id ${id})${institute ? ` institute=${institute}` : ''}${audit ? ' enrolment=audit' : ''}${rest.includes('--ta') ? ' role=institute_ta' : ''}${rest.includes('--admin') ? ' platform admin' : ''}`);
