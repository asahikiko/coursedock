import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { openMemoryDatabase } from '../src/db/index.ts';
import { createGithubConnector } from '../src/connectors/github/connector.ts';
import { AttemptRegistry, type AttemptContext } from '../src/chat/attempts.ts';
import { RelayGrants } from '../src/relay/grants.ts';
import { startFakeGithub } from './fake-github.ts';

const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
let fake: Awaited<ReturnType<typeof startFakeGithub>>;
let dataDir: string;
const actor = (id: number) => ({ id, email: `u${id}@example.edu`, displayName: 'u', role: 'student' as const, institute: 'demo', instituteLabel: 'DEMO', enrollmentStatus: 'confirmed' as const, avatar: null });
const grants = new RelayGrants();

beforeAll(async () => { fake = await startFakeGithub(); dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'd8ghtools-')); });
afterAll(async () => { await fake.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });

function setup(opts: { busyChats?: Set<number>; github?: Awaited<ReturnType<typeof startFakeGithub>> } = {}) {
  const gh = opts.github ?? fake;
  const db = openMemoryDatabase();
  db.prepare("INSERT INTO users (email, password_hash, affiliation) VALUES ('u1@example.edu', 'x', 'demo')").run();
  db.prepare("INSERT INTO users (email, password_hash, affiliation) VALUES ('u2@example.edu', 'x', 'demo')").run();
  db.prepare("INSERT INTO github_accounts (user_id, github_user_id, github_login, org_membership_state) VALUES (1, 4242, 'octo', 'active')").run();
  const chat = Number(db.prepare("INSERT INTO chats (user_id, title) VALUES (1, 'c')").run().lastInsertRowid);
  const attempts = new AttemptRegistry();
  const changes: Array<[number, number | undefined]> = [];
  const connector = createGithubConnector({
    db, dataDir, adminEmails: new Set(), attempts,
    env: { GITHUB_ORG: 'test-org', GITHUB_APP_ID: '1', GITHUB_APP_PRIVATE_KEY: privateKey, GITHUB_CLIENT_ID: 'cid', GITHUB_CLIENT_SECRET: 'sec', GITHUB_API_ROOT: `http://127.0.0.1:${gh.port}`, GITHUB_OAUTH_ROOT: `http://127.0.0.1:${gh.port}`, GITHUB_REPOS_PER_STUDENT: '3' },
    changed: (u, c) => changes.push([u, c]),
    isChatBusy: (id) => opts.busyChats?.has(id) ?? false,
  });
  const grant = grants.issue({ attemptId: crypto.randomUUID(), userId: 1, providerId: 'fake', canonicalModel: 'm', upstreamModel: 'm', wire: 'chat', onUsage: () => {}, checkBudget: () => null });
  const restarts: string[] = [];
  const answers: Array<Record<string, string[]>> = [];
  const attempt: AttemptContext = {
    attemptId: grant.attemptId, actor: actor(1), chatId: chat, prompt: 'hello',
    askUser: async () => answers.shift() ?? {},
    requestRestart: (receipt) => { restarts.push(receipt); return true; },
  };
  attempts.register(attempt);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await connector.tools!.handle(new Request('http://relay/mcp/github', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) }), grant);
    const json: any = await res.json();
    return json.result as { isError: boolean; structuredContent?: any; content: Array<{ text: string }> };
  };
  return { db, chat, connector, attempt, restarts, answers, changes, call, grant };
}

