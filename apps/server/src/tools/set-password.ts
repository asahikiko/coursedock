/**
 * Reset an account's password (for synthetic test accounts). Never use on a real
 * student without their request; v1 and v2 share the users table.
 *
 *   pnpm --filter @coursedock/server exec tsx src/tools/set-password.ts <email> <new-password>
 */
import bcrypt from 'bcryptjs';
import { loadEnv } from '../env.ts';
import { openDatabase } from '../db/index.ts';

for (const file of (process.env.ENV_FILES ?? '.env').split(':').filter(Boolean)) { try { process.loadEnvFile?.(file); } catch { /* absent */ } }
const [email, password] = process.argv.slice(2);
if (!email || !password || password.length < 8) { console.error('usage: set-password <email> <new-password (8+ chars)>'); process.exit(2); }
const env = loadEnv();
const db = openDatabase(env.dataDir);
const r = db.prepare('UPDATE users SET password_hash = ? WHERE email = ?').run(bcrypt.hashSync(password, 10), email.toLowerCase());
console.log(r.changes ? `password updated for ${email}` : `no account with email ${email}`);
if (!r.changes) process.exit(1);
