import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Db } from '../../db/index.ts';
import { sha256 } from '../../db/tokens.ts';
import type { Actor } from '../../auth/actor.ts';
import type { AttemptContext, AttemptRegistry } from '../../chat/attempts.ts';
import type { Connector, ConnectorAccount, ConnectorStatus, TurnContribution } from '../types.ts';
import type { McpHttpServer } from '../../mcp/server.ts';
import { GithubApi, loadGithubConfig } from './api.ts';
import { RepoError, repositoriesService } from './repositories.ts';
import { staffAccessService } from './staff-access.ts';
import { prepareCheckout, syncCheckout } from './git.ts';
import { githubInstructions, githubToolServer } from './tools.ts';
import { logger } from '../../util/log.ts';

const log = logger('github');
const STATE_TTL_MS = 10 * 60 * 1000;

export type GithubConnector = ReturnType<typeof createGithubConnector>;

/**
 * GitHub as the first connector. Identity comes from a one-shot OAuth code
 * exchange (the user token is dropped after /user and the membership
 * activation); every organisation action uses short-lived installation
 * tokens; a chat bound to a repository works in a server-side checkout that
 * is committed and pushed after each turn. The sandbox never sees a token:
 * the model's repository tools run here, behind the relay, as an MCP server.
 */
export function createGithubConnector(opts: {
  db: Db; dataDir: string; adminEmails: Set<string>; env?: NodeJS.ProcessEnv;
  /** Institute codes from institutes.yaml, so a TA's rank is read as the actor derivation reads it; absent, any affiliation counts. */
  knownInstitutes?: Set<string>;
  changed?: (userId: number, chatId?: number) => void;
  /** Whether a chat has a turn running (deletion waits for it). */
  isChatBusy?: (chatId: number) => boolean;
  /** Running turns, so the tool server can act for the calling student. Optional for identity-only use. */
  attempts?: AttemptRegistry;
}) {
  const { db, dataDir } = opts;
  const api = new GithubApi(loadGithubConfig(opts.env ?? process.env));
  const staffAccess = staffAccessService(db, api, { adminEmails: opts.adminEmails, knownInstitutes: opts.knownInstitutes ?? null });
  // A new repository gets its graders at once; the student never waits on that, and a failure is retried at the next reconcile.
  const repos = repositoriesService(db, api, { changed: opts.changed, isChatBusy: opts.isChatBusy, afterCreate: (repositoryId) => staffAccess.reconcile({ repositoryId }) });
  const checkoutsDir = path.join(dataDir, 'github-workspaces');
  const checkoutDir = (chatId: number, repoId: number) => path.join(checkoutsDir, `chat-${chatId}-repo-${repoId}`);

  const accountRow = (userId: number) =>
    db.prepare(`SELECT user_id, github_user_id, github_login, github_avatar_url, org_membership_state, org_role, linked_at, checked_at, last_error FROM github_accounts WHERE user_id = ?`).get(userId) as any;
  const toAccount = (row: any): ConnectorAccount | null => row ? ({
    connector: 'github', externalId: String(row.github_user_id), handle: row.github_login, avatarUrl: row.github_avatar_url ?? null,
    state: row.org_membership_state, linkedAt: row.linked_at, checkedAt: row.checked_at ?? null, lastError: row.last_error ?? null,
    staffAccess: staffAccess.summaryFor(row.user_id),
  }) : null;
  const shouldBeOwner = (userId: number) => {
    const u = db.prepare('SELECT email FROM users WHERE id = ?').get(userId) as { email: string } | undefined;
    const email = u?.email.toLowerCase();
    return Boolean(email && opts.adminEmails.has(email) && api.config.ownerEmails.has(email));
  };

  // One git operation at a time per checkout: a mid-turn push and the after-turn sync must not interleave.
  const locks = new Map<number, Promise<unknown>>();
  const withCheckout = async <T>(chatId: number, fn: () => Promise<T>): Promise<T> => {
    const previous = locks.get(chatId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(fn);
    locks.set(chatId, next);
    try { return await next; } finally { if (locks.get(chatId) === next) locks.delete(chatId); }
  };
  const tokenFor = (githubRepoId: number) => async () => (api.configuration().installation ? api.installationToken([githubRepoId]) : undefined);

  /** Delete the checkouts of a repository (after it was deleted on GitHub); a chat mid-turn keeps its mount until the turn ends. */
  const removeCheckouts = (repoId: number, o: { exceptChatId?: number } = {}) => {
    let entries: string[] = [];
    try { entries = fs.readdirSync(checkoutsDir); } catch { return; }
    for (const name of entries) {
      const m = /^chat-(\d+)-repo-(\d+)$/.exec(name);
      if (!m || Number(m[2]) !== repoId || Number(m[1]) === o.exceptChatId) continue;
      fs.rmSync(path.join(checkoutsDir, name), { recursive: true, force: true });
    }
  };

  /** Commit and push a chat's checkout now (repository_push and pull requests). */
  const push = (attempt: AttemptContext, message?: string) => withCheckout(attempt.chatId, async () => {
    const repo = repos.forChat(attempt.chatId, attempt.actor.id);
    if (!repo) throw new RepoError(409, 'This chat is not bound to a repository.');
    const dir = checkoutDir(attempt.chatId, repo.id);
    if (!fs.existsSync(path.join(dir, '.git'))) throw new RepoError(409, 'The repository checkout is not ready in this chat yet.');
    try {
      const sha = await syncCheckout(dir, attempt.chatId, repo.branch_name, tokenFor(repo.github_repo_id), message);
      repos.recordSync(attempt.chatId, sha, null);
      opts.changed?.(attempt.actor.id, attempt.chatId);
      return { sha, full_name: repo.full_name, html_url: repo.html_url, branch: repo.branch_name, repo };
    } catch (err) {
      const detail = String((err as Error).message).slice(0, 500);
      repos.recordSync(attempt.chatId, null, detail);
      opts.changed?.(attempt.actor.id, attempt.chatId);
      throw new RepoError(502, `Could not push to ${repo.full_name}: ${detail}`);
    }
  });

  const openPullRequest = async (attempt: AttemptContext, input: { title: string; body?: string }) => {
    const pushed = await push(attempt);
    const pr = await api.openPullRequest(pushed.repo.name, { title: input.title, body: input.body, head: pushed.branch, base: pushed.repo.default_branch }, await tokenFor(pushed.repo.github_repo_id)());
    return { ...pr, pushed: pushed.sha, full_name: pushed.full_name };
  };

  const tools: McpHttpServer | null = opts.attempts
    ? githubToolServer({ attempts: opts.attempts, repos, account: accountRow, reposPerStudent: api.config.reposPerStudent, push, openPullRequest, removeCheckouts })
    : null;

  const connector: Connector & { api: GithubApi; repos: ReturnType<typeof repositoriesService>; staffAccess: typeof staffAccess; tools: McpHttpServer | null; removeCheckouts: typeof removeCheckouts } = {
    id: 'github',
    label: 'GitHub',
    api,
    repos,
    staffAccess,
    tools,
    removeCheckouts,

    status(): ConnectorStatus {
      const c = api.configuration();
      return { id: 'github', label: 'GitHub', configured: c.oauth, detail: c.installation ? `Organisation ${c.org}` : c.oauth ? 'Identity only: the GitHub App installation is not configured' : 'Not configured' };
    },

    accountFor: (userId) => toAccount(accountRow(userId)),

    connectUrl(actor: Actor, callbackUrl: string) {
      const state = crypto.randomBytes(32).toString('base64url');
      const now = Date.now();
      db.prepare('DELETE FROM github_oauth_states WHERE expires_at < ? OR user_id = ?').run(now, actor.id);
      db.prepare('INSERT INTO github_oauth_states (state_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)').run(sha256(state), actor.id, now + STATE_TTL_MS, now);
      return api.authorizationUrl(state, callbackUrl);
    },

    async handleCallback(query, callbackUrl) {
      const state = String(query.state ?? '');
      const code = String(query.code ?? '');
      if (!state || !code) return 'cancelled';
      const row = db.prepare('SELECT user_id, expires_at FROM github_oauth_states WHERE state_hash = ?').get(sha256(state)) as { user_id: number; expires_at: number } | undefined;
      if (!row || row.expires_at < Date.now()) return 'expired';
      // Consume before contacting GitHub so a callback can never be replayed.
      db.prepare('DELETE FROM github_oauth_states WHERE state_hash = ?').run(sha256(state));
      try {
        const userToken = await api.exchangeCode(code, callbackUrl);
        const ghUser = await api.currentUser(userToken);
        const already = db.prepare('SELECT user_id FROM github_accounts WHERE github_user_id = ? AND user_id != ?').get(ghUser.id, row.user_id);
        if (already) return 'already-linked';
        let membershipState = 'pending';
        let orgRole: string | null = null;
        let lastError: string | null = null;
        if (api.configuration().installation) {
          try {
            const enrollment = await api.enrollUser({ githubUserId: ghUser.id, login: ghUser.login, userToken, organizationRole: shouldBeOwner(row.user_id) ? 'admin' : 'direct_member' });
            membershipState = enrollment.state;
            orgRole = enrollment.role;
          } catch (err) {
            lastError = String((err as Error).message).slice(0, 500);
            log.error('enrollment failed', { userId: row.user_id, error: lastError });
          }
        }
        db.prepare(`INSERT INTO github_accounts (user_id, github_user_id, github_login, github_avatar_url, org_membership_state, org_role, linked_at, checked_at, last_error)
          VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'), ?)
          ON CONFLICT(user_id) DO UPDATE SET github_user_id = excluded.github_user_id, github_login = excluded.github_login, github_avatar_url = excluded.github_avatar_url,
            org_membership_state = excluded.org_membership_state, org_role = excluded.org_role, linked_at = datetime('now'), checked_at = datetime('now'), last_error = excluded.last_error`)
          .run(row.user_id, ghUser.id, ghUser.login, ghUser.avatar_url ?? null, membershipState, orgRole, lastError);
        db.prepare('UPDATE users SET github = ? WHERE id = ?').run(`https://github.com/${ghUser.login}`, row.user_id);
        opts.changed?.(row.user_id);
        // A grader's read access to student repositories follows in the background: one call per repository, and the redirect should not wait for it.
        void staffAccess.reconcile({ userId: row.user_id }).then(() => opts.changed?.(row.user_id)).catch((err) => log.warn('staff access after link failed', { userId: row.user_id, error: String((err as Error).message) }));
        return lastError ? 'linked-pending' : membershipState === 'active' ? 'connected' : 'pending';
      } catch (err) {
        log.error('oauth callback failed', { error: String((err as Error).message) });
        return 'error';
      }
    },

    async refresh(userId) {
      const account = accountRow(userId);
      if (!account) return null;
      try {
        let membership = await api.membership(account.github_login);
        if (shouldBeOwner(userId) && membership?.state === 'active' && membership.role !== 'admin') membership = await api.setMembershipRole(account.github_login, 'admin');
        db.prepare(`UPDATE github_accounts SET org_membership_state = ?, org_role = ?, checked_at = datetime('now'), last_error = NULL WHERE user_id = ?`).run(membership?.state ?? 'pending', membership?.role ?? null, userId);
      } catch (err) {
        db.prepare('UPDATE github_accounts SET last_error = ? WHERE user_id = ?').run(String((err as Error).message).slice(0, 500), userId);
      }
      // "Check membership" is also how a grader picks up repositories they are missing, so this one waits for the grants.
      try { await staffAccess.reconcile({ userId }); }
      catch (err) { log.warn('staff access refresh failed', { userId, error: String((err as Error).message) }); }
      opts.changed?.(userId);
      return toAccount(accountRow(userId));
    },

    async disconnect(userId) {
      db.prepare('DELETE FROM github_accounts WHERE user_id = ?').run(userId);
      db.prepare('UPDATE users SET github = NULL WHERE id = ?').run(userId);
      opts.changed?.(userId);
      // With the account gone nothing is desired any more, so this takes back every read grant under the login it was made for.
      try { await staffAccess.reconcile({ userId }); }
      catch (err) { log.warn('staff access revoke after unlink failed', { userId, error: String((err as Error).message) }); }
    },

    /**
     * A submission may name a commit the student pushed from their own machine,
     * which the checkout and the after-turn sync never saw. Ask GitHub whether
     * it exists before recording it as the graded reference, so a mistyped SHA
     * is refused now rather than discovered at grading time.
     */
    async verifyCommit({ fullName, commitSha }) {
      if (!api.configuration().installation) return 'unavailable';
      const repo = db.prepare('SELECT github_repo_id, owner, name FROM github_repositories WHERE full_name = ? COLLATE NOCASE AND archived = 0')
        .get(fullName) as { github_repo_id: number; owner: string; name: string } | undefined;
      if (!repo) return 'missing';
      try {
        await api.request(`/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/commits/${encodeURIComponent(commitSha)}`, { token: await api.installationToken([repo.github_repo_id]) });
        return 'found';
      } catch (err) {
        const status = (err as { status?: number }).status;
        if (status === 404 || status === 422) return 'missing';
        log.warn('commit verification failed', { fullName, error: (err as Error).message });
        return 'unavailable';
      }
    },

    /**
     * Two things per turn: the repository tools (whenever the student has an
     * active linked account and the chat is a private one), and, when the chat
     * is bound, the checkout as the workspace plus the after-turn sync.
     */
    workspaceDir(actor, chatId) {
      if (!api.configuration().installation) return null;
      const account = accountRow(actor.id);
      if (!account || account.org_membership_state !== 'active' || !repos.eligibleChat(actor.id, chatId)) return null;
      const repo = repos.forChat(chatId, actor.id);
      if (!repo) return null;
      const dir = checkoutDir(chatId, repo.id);
      return fs.existsSync(dir) ? dir : null;
    },

    async prepareTurn({ actor, chatId, relay }): Promise<TurnContribution | null> {
      if (!api.configuration().installation) return null;
      const account = accountRow(actor.id);
      if (!account || account.org_membership_state !== 'active' || !repos.eligibleChat(actor.id, chatId)) return null;
      const repo = repos.forChat(chatId, actor.id);
      const contribution: TurnContribution = {
        mcpServers: tools ? { github: { url: `${relay.baseUrl.replace(/\/+$/, '')}/mcp/${tools.name}`, headers: { Authorization: `Bearer ${relay.token}` } } } : {},
        instructions: githubInstructions({ login: account.github_login, repo: repo ? { full_name: repo.full_name, branch_name: repo.branch_name, default_branch: repo.default_branch } : null }),
      };
      if (!repo) return contribution;
      const dir = await withCheckout(chatId, () => prepareCheckout(checkoutsDir, chatId, { id: repo.id, githubRepoId: repo.github_repo_id, cloneUrl: repo.clone_url, defaultBranch: repo.default_branch, branchName: repo.branch_name }, tokenFor(repo.github_repo_id)));
      return {
        ...contribution,
        workspaceDir: dir,
        afterTurn: () => withCheckout(chatId, async () => {
          // The binding may have changed during the turn (a tool switched or deleted the repository).
          const stillExists = Boolean(db.prepare('SELECT 1 FROM github_repositories WHERE id = ? AND archived = 0').get(repo.id));
          if (!stillExists) {
            fs.rmSync(dir, { recursive: true, force: true });
            return { notice: `${repo.full_name} was deleted; this chat is back on its own workspace.` };
          }
          const stillBound = repos.forChat(chatId, actor.id)?.id === repo.id;
          try {
            const sha = await syncCheckout(dir, chatId, repo.branch_name, tokenFor(repo.github_repo_id));
            if (stillBound) repos.recordSync(chatId, sha, null);
            opts.changed?.(actor.id, chatId);
            return sha ? { notice: `Pushed changes to ${repo.full_name}@${repo.branch_name} (${sha.slice(0, 7)}).` } : undefined;
          } catch (err) {
            const message = String((err as Error).message).slice(0, 500);
            if (stillBound) repos.recordSync(chatId, null, message);
            opts.changed?.(actor.id, chatId);
            return { notice: `Could not push to ${repo.full_name}: ${message}` };
          }
        }),
      };
    },
  };
  return connector;
}