describe('GitHub tools over the relay', () => {
  it('offers the tool server to a linked student even without a bound repository, and to nobody else', async () => {
    const { connector, chat, db } = setup();
    const relay = { baseUrl: 'http://relay:3100/', token: 'd8k_t' };
    const c = await connector.prepareTurn({ actor: actor(1), chatId: chat, relay });
    expect(c?.workspaceDir).toBeUndefined();
    expect(c?.mcpServers?.github).toEqual({ url: 'http://relay:3100/mcp/github', headers: { Authorization: 'Bearer d8k_t' } });
    expect(c?.instructions).toContain('not bound to a repository');
    const other = Number(db.prepare("INSERT INTO chats (user_id, title) VALUES (2, 'c')").run().lastInsertRowid);
    expect(await connector.prepareTurn({ actor: actor(2), chatId: other, relay })).toBeNull();
  });

  it('lists, creates and binds, asking the runner to restart the reply in the new checkout', async () => {
    const { chat, connector, restarts, call } = setup();
    const empty = await call('repository_list');
    expect(empty.structuredContent).toMatchObject({ github_account: { login: 'octo' }, current: null, repositories: [], limit: { used: 0, max: 3 } });
    const created = await call('repository_create', { name: 'Demo Project', kind: 'homework' });
    expect(created.isError).toBe(false);
    expect(created.structuredContent).toMatchObject({ ok: true, restarting: true, repository: { full_name: 'test-org/coursedock-octo-demo-project' } });
    expect(restarts[0]).toContain('Created the repository test-org/coursedock-octo-demo-project');
    expect(connector.repos.binding(1, chat)?.full_name).toBe('test-org/coursedock-octo-demo-project');
    const unbound = await call('repository_bind', { repository_id: null });
    expect(unbound.structuredContent).toMatchObject({ ok: true, restarting: true, current: null });
    expect(connector.repos.binding(1, chat)).toBeNull();
    const rebound = await call('repository_bind', { repository_id: created.structuredContent.repository.id });
    expect(rebound.structuredContent.restarting).toBe(true);
    expect(restarts).toHaveLength(3);
    const same = await call('repository_bind', { repository_id: created.structuredContent.repository.id });
    expect(same.structuredContent).toMatchObject({ ok: true, unchanged: true });
    expect(restarts).toHaveLength(3);
    const foreign = await call('repository_bind', { repository_id: 999 });
    expect(foreign.isError).toBe(true);
    expect(foreign.content[0]!.text).toMatch(/not assigned/);
  });

  it('deletes only after the student confirms in the browser, only their own repositories, and cleans up bindings and checkouts', async () => {
    const { db, chat, connector, restarts, answers, call } = setup();
    const created = (await call('repository_create', { name: 'scratch' })).structuredContent.repository;
    // An admin-assigned repository the student may use but not delete.
    db.prepare("INSERT INTO github_repositories (github_repo_id, owner, name, full_name, html_url, clone_url, created_by) VALUES (555, 'test-org', 'coursedock-assigned', 'test-org/coursedock-assigned', 'https://github.com/test-org/coursedock-assigned', 'https://github.com/test-org/coursedock-assigned.git', 2)").run();
    const assignedId = Number((db.prepare("SELECT id FROM github_repositories WHERE name = 'coursedock-assigned'").get() as any).id);
    db.prepare('INSERT INTO github_repository_users (repository_id, user_id) VALUES (?, 1)').run(assignedId);
    const refused = await call('repository_delete', { repository_id: assignedId });
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toMatch(/assigned by course staff/);

    answers.push({ confirm: ['Keep it'] });
    const kept = await call('repository_delete', { repository_id: created.id });
    expect(kept.structuredContent).toMatchObject({ ok: false, cancelled: true });
    expect(fake.calls.some((c) => c.method === 'DELETE' && c.path === `/repos/test-org/${created.full_name.split('/')[1]}`)).toBe(false);

    // Another chat of the same student also uses it; both chats' checkouts exist on disk.
    const otherChat = Number(db.prepare("INSERT INTO chats (user_id, title) VALUES (1, 'other')").run().lastInsertRowid);
    connector.repos.bind(1, otherChat, created.id);
    const checkouts = path.join(dataDir, 'github-workspaces');
    for (const c of [chat, otherChat]) fs.mkdirSync(path.join(checkouts, `chat-${c}-repo-${created.id}`), { recursive: true });
    answers.push({ confirm: ['Delete it'] });
    const before = restarts.length;
    const deleted = await call('repository_delete', { repository_id: created.id });
    expect(deleted.isError).toBe(false);
    expect(deleted.structuredContent).toMatchObject({ ok: true, deleted: created.full_name, unbound_chats: 2, this_chat_was_using_it: true, restarting: true });
    expect(restarts[before]).toContain('Deleted the repository');
    expect(fake.calls.some((c) => c.method === 'DELETE' && c.path === `/repos/test-org/${created.full_name.split('/')[1]}`)).toBe(true);
    const count = (sql: string, id: number) => Number((db.prepare(sql).get(id) as any).n);
    expect(count('SELECT COUNT(*) AS n FROM github_repositories WHERE id = ?', created.id)).toBe(0);
    expect(count('SELECT COUNT(*) AS n FROM chat_repositories WHERE repository_id = ?', created.id)).toBe(0);
    expect(fs.existsSync(path.join(checkouts, `chat-${otherChat}-repo-${created.id}`))).toBe(false);
    // The deleting chat keeps its mount until its segment ends; the after-turn hook removes it.
    expect(fs.existsSync(path.join(checkouts, `chat-${chat}-repo-${created.id}`))).toBe(true);
    connector.removeCheckouts(created.id);
    expect(fs.existsSync(path.join(checkouts, `chat-${chat}-repo-${created.id}`))).toBe(false);
    // The name is free again.
    const again = await call('repository_create', { name: 'scratch' });
    expect(again.structuredContent.repository.reused).toBe(false);
  });

  it('refuses to delete while another chat is answering, and explains a missing App permission', async () => {
    const busy = new Set<number>();
    const { db, connector, call } = setup({ busyChats: busy });
    const created = (await call('repository_create', { name: 'busy' })).structuredContent.repository;
    const otherChat = Number(db.prepare("INSERT INTO chats (user_id, title) VALUES (1, 'other')").run().lastInsertRowid);
    connector.repos.bind(1, otherChat, created.id);
    busy.add(otherChat);
    await expect(connector.repos.remove(1, created.id)).rejects.toMatchObject({ status: 409 });
    busy.delete(otherChat);
    const protectedRepo = (await call('repository_create', { name: 'protected-one' })).structuredContent.repository;
    await expect(connector.repos.remove(1, protectedRepo.id)).rejects.toMatchObject({ status: 403, message: expect.stringContaining('Administration') });
    expect(Number((db.prepare('SELECT COUNT(*) AS n FROM github_repositories WHERE id = ?').get(protectedRepo.id) as any).n)).toBe(1);
    // Admins may delete anything, including staff-assigned repositories.
    await expect(connector.repos.remove(2, created.id, { asAdmin: true })).resolves.toMatchObject({ full_name: created.full_name });
  });

  it('pushes the checkout mid-turn and opens a pull request against a fake that serves real git repositories', async () => {
    const reposDir = fs.mkdtempSync(path.join(os.tmpdir(), 'd8ghrepos-'));
    const github = await startFakeGithub({ org: 'test-org', reposDir });
    try {
      const { chat, connector, attempt, call } = setup({ github });
      const created = (await call('repository_create', { name: 'real' })).structuredContent.repository;
      expect(created.full_name).toBe('test-org/coursedock-octo-real');
      // The runner would now restart: the next prepareTurn clones the repository over smart HTTP.
      const contribution = await connector.prepareTurn({ actor: actor(1), chatId: chat, relay: { baseUrl: 'http://relay', token: 't' } });
      const dir = contribution!.workspaceDir!;
      expect(fs.readFileSync(path.join(dir, 'README.md'), 'utf8')).toContain('# coursedock-octo-real');
      expect(contribution!.instructions).toContain('codex/user-1/chat-');
      const nothing = await call('repository_push');
      expect(nothing.structuredContent).toMatchObject({ ok: true, pushed: false });
      fs.writeFileSync(path.join(dir, 'analysis.py'), 'print("hi")\n');
      const pushed = await call('repository_push', { message: 'Add analysis' });
      expect(pushed.structuredContent).toMatchObject({ ok: true, pushed: true, repository: created.full_name });
      const bare = path.join(reposDir, 'coursedock-octo-real.git');
      const branch = `codex/user-1/chat-${chat}`;
      expect(execFileSync('git', ['-C', bare, 'ls-tree', '--name-only', branch]).toString()).toContain('analysis.py');
      expect(execFileSync('git', ['-C', bare, 'log', '-1', '--format=%s', branch]).toString().trim()).toBe('Add analysis');
      expect(connector.repos.binding(1, chat)?.last_commit_sha).toBe(pushed.structuredContent.commit);
      fs.writeFileSync(path.join(dir, 'notes.md'), 'more\n');
      const pr = await call('pull_request_open', { title: 'Add analysis', body: 'From the AI TA' });
      expect(pr.structuredContent).toMatchObject({ ok: true, number: 1, already_open: false, url: `https://github.com/test-org/coursedock-octo-real/pull/1` });
      expect(execFileSync('git', ['-C', bare, 'ls-tree', '--name-only', branch]).toString()).toContain('notes.md');
      const again = await call('pull_request_open', { title: 'Add analysis' });
      expect(again.structuredContent).toMatchObject({ ok: true, number: 1, already_open: true });
      // The after-turn sync finds nothing new and reports nothing.
      expect(await contribution!.afterTurn!({ status: 'completed' })).toBeUndefined();
      expect(attempt.chatId).toBe(chat);
    } finally {
      await github.close();
      fs.rmSync(reposDir, { recursive: true, force: true });
    }
  });

  it('push and pull requests need a bound repository; the API returns an existing pull request instead of failing', async () => {
    const { connector, call } = setup();
    const push = await call('repository_push');
    expect(push.isError).toBe(true);
    expect(push.content[0]!.text).toMatch(/not bound/);
    const pr = await connector.api.openPullRequest('coursedock-octo-x', { title: 'Add analysis', head: 'codex/user-1/chat-1', base: 'main' });
    expect(pr).toMatchObject({ number: 1, existing: false });
    const again = await connector.api.openPullRequest('coursedock-octo-x', { title: 'Add analysis', head: 'codex/user-1/chat-1', base: 'main' });
    expect(again).toMatchObject({ number: 1, existing: true });
    await expect(connector.api.openPullRequest('coursedock-octo-x', { title: 'nothing to merge', head: 'codex/user-1/chat-2', base: 'main' })).rejects.toMatchObject({ status: 422 });
  });
});
