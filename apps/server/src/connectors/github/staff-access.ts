import type { Db } from '../../db/index.ts';
import type { StaffAccess } from '../types.ts';
import type { GithubApi } from './api.ts';
import { logger } from '../../util/log.ts';

const log = logger('github-access');

/**
 * Read access to student repositories for the people who grade them. An
 * institute TA reads the repositories of their institute's students, an admin
 * every student's; each is a `pull` collaborator added with the installation
 * token, so the grader clones with their own GitHub account and the platform's
 * institute scoping holds on GitHub too. Grants are recorded in
 * `github_repository_readers` and reconciled against the ranks whenever a
 * repository is created, an account is linked, refreshed or unlinked, at boot,
 * and from tools/sync-github-access.ts after a rank change (docs/connectors.md).
 *
 * Organisation owners read everything already and get no grant; a staff
 * member who holds a repository themselves (github_repository_users) is not
 * doubled up either.
 */
export type StaffAccessOptions = {
  adminEmails: Set<string>;
  /** Institute codes from institutes.yaml; a TA whose affiliation is not among them reads as a student (auth/actor.ts). Absent: any affiliation counts. */
  knownInstitutes?: Set<string> | null;
};

export type StaffRole = 'admin' | 'institute_ta' | 'student';
type UserRow = { id: number; email: string; affiliation: string | null; staff_role: string };

/** The platform rank by deriveActor's rule (auth/actor.ts), from the row alone. */
export function staffRoleOf(db: Db, user: UserRow, opts: StaffAccessOptions): { role: StaffRole; institute: string | null } {
  const known = user.affiliation && (!opts.knownInstitutes || opts.knownInstitutes.has(user.affiliation)) ? user.affiliation : null;
  const admin = opts.adminEmails.has(user.email.toLowerCase()) || Boolean(db.prepare('SELECT 1 FROM platform_admins WHERE user_id = ?').get(user.id));
  return { role: admin ? 'admin' : user.staff_role === 'institute_ta' && known ? 'institute_ta' : 'student', institute: known };
}

export type Grant = { repository_id: number; full_name: string; user_id: number; email: string; github_login: string };
export type Scope = { repositoryId?: number; userId?: number };
export type ReconcileResult = { granted: Grant[]; revoked: Grant[]; failed: Array<Grant & { action: 'grant' | 'revoke'; error: string }> };

/** Run `fn` over `items` at most `limit` at a time, in order of start. */
async function each<T>(items: T[], limit: number, fn: (item: T) => Promise<void>) {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await fn(item);
  }));
}

