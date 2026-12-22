/**
 * Settle the graders' read access to student repositories on GitHub: an
 * institute TA reads the repositories of their institute's students, an admin
 * every student's, as `pull` collaborators; whoever lost the rank loses the
 * access (docs/connectors.md, "Staff read access"). The server does this
 * itself when a repository is created or an account is linked, refreshed or
 * unlinked, and at boot. Run it after tools/set-staff-role.ts or
 * tools/grant-admin.ts, which change ranks behind the running server's back.
 *
 *   pnpm --filter @coursedock/server exec tsx src/tools/sync-github-access.ts [--user <email>] [--dry-run]
 *
 * Procedure: skills/manage-accounts/SKILL.md.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadEnv } from '../env.ts';
import { openDatabase } from '../db/index.ts';
import { createGithubConnector } from '../connectors/github/connector.ts';
import { instituteCodes } from './set-staff-role.ts';

async function main() {
  for (const file of (process.env.ENV_FILES ?? '.env').split(':').filter(Boolean)) { try { process.loadEnvFile?.(file); } catch { /* absent */ } }
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const email = args.includes('--user') ? args[args.indexOf('--user') + 1] ?? null : null;
  if (args.includes('--user') && !email) { console.error('usage: sync-github-access [--user <email>] [--dry-run]'); process.exit(2); }
  const env = loadEnv();
  const db = openDatabase(env.dataDir);
  console.log(`database: ${path.join(env.dataDir, 'tabot.db')}`);
  const github = createGithubConnector({ db, dataDir: env.dataDir, adminEmails: env.adminEmails, knownInstitutes: new Set(instituteCodes(env.configDir)) });
  if (!github.api.configuration().installation) { console.error('GitHub App not configured (GITHUB_ORG, GITHUB_APP_ID and the private key); nothing to do.'); process.exit(1); }
  let scope: { userId?: number } = {};
  if (email) {
    const user = db.prepare('SELECT id FROM users WHERE email = ?').get(email.trim().toLowerCase()) as { id: number } | undefined;
    if (!user) { console.error(`no account with email ${email}`); process.exit(1); }
    scope = { userId: user.id };
  }
  const line = (g: { email: string; github_login: string; full_name: string }) => `${g.email} (@${g.github_login}) on ${g.full_name}`;
  if (dryRun) {
    const p = github.staffAccess.plan(scope);
    for (const g of p.grant) console.log(`would grant  ${line(g)}`);
    for (const g of p.revoke) console.log(`would revoke ${line(g)}`);
    console.log(`${p.grant.length} to grant, ${p.revoke.length} to revoke (dry run)`);
    return;
  }
  const r = await github.staffAccess.reconcile(scope);
  for (const g of r.granted) console.log(`granted  ${line(g)}`);
  for (const g of r.revoked) console.log(`revoked  ${line(g)}`);
  for (const f of r.failed) console.log(`FAILED   ${f.action} ${line(f)}: ${f.error}`);
  console.log(`${r.granted.length} granted, ${r.revoked.length} revoked, ${r.failed.length} failed`);
  if (r.failed.length) process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) void main();
