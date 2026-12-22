/**
 * Grant or revoke the institute-TA rank on an existing account without touching
 * its password. Writes `users.staff_role` (and `users.affiliation` when asked),
 * which both v1 and v2 read on every request, so the change is immediate in both
 * apps and needs no restart. Course-wide admins are a different rank
 * (ADMIN_EMAILS / platform_admins): see tools/grant-admin.ts.
 *
 *   pnpm --filter @coursedock/server exec tsx src/tools/set-staff-role.ts <email> ta|student [--institute code]
 *
 * Procedure and host paths: skills/manage-accounts/SKILL.md.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { InstitutesFileSchema } from '@coursedock/contracts';
import { loadEnv } from '../env.ts';
import { openDatabase, type Db } from '../db/index.ts';

export type StaffRole = 'student' | 'institute_ta';

export type StaffRoleChange = {
  id: number;
  email: string;
  affiliation: string | null;
  staffRole: StaffRole;
  previous: { affiliation: string | null; staffRole: StaffRole };
};

/**
 * Institute codes from institutes.yaml. Only the shape is validated: the full
 * course config would also demand providers and routes, which a rank change
 * does not depend on. Falls back to the repository's config/ when CONFIG_DIR
 * does not hold one (the tools run with apps/server as the working directory).
 */
export function instituteCodes(configDir: string): string[] {
  const candidates = [configDir, path.resolve(import.meta.dirname, '../../../../config')];
  const dir = candidates.find((d) => fs.existsSync(path.join(d, 'institutes.yaml')));
  if (!dir) throw new Error(`no institutes.yaml under ${candidates.join(' or ')}`);
  const parsed = InstitutesFileSchema.parse(parseYaml(fs.readFileSync(path.join(dir, 'institutes.yaml'), 'utf8')));
  return Object.keys(parsed.institutes);
}

export function setStaffRole(
  db: Db,
  email: string,
  role: StaffRole,
  opts: { institute?: string | null; knownInstitutes: string[]; adminEmails?: Set<string> },
): StaffRoleChange {
  const normalized = email.trim().toLowerCase();
  const user = db
    .prepare('SELECT id, email, affiliation, staff_role FROM users WHERE email = ?')
    .get(normalized) as { id: number; email: string; affiliation: string | null; staff_role: StaffRole } | undefined;
  if (!user) throw new Error(`no account with email ${normalized}`);
  if (opts.adminEmails?.has(normalized) || db.prepare('SELECT 1 FROM platform_admins WHERE user_id = ?').get(user.id)) {
    throw new Error(`${normalized} is a course-wide admin; that rank already covers every institute (tools/grant-admin.ts revokes it)`);
  }
  const institute = opts.institute?.trim().toLowerCase() || null;
  if (institute && !opts.knownInstitutes.includes(institute)) {
    throw new Error(`unknown institute "${institute}"; config/institutes.yaml defines: ${opts.knownInstitutes.join(', ')}`);
  }
  const affiliation = institute ?? user.affiliation;
  if (role === 'institute_ta') {
    // A TA is scoped to their affiliation, so the role cannot precede one (v1's 409 rule).
    if (!affiliation) throw new Error(`${normalized} has no affiliation; pass --institute <code> so the TA role has a boundary`);
    if (!opts.knownInstitutes.includes(affiliation)) {
      throw new Error(`${normalized} is affiliated with "${affiliation}", which is not in config/institutes.yaml; pass --institute <code> to move them`);
    }
    // v1's invariants for course staff: public academic role `staff`, always confirmed.
    db.prepare(
      "UPDATE users SET affiliation = ?, staff_role = 'institute_ta', role = 'staff', enrollment_status = 'confirmed' WHERE id = ?",
    ).run(affiliation, user.id);
  } else {
    // Demotion leaves the academic role and enrolment alone, as v1's admin route does.
    db.prepare("UPDATE users SET affiliation = ?, staff_role = 'student' WHERE id = ?").run(affiliation, user.id);
  }
  return {
    id: user.id,
    email: user.email,
    affiliation,
    staffRole: role,
    previous: { affiliation: user.affiliation, staffRole: user.staff_role },
  };
}

function main() {
  for (const file of (process.env.ENV_FILES ?? '.env').split(':').filter(Boolean)) { try { process.loadEnvFile?.(file); } catch { /* absent */ } }
  const args = process.argv.slice(2);
  const [email, roleArg] = args;
  const institute = args.includes('--institute') ? args[args.indexOf('--institute') + 1] ?? null : null;
  const role: StaffRole | null =
    roleArg === 'ta' || roleArg === 'institute_ta' ? 'institute_ta' : roleArg === 'student' ? 'student' : null;
  if (!email || !role) {
    console.error('usage: set-staff-role <email> ta|student [--institute code]');
    process.exit(2);
  }
  const env = loadEnv();
  const db = openDatabase(env.dataDir);
  console.log(`database: ${path.join(env.dataDir, 'tabot.db')}`);
  try {
    const r = setStaffRole(db, email, role, { institute, knownInstitutes: instituteCodes(env.configDir), adminEmails: env.adminEmails });
    const from = `${r.previous.staffRole} @ ${r.previous.affiliation ?? 'no institute'}`;
    const to = `${r.staffRole} @ ${r.affiliation ?? 'no institute'}`;
    console.log(`${r.email} (id ${r.id}): ${from} -> ${to}${from === to ? ' (no change)' : ''}`);
    if (role === 'student') {
      console.log('note: an address pinned in v1 (INSTITUTE_TA_REGISTRATION_ALLOWLIST in server.js) is promoted again at the next v1 restart or sign-in; remove it there first.');
    }
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
