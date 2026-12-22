import type { Db } from '../../db/index.ts';
import type { GithubApi } from './api.ts';
import { logger } from '../../util/log.ts';

const log = logger('github-repos');

export const repositorySlug = (value: unknown) =>
  String(value ?? '').toLowerCase().trim().replace(/[^a-z0-9._-]+/g, '-').replace(/^[-._]+|[-._]+$/g, '').slice(0, 60);

export class RepoError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export type RepoRow = {
  id: number; github_repo_id: number; owner: string; name: string; full_name: string; html_url: string; clone_url: string;
  visibility: string; kind: string; default_branch: string; created_by: number | null; archived: number; created_at: string;
};
export type Binding = { id: number; full_name: string; html_url: string; branch_name: string; last_commit_sha: string | null; last_sync_at: string | null; last_error: string | null };

export type RepositoriesOptions = {
  /** Notify open tabs (account-scoped SSE) that repositories or a chat's binding changed. */
  changed?: (userId: number, chatId?: number) => void;
  /** Whether a chat has a turn running; deletion waits for those. */
  isChatBusy?: (chatId: number) => boolean;
  /** Runs once a repository exists and its student has access (the graders' read access, for one); a failure never fails the creation. */
  afterCreate?: (repositoryId: number) => Promise<unknown>;
};

