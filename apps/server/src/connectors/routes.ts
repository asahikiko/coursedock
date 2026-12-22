import { Hono } from 'hono';
import { z } from 'zod';
import type { AppDeps } from '../deps.ts';
import { requireAuth, requireRole, resolveActor, type AuthEnv } from '../auth/middleware.ts';
import { authorize } from '../policy/authorize.ts';
import { adminIdsOf, threadResource } from '../chat/threads.ts';
import { familyRoot, familyRunning } from '../chat/branches.ts';
import { RepoError, repositorySlug } from './github/repositories.ts';
import type { GithubConnector } from './github/connector.ts';

const callbackUrlFor = (c: any, id: string) => {
  const url = new URL(c.req.url);
  const proto = c.req.header('x-forwarded-proto') ?? url.protocol.replace(':', '');
  const host = c.req.header('x-forwarded-host') ?? c.req.header('host') ?? url.host;
  return `${proto}://${host}/api/connectors/${id}/callback`;
};

const repoError = (c: any, err: unknown) =>
  err instanceof RepoError ? c.json({ error: 'repository', message: err.message }, err.status as 400) : c.json({ error: 'github', message: String((err as Error)?.message ?? err) }, 502);

export function connectorRoutes(deps: AppDeps) {
  const app = new Hono<AuthEnv>();

  app.get('/', requireAuth(deps), (c) => {
    const actor = c.get('actor');
    return c.json({ connectors: deps.connectors.list().map((k) => ({ ...k.status(), account: k.accountFor(actor.id) })) });
  });

  // Browser navigation: starts the provider's OAuth flow.
  app.get('/:id/connect', (c) => {
    const actor = resolveActor(c, deps);
    if (!actor) return c.redirect('/login');
    const k = deps.connectors.get(c.req.param('id'));
    if (!k || !k.status().configured) return c.text('This connector is not configured.', 503);
    try { return c.redirect(k.connectUrl(actor, callbackUrlFor(c, k.id))); } catch (err) { return c.text(String((err as Error).message), 503); }
  });

  app.get('/:id/callback', async (c) => {
    const k = deps.connectors.get(c.req.param('id'));
    if (!k) return c.text('Unknown connector', 404);
    const result = await k.handleCallback(c.req.query(), callbackUrlFor(c, k.id));
    return c.redirect(`/settings?connector=${k.id}&result=${encodeURIComponent(result)}`);
  });

  app.post('/:id/refresh', requireAuth(deps), async (c) => {
    const k = deps.connectors.get(c.req.param('id'));
    if (!k) return c.json({ error: 'not_found', message: 'Unknown connector' }, 404);
    const account = await k.refresh(c.get('actor').id);
    if (!account) return c.json({ error: 'not_linked', message: 'Connect the account first.' }, 404);
    return c.json({ account });
  });

  app.post('/:id/disconnect', requireAuth(deps), async (c) => {
    const k = deps.connectors.get(c.req.param('id'));
    if (!k) return c.json({ error: 'not_found', message: 'Unknown connector' }, 404);
    await k.disconnect(c.get('actor').id);
    return c.json({ ok: true });
  });

  // GitHub-specific: the student's repository inventory and creation.
  const gh = () => deps.connectors.get('github') as GithubConnector | null;
  app.get('/github/repositories', requireAuth(deps), (c) => {
    const k = gh();
    if (!k) return c.json({ error: 'not_found', message: 'GitHub is not enabled' }, 404);
    return c.json({ repositories: k.repos.list(c.get('actor').id) });
  });
  app.post('/github/repositories', requireAuth(deps), async (c) => {
    const k = gh();
    if (!k) return c.json({ error: 'not_found', message: 'GitHub is not enabled' }, 404);
    const body = z.object({ name: z.string().min(1).max(100), kind: z.enum(['project', 'homework']).optional() }).safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'bad_request', message: 'Enter a repository name.' }, 400);
    try { return c.json({ repository: await k.repos.create(c.get('actor').id, body.data) }, 201); } catch (err) { return repoError(c, err); }
  });
  // Students delete only repositories they created; the browser confirms first. Checkouts of unbound chats go with it.
  app.delete('/github/repositories/:rid', requireAuth(deps), async (c) => {
    const k = gh();
    if (!k) return c.json({ error: 'not_found', message: 'GitHub is not enabled' }, 404);
    const rid = Number(c.req.param('rid'));
    if (!Number.isSafeInteger(rid)) return c.json({ error: 'not_found', message: 'Repository not found.' }, 404);
    try {
      const result = await k.repos.remove(c.get('actor').id, rid);
      k.removeCheckouts(rid);
      return c.json({ ok: true, ...result });
    } catch (err) { return repoError(c, err); }
  });

  // Admin plane: every linked account, every repository, create and assign.
  app.get('/github/admin', requireRole(deps, ['admin']), (c) => {
    const k = gh();
    if (!k) return c.json({ error: 'not_found', message: 'GitHub is not enabled' }, 404);
    const accounts = deps.db.prepare(`SELECT u.email, ga.github_login, ga.org_membership_state, ga.org_role, ga.linked_at, ga.checked_at, ga.last_error FROM users u LEFT JOIN github_accounts ga ON ga.user_id = u.id WHERE u.disabled = 0 ORDER BY u.email`).all();
    const repositories = deps.db.prepare(`SELECT r.id, r.full_name, r.html_url, r.visibility, r.kind, r.default_branch, r.created_at, GROUP_CONCAT(u.email, ', ') AS assigned_emails
      FROM github_repositories r LEFT JOIN github_repository_users ru ON ru.repository_id = r.id LEFT JOIN users u ON u.id = ru.user_id WHERE r.archived = 0 GROUP BY r.id ORDER BY r.created_at DESC, r.id DESC`).all();
    return c.json({ configuration: k.api.configuration(), accounts, repositories });
  });

  const usersFor = (emails: string[]) => {
    const users: any[] = []; const unavailable: string[] = [];
    for (const raw of [...new Set(emails.map((e) => e.trim().toLowerCase()).filter(Boolean))]) {
      const user = deps.db.prepare(`SELECT u.id, u.email, ga.github_login, ga.org_membership_state FROM users u LEFT JOIN github_accounts ga ON ga.user_id = u.id WHERE u.email = ?`).get(raw) as any;
      if (!user?.github_login || user.org_membership_state !== 'active') unavailable.push(raw); else users.push(user);
    }
    return { users, unavailable };
  };
  const assign = async (k: GithubConnector, repository: any, users: any[], permission: string) => {
    const assigned: string[] = []; const failed: string[] = [];
    for (const user of users) {
      try {
        await k.api.setCollaborator(repository.name, user.github_login, permission);
        deps.db.prepare(`INSERT INTO github_repository_users (repository_id, user_id, permission) VALUES (?, ?, ?) ON CONFLICT(repository_id, user_id) DO UPDATE SET permission = excluded.permission`).run(repository.id, user.id, permission);
        assigned.push(user.email);
      } catch { failed.push(user.email); }
    }
    return { assigned, failed };
  };

  app.post('/github/admin/repositories', requireRole(deps, ['admin']), async (c) => {
    const k = gh();
    if (!k) return c.json({ error: 'not_found', message: 'GitHub is not enabled' }, 404);
    const body = z.object({ name: z.string().min(1), emails: z.array(z.string()).min(1), kind: z.enum(['project', 'homework']).optional(), description: z.string().max(300).optional() }).safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'bad_request', message: 'name and emails are required' }, 400);
    const requested = repositorySlug(body.data.name);
    if (!requested) return c.json({ error: 'bad_request', message: 'Enter a repository name.' }, 400);
    const { users, unavailable } = usersFor(body.data.emails);
    if (!users.length) return c.json({ error: 'no_users', message: 'Choose at least one student with an active linked GitHub account.', unavailable }, 400);
    const kind = body.data.kind ?? 'project';
    const prefix = repositorySlug(k.api.config.repoPrefix) || 'coursedock';
    const name = (requested.startsWith(`${prefix}-`) ? requested : `${prefix}-${requested}`).slice(0, 100);
    try {
      const remote = await k.api.createOrganizationRepository({ name, description: body.data.description ?? `CourseDock ${kind} repository`, isPrivate: true });
      const info = deps.db.prepare(`INSERT INTO github_repositories (github_repo_id, owner, name, full_name, html_url, clone_url, visibility, kind, default_branch, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(remote.id, remote.owner.login, remote.name, remote.full_name, remote.html_url, remote.clone_url, remote.visibility ?? 'private', kind, remote.default_branch ?? 'main', c.get('actor').id);
      const repository = { id: Number(info.lastInsertRowid), name: remote.name, full_name: remote.full_name };
      const result = await assign(k, repository, users, 'maintain');
      await k.staffAccess.reconcile({ repositoryId: repository.id });
      return c.json({ id: repository.id, full_name: repository.full_name, html_url: remote.html_url, ...result, unavailable }, 201);
    } catch (err: any) {
      return c.json({ error: 'github', message: err?.status === 422 ? 'That repository name is already in use.' : 'GitHub could not create the repository.' }, err?.status === 422 ? 409 : 502);
    }
  });

  app.post('/github/admin/repositories/:rid/assign', requireRole(deps, ['admin']), async (c) => {
    const k = gh();
    if (!k) return c.json({ error: 'not_found', message: 'GitHub is not enabled' }, 404);
    const repository = deps.db.prepare('SELECT * FROM github_repositories WHERE id = ? AND archived = 0').get(Number(c.req.param('rid'))) as any;
    if (!repository) return c.json({ error: 'not_found', message: 'Repository not found.' }, 404);
    const body = z.object({ emails: z.array(z.string()).min(1), permission: z.enum(['pull', 'push', 'maintain']).optional() }).safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'bad_request', message: 'emails are required' }, 400);
    const { users, unavailable } = usersFor(body.data.emails);
    const result = await assign(k, repository, users, body.data.permission ?? 'maintain');
    // The students decide which institute's TAs read the repository, so their graders follow.
    await k.staffAccess.reconcile({ repositoryId: repository.id });
    return c.json({ ...result, unavailable });
  });

  app.delete('/github/admin/repositories/:rid', requireRole(deps, ['admin']), async (c) => {
    const k = gh();
    if (!k) return c.json({ error: 'not_found', message: 'GitHub is not enabled' }, 404);
    const rid = Number(c.req.param('rid'));
    if (!Number.isSafeInteger(rid)) return c.json({ error: 'not_found', message: 'Repository not found.' }, 404);
    try {
      const result = await k.repos.remove(c.get('actor').id, rid, { asAdmin: true });
      k.removeCheckouts(rid);
      return c.json({ ok: true, ...result });
    } catch (err) { return repoError(c, err); }
  });

  app.delete('/github/admin/repositories/:rid/assignments/:email', requireRole(deps, ['admin']), async (c) => {
    const k = gh();
    if (!k) return c.json({ error: 'not_found', message: 'GitHub is not enabled' }, 404);
    const repository = deps.db.prepare('SELECT * FROM github_repositories WHERE id = ? AND archived = 0').get(Number(c.req.param('rid'))) as any;
    const user = deps.db.prepare(`SELECT u.id, ga.github_login FROM users u JOIN github_accounts ga ON ga.user_id = u.id WHERE u.email = ?`).get(c.req.param('email').toLowerCase()) as any;
    if (!repository || !user) return c.json({ error: 'not_found', message: 'Repository or linked user not found.' }, 404);
    try {
      await k.api.removeCollaborator(repository.name, user.github_login);
      deps.db.prepare('DELETE FROM github_repository_users WHERE repository_id = ? AND user_id = ?').run(repository.id, user.id);
      await k.staffAccess.reconcile({ repositoryId: repository.id });
      return c.json({ ok: true });
    } catch { return c.json({ error: 'github', message: 'GitHub could not remove this repository assignment.' }, 502); }
  });

  return app;
}

/** Per-thread repository binding, mounted under /api/threads/:id/repository. */
export function threadRepositoryRoutes(deps: AppDeps) {
  const app = new Hono<AuthEnv>();
  app.use('*', requireAuth(deps));
  const load = (c: any) => {
    const actor = c.get('actor');
    const id = Number(c.req.param('id'));
    const thread = Number.isInteger(id) ? deps.threads.get(id) : null;
    if (!thread || authorize(actor, 'thread.read', threadResource(deps, thread, actor, adminIdsOf(deps))) !== 'allow') return null;
    // A repository checkout replaces the chat's workspace and is bound per chat, so only a private chat can carry one.
    if (thread.visibility !== 'private') return null;
    // A branch works in its root's workspace, so the binding it sees and changes is the root's (docs/branches.md).
    return familyRoot(deps, thread);
  };
  app.get('/:id/repository', (c) => {
    const k = deps.connectors.get('github') as GithubConnector | null;
    const thread = load(c);
    if (!thread) return c.json({ error: 'not_found', message: 'Chat not found' }, 404);
    if (!k) return c.json({ repository: null, available: false });
    try { return c.json({ repository: k.repos.binding(thread.user_id, thread.id), available: true, busy: familyRunning(deps, thread) !== null }); } catch (err) { return repoError(c, err); }
  });
  const change = async (c: any) => {
    const k = deps.connectors.get('github') as GithubConnector | null;
    const thread = load(c);
    if (!thread) return c.json({ error: 'not_found', message: 'Chat not found' }, 404);
    if (!k) return c.json({ error: 'not_found', message: 'GitHub is not enabled' }, 404);
    if (familyRunning(deps, thread)) return c.json({ error: 'turn_in_progress', message: 'Wait for the current reply to finish before changing repository.' }, 409);
    const repoId = c.req.method === 'DELETE' ? null : Number((await c.req.json().catch(() => ({}))).repositoryId);
    try { return c.json({ repository: k.repos.bind(thread.user_id, thread.id, repoId) }); } catch (err) { return repoError(c, err); }
  };
  app.post('/:id/repository', change);
  app.delete('/:id/repository', change);
  return app;
}