export function staffAccessService(db: Db, github: GithubApi, opts: StaffAccessOptions) {
  const key = (g: Grant) => `${g.repository_id}:${g.user_id}:${g.github_login}`;

  /** Staff with a linked, active GitHub account who are not organisation owners (owners read everything already). */
  const graders = () =>
    (db.prepare(`SELECT u.id, u.email, u.affiliation, u.staff_role, ga.github_login FROM users u JOIN github_accounts ga ON ga.user_id = u.id
      WHERE u.disabled = 0 AND ga.org_membership_state = 'active' AND (ga.org_role IS NULL OR ga.org_role != 'admin')`).all() as Array<UserRow & { github_login: string }>)
      .map((u) => ({ ...u, ...staffRoleOf(db, u, opts) }))
      .filter((u) => u.role !== 'student');

  /** Who should read which repository right now. */
  const desired = (scope: Scope = {}): Grant[] => {
    const staff = graders().filter((g) => scope.userId === undefined || g.id === scope.userId);
    if (!staff.length) return [];
    const repos = scope.repositoryId === undefined
      ? (db.prepare('SELECT id, full_name FROM github_repositories WHERE archived = 0').all() as Array<{ id: number; full_name: string }>)
      : (db.prepare('SELECT id, full_name FROM github_repositories WHERE archived = 0 AND id = ?').all(scope.repositoryId) as Array<{ id: number; full_name: string }>);
    const out: Grant[] = [];
    for (const repo of repos) {
      const holders = db.prepare('SELECT ru.user_id, u.affiliation FROM github_repository_users ru JOIN users u ON u.id = ru.user_id WHERE ru.repository_id = ?').all(repo.id) as Array<{ user_id: number; affiliation: string | null }>;
      const own = new Set(holders.map((h) => h.user_id));
      const institutes = new Set(holders.map((h) => h.affiliation).filter((a): a is string => Boolean(a)));
      for (const g of staff) {
        if (own.has(g.id)) continue;
        if (g.role === 'admin' || (g.institute && institutes.has(g.institute))) out.push({ repository_id: repo.id, full_name: repo.full_name, user_id: g.id, email: g.email, github_login: g.github_login });
      }
    }
    return out;
  };

  /** What was granted and not yet revoked, by this server's record. */
  const recorded = (scope: Scope = {}): Grant[] => {
    const where: string[] = []; const args: number[] = [];
    if (scope.repositoryId !== undefined) { where.push('r.repository_id = ?'); args.push(scope.repositoryId); }
    if (scope.userId !== undefined) { where.push('r.user_id = ?'); args.push(scope.userId); }
    return db.prepare(`SELECT r.repository_id, g.full_name, r.user_id, u.email, r.github_login FROM github_repository_readers r
      JOIN github_repositories g ON g.id = r.repository_id JOIN users u ON u.id = r.user_id ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`).all(...args) as Grant[];
  };

  /** The grants to add and to take away, without touching GitHub. */
  const plan = (scope: Scope = {}) => {
    const want = desired(scope); const have = recorded(scope);
    const wantKeys = new Set(want.map(key)); const haveKeys = new Set(have.map(key));
    return { grant: want.filter((g) => !haveKeys.has(key(g))), revoke: have.filter((g) => !wantKeys.has(key(g))) };
  };

  const repoName = (id: number) => (db.prepare('SELECT name FROM github_repositories WHERE id = ?').get(id) as { name: string } | undefined)?.name ?? null;
  const message = (err: unknown) => String((err as Error)?.message ?? err).slice(0, 300);

  const reconcileNow = async (scope: Scope): Promise<ReconcileResult> => {
    const result: ReconcileResult = { granted: [], revoked: [], failed: [] };
    if (!github.configuration().installation) return result;
    const { grant, revoke } = plan(scope);
    // Revoke first: a re-linked account's old login goes before its new one is added.
    await each(revoke, 4, async (g) => {
      try {
        const name = repoName(g.repository_id);
        if (name) {
          try { await github.removeCollaborator(name, g.github_login); }
          catch (err) { if ((err as { status?: number }).status !== 404) throw err; }
        }
        db.prepare('DELETE FROM github_repository_readers WHERE repository_id = ? AND user_id = ? AND github_login = ?').run(g.repository_id, g.user_id, g.github_login);
        result.revoked.push(g);
      } catch (err) { result.failed.push({ ...g, action: 'revoke', error: message(err) }); }
    });
    await each(grant, 4, async (g) => {
      try {
        const name = repoName(g.repository_id);
        if (!name) return;
        await github.setCollaborator(name, g.github_login, 'pull');
        db.prepare(`INSERT INTO github_repository_readers (repository_id, user_id, github_login, permission) VALUES (?, ?, ?, 'pull')
          ON CONFLICT(repository_id, user_id) DO UPDATE SET github_login = excluded.github_login, permission = excluded.permission, granted_at = datetime('now')`).run(g.repository_id, g.user_id, g.github_login);
        result.granted.push(g);
      } catch (err) { result.failed.push({ ...g, action: 'grant', error: message(err) }); }
    });
    if (result.failed.length) log.warn('staff access reconcile had failures', { failed: result.failed.map((f) => `${f.action} ${f.github_login} on ${f.full_name}: ${f.error}`) });
    return result;
  };

  // One reconcile at a time: two overlapping runs would both try the same grants.
  let chain: Promise<unknown> = Promise.resolve();
  const reconcile = (scope: Scope = {}): Promise<ReconcileResult> => {
    const run = chain.catch(() => {}).then(() => reconcileNow(scope));
    chain = run;
    return run;
  };

  /** For the Connectors panel: what this staff member's linked account reads, or null for a student. */
  const summaryFor = (userId: number): StaffAccess | null => {
    const u = db.prepare('SELECT u.id, u.email, u.affiliation, u.staff_role, ga.org_role FROM users u LEFT JOIN github_accounts ga ON ga.user_id = u.id WHERE u.id = ?').get(userId) as (UserRow & { org_role: string | null }) | undefined;
    if (!u) return null;
    const { role, institute } = staffRoleOf(db, u, opts);
    if (role === 'student') return null;
    const repositories = (db.prepare('SELECT COUNT(*) AS c FROM github_repository_readers r JOIN github_repositories g ON g.id = r.repository_id WHERE r.user_id = ? AND g.archived = 0').get(userId) as { c: number }).c;
    return { role, institute, repositories, orgOwner: u.org_role === 'admin' };
  };

  return { desired, recorded, plan, reconcile, summaryFor };
}