/** Per-user repository inventory, entitlements, per-chat bindings and deletion. Ported from v1, deletion added. */
export function repositoriesService(db: Db, github: GithubApi, opts: RepositoriesOptions = {}) {
  const changed = opts.changed ?? (() => {});
  const isChatBusy = opts.isChatBusy ?? (() => false);
  const creating = new Map<number, Promise<unknown>>();

  type ListedRepo = { id: number; name: string; full_name: string; html_url: string; visibility: string; kind: string; default_branch: string; permission: string; created_at: string; /** Created by this student (so they may delete it). */ mine: boolean; bindings: Array<{ chat_id: number; branch_name: string; last_sync_at: string | null }> };
  const list = (userId: number): ListedRepo[] =>
    (db.prepare(`SELECT r.id, r.name, r.full_name, r.html_url, r.visibility, r.kind, r.default_branch, ru.permission, r.created_at, r.created_by
       FROM github_repositories r JOIN github_repository_users ru ON ru.repository_id = r.id
      WHERE ru.user_id = ? AND r.archived = 0 ORDER BY r.created_at DESC, r.id DESC`).all(userId) as Array<Omit<ListedRepo, 'bindings' | 'mine'> & { created_by: number | null }>)
      .map(({ created_by, ...repo }) => ({ ...repo, mine: created_by === userId, bindings: db.prepare(`SELECT cr.chat_id, cr.branch_name, cr.last_sync_at FROM chat_repositories cr JOIN chats c ON c.id = cr.chat_id WHERE cr.repository_id = ? AND c.user_id = ?`).all(repo.id, userId) as ListedRepo['bindings'] }));

  const assigned = (userId: number, repoId: number) =>
    (db.prepare(`SELECT r.* FROM github_repositories r JOIN github_repository_users ru ON ru.repository_id = r.id WHERE r.id = ? AND ru.user_id = ? AND r.archived = 0`).get(repoId, userId) as RepoRow | undefined) ?? null;

  /** Only a private chat owned by this user may carry a repository. */
  const eligibleChat = (userId: number, chatId: number) => {
    const chat = db.prepare(`SELECT id, user_id, group_id, is_public, announcement_id, assignment_id FROM chats WHERE id = ? AND user_id = ?`).get(chatId, userId) as any;
    if (!chat || chat.group_id || chat.is_public) return null;
    if (chat.announcement_id && !chat.assignment_id) return null;
    return chat;
  };
  const privateChat = (userId: number, chatId: number) => {
    const chat = eligibleChat(userId, chatId);
    if (!chat) throw new RepoError(404, 'A private chat owned by this account is required.');
    return chat;
  };

  const binding = (userId: number, chatId: number): Binding | null => {
    privateChat(userId, chatId);
    return (db.prepare(`SELECT r.id, r.full_name, r.html_url, cr.branch_name, cr.last_commit_sha, cr.last_sync_at, cr.last_error
       FROM chat_repositories cr JOIN github_repositories r ON r.id = cr.repository_id JOIN github_repository_users ru ON ru.repository_id = r.id
      WHERE cr.chat_id = ? AND ru.user_id = ? AND r.archived = 0`).get(chatId, userId) as Binding | undefined) ?? null;
  };

  const bind = (userId: number, chatId: number, repoId: number | null) => {
    privateChat(userId, chatId);
    if (repoId === null) {
      db.prepare('DELETE FROM chat_repositories WHERE chat_id = ?').run(chatId);
    } else {
      if (!Number.isSafeInteger(repoId) || !assigned(userId, repoId)) throw new RepoError(403, 'Repository not assigned to this account.');
      db.prepare(`INSERT INTO chat_repositories(chat_id, repository_id, branch_name) VALUES (?, ?, ?)
        ON CONFLICT(chat_id) DO UPDATE SET repository_id = excluded.repository_id, branch_name = excluded.branch_name,
        last_commit_sha = NULL, last_sync_at = NULL, last_error = NULL WHERE chat_repositories.repository_id != excluded.repository_id`)
        .run(chatId, repoId, `codex/user-${userId}/chat-${chatId}`);
    }
    changed(userId, chatId);
    return binding(userId, chatId);
  };

  /** The repository bound to a chat, with the chat branch, for the turn runner. */
  const forChat = (chatId: number, userId: number) =>
    (db.prepare(`SELECT r.*, cr.branch_name FROM chat_repositories cr JOIN github_repositories r ON r.id = cr.repository_id
       JOIN github_repository_users ru ON ru.repository_id = r.id WHERE cr.chat_id = ? AND ru.user_id = ? AND r.archived = 0`).get(chatId, userId) as (RepoRow & { branch_name: string }) | undefined) ?? null;

  const recordSync = (chatId: number, sha: string | null, error: string | null) =>
    db.prepare(`UPDATE chat_repositories SET last_commit_sha = COALESCE(?, last_commit_sha), last_sync_at = CASE WHEN ? IS NULL THEN datetime('now') ELSE last_sync_at END, last_error = ? WHERE chat_id = ?`).run(sha, error, error, chatId);

  const create = async (userId: number, input: { name: string; kind?: string }) => {
    const previous = creating.get(userId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(async () => {
      const account = db.prepare('SELECT * FROM github_accounts WHERE user_id = ?').get(userId) as any;
      if (!account) throw new RepoError(403, 'Connect your GitHub account first.');
      if (account.org_membership_state !== 'active') throw new RepoError(403, 'Your GitHub organization membership is not active yet.');
      const requested = repositorySlug(input.name);
      if (!requested) throw new RepoError(400, 'Enter a repository name.');
      const name = `${repositorySlug(github.config.repoPrefix) || 'coursedock'}-${repositorySlug(account.github_login)}-${requested}`.slice(0, 100).replace(/[-._]+$/g, '');
      const existing = db.prepare('SELECT * FROM github_repositories WHERE name = ? AND owner = ? AND created_by = ?').get(name, github.config.org, userId) as RepoRow | undefined;
      if (existing) {
        if (!assigned(userId, existing.id)) throw new RepoError(409, 'This repository is archived or no longer assigned to you.');
        await github.setCollaborator(existing.name, account.github_login, 'maintain');
        return { ...list(userId).find((r) => r.id === existing.id), reused: true };
      }
      const count = (db.prepare('SELECT COUNT(*) AS c FROM github_repository_users WHERE user_id = ?').get(userId) as { c: number }).c;
      if (count >= github.config.reposPerStudent) throw new RepoError(409, `The per-student repository limit is ${github.config.reposPerStudent}.`);
      const kind = input.kind === 'homework' ? 'homework' : 'project';
      let remote: any;
      try {
        remote = await github.createOrganizationRepository({ name, description: `CourseDock ${kind} repository for @${account.github_login}`, isPrivate: true });
      } catch (error: any) {
        throw new RepoError(error?.status === 422 ? 409 : 502, error?.status === 422 ? 'That repository name is already in use. Choose another name.' : 'GitHub could not create the repository.');
      }
      db.exec('BEGIN');
      let id: number;
      try {
        id = Number(db.prepare(`INSERT INTO github_repositories (github_repo_id, owner, name, full_name, html_url, clone_url, visibility, kind, default_branch, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(remote.id, remote.owner.login, remote.name, remote.full_name, remote.html_url, remote.clone_url, remote.visibility ?? 'private', kind, remote.default_branch ?? 'main', userId).lastInsertRowid);
        db.prepare('INSERT INTO github_repository_users(repository_id, user_id, permission) VALUES (?, ?, ?)').run(id, userId, 'maintain');
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      changed(userId);
      try { await github.setCollaborator(remote.name, account.github_login, 'maintain'); }
      catch { throw new RepoError(502, `Created ${remote.full_name}, but GitHub access setup failed. Retry the same name to finish setup.`); }
      if (opts.afterCreate) {
        try { await opts.afterCreate(id); }
        catch (err) { log.warn('after-create hook failed', { repositoryId: id, error: String((err as Error).message) }); }
      }
      return list(userId).find((r) => r.id === id);
    });
    creating.set(userId, next);
    try { return await next; } finally { if (creating.get(userId) === next) creating.delete(userId); }
  };

  /**
   * Delete a repository on GitHub and forget it here. Students may delete only
   * repositories they created themselves (admin-assigned ones stay with the
   * staff); admins may delete any. Every chat bound to it is unbound, so the
   * row itself goes (its name becomes free to create again); the caller removes
   * the checkouts. A chat that is answering blocks deletion unless it is the
   * chat performing it (`exceptChatId`), which the turn runner then restarts.
   */
  const remove = async (userId: number, repoId: number, options: { asAdmin?: boolean; exceptChatId?: number } = {}) => {
    const repo = options.asAdmin
      ? ((db.prepare('SELECT * FROM github_repositories WHERE id = ? AND archived = 0').get(repoId) as RepoRow | undefined) ?? null)
      : assigned(userId, repoId);
    if (!repo) throw new RepoError(404, 'Repository not found.');
    if (!options.asAdmin && repo.created_by !== userId) throw new RepoError(403, 'Only repositories you created yourself can be deleted here. Ask the course staff about assigned ones.');
    const bound = db.prepare('SELECT cr.chat_id, c.user_id FROM chat_repositories cr JOIN chats c ON c.id = cr.chat_id WHERE cr.repository_id = ?').all(repoId) as Array<{ chat_id: number; user_id: number }>;
    for (const b of bound) if (b.chat_id !== options.exceptChatId && isChatBusy(b.chat_id)) throw new RepoError(409, 'A chat using this repository is still answering. Wait for it to finish, then try again.');
    try {
      await github.deleteRepository(repo.name);
    } catch (error: any) {
      throw new RepoError(error?.status === 403 ? 403 : 502, error?.status === 403
        ? 'GitHub refused to delete the repository: the course GitHub App needs the "Administration: write" repository permission.'
        : 'GitHub could not delete the repository.');
    }
    db.exec('BEGIN');
    try {
      db.prepare('DELETE FROM chat_repositories WHERE repository_id = ?').run(repoId);
      db.prepare('DELETE FROM github_repository_users WHERE repository_id = ?').run(repoId);
      db.prepare('DELETE FROM github_repositories WHERE id = ?').run(repoId);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    const notified = new Set<number>();
    for (const b of bound) { changed(b.user_id, b.chat_id); notified.add(b.user_id); }
    if (!notified.has(userId)) changed(userId);
    return { id: repoId, full_name: repo.full_name, html_url: repo.html_url, unboundChats: bound.map((b) => b.chat_id) };
  };

  return { list, assigned, eligibleChat, privateChat, binding, bind, forChat, recordSync, create, remove };
}
