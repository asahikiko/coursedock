import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import type { AgentEvent } from '@coursedock/contracts';
import { openMemoryDatabase } from '../src/db/index.ts';
import { usersRepo } from '../src/db/users.ts';
import { tokensRepo } from '../src/db/tokens.ts';
import { threadsRepo } from '../src/db/threads.ts';
import { messagesRepo } from '../src/db/messages.ts';
import { usageRepo } from '../src/db/usage.ts';
import { courseInfoRepo } from '../src/db/course-info.ts';
import { libraryRepo } from '../src/db/library.ts';
import { announcementsRepo } from '../src/db/announcements.ts';
import { assignmentsRepo } from '../src/assignments/repo.ts';
import { groupsRepo } from '../src/db/groups.ts';
import { apiKeysRepo } from '../src/db/api-keys.ts';
import { scoresRepo } from '../src/grading/repo.ts';
import { AttemptRegistry } from '../src/chat/attempts.ts';
import { createAvatarStore } from '../src/profile/avatars.ts';
import { loadEnv } from '../src/env.ts';
import { loadCourseConfig, routesForActor } from '../src/config/load.ts';
import { RelayGrants } from '../src/relay/grants.ts';
import { TurnBroker } from '../src/chat/broker.ts';
import { EventBus } from '../src/events/bus.ts';
import { ConnectorRegistry } from '../src/connectors/index.ts';
import { createApp } from '../src/app.ts';
import { HARNESSES } from '../src/harness/index.ts';
import type { AgentHarness, TurnContext } from '../src/harness/types.ts';
import { workspaceDirFor } from '../src/sandbox/workspace.ts';
import { branchTitle } from '../src/chat/branches.ts';
import type { AppDeps } from '../src/deps.ts';

let dataDir: string;
const realCodex = HARNESSES.codex!;
beforeAll(() => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'd8branch-')); });
afterAll(() => { HARNESSES.codex = realCodex; fs.rmSync(dataDir, { recursive: true, force: true }); });

function makeApp() {
  const env = loadEnv({ DATA_DIR: dataDir, CONFIG_DIR: path.join(import.meta.dirname, 'fixtures/config-fake'), ADMIN_EMAILS: 'admin@example.com', SANDBOX_MODE: 'none', FAKE_API_KEY: 'k', RELAY_PORT: '3100', TURN_TIMEOUT_MS: '20000' });
  const config = loadCourseConfig(env.configDir, { FAKE_API_KEY: 'k' });
  const db = openMemoryDatabase();
  const deps: AppDeps = {
    env, config, db,
    users: usersRepo(db), tokens: tokensRepo(db), threads: threadsRepo(db), messages: messagesRepo(db), usage: usageRepo(db),
    courseInfo: courseInfoRepo(db), library: libraryRepo(db), announcements: announcementsRepo(db), assignments: assignmentsRepo(db), groups: groupsRepo(db), apiKeys: apiKeysRepo(db), scores: scoresRepo(db), avatars: createAvatarStore(dataDir),
    grants: new RelayGrants(), broker: new TurnBroker(), bus: new EventBus(), connectors: new ConnectorRegistry(), attempts: new AttemptRegistry(),
  };
  const { app, runner } = createApp(deps);
  const hash = bcrypt.hashSync('pass1234', 4);
  const user = (email: string) => {
    const id = deps.users.create({ email, passwordHash: hash, affiliation: 'demo' });
    const cookie = `tabot_token=${deps.tokens.issue(id)}`;
    const json = async (url: string, init: RequestInit = {}) => {
      const r = await app.request(url, { ...init, headers: { cookie, ...(init.body ? { 'content-type': 'application/json' } : {}), ...(init.headers ?? {}) } });
      return { status: r.status, body: await r.json().catch(() => ({})) as any };
    };
    const actor = { id, email, displayName: email.split('@')[0]!, role: 'student' as const, institute: 'demo', instituteLabel: 'DEMO', enrollmentStatus: 'confirmed' as const, avatar: null };
    return { id, actor, json, post: (url: string, body: unknown) => json(url, { method: 'POST', body: JSON.stringify(body) }), del: (url: string) => json(url, { method: 'DELETE' }) };
  };
  return { app, runner, deps, user };
}

/** A private chat with a short conversation; returns the thread and the ids of its assistant replies. */
async function conversation(deps: AppDeps, u: ReturnType<ReturnType<typeof makeApp>['user']>, title = 'Regression') {
  const thread = (await u.post('/api/threads', { title })).body.thread;
  deps.messages.insertUser(thread.id, u.id, 'q1');
  const a1 = deps.messages.insertNote(thread.id, 'The **first** answer, with `code`.');
  deps.messages.insertUser(thread.id, u.id, 'q2');
  const a2 = deps.messages.insertNote(thread.id, 'a2');
  deps.messages.insertUser(thread.id, u.id, 'q3');
  return { thread, a1, a2 };
}

const waitDone = (deps: AppDeps, attemptId: string) => new Promise<void>((resolve, reject) => {
  const started = Date.now();
  const t = setInterval(() => {
    if (deps.broker.isDone(attemptId)) { clearInterval(t); resolve(); }
    else if (Date.now() - started > 15_000) { clearInterval(t); reject(new Error('turn did not finish')); }
  }, 20);
});
const until = (check: () => boolean) => new Promise<void>((resolve, reject) => {
  const started = Date.now();
  const t = setInterval(() => {
    if (check()) { clearInterval(t); resolve(); }
    else if (Date.now() - started > 5_000) { clearInterval(t); reject(new Error('condition not met')); }
  }, 10);
});

describe('branch chats', () => {
  it('forks a chat at an AI reply: the conversation through that reply is inherited, the family stays one level deep', async () => {
    const { deps, user } = makeApp();
    const alice = user('alice@example.edu');
    const { thread: root, a1 } = await conversation(deps, alice);
    deps.threads.setLastRoute(root.id, 'fake-route', 'low');
    expect(root.permissions.branch).toBe(true);
    expect(root.branch).toBeNull();

    const created = await alice.post(`/api/threads/${root.id}/branches`, { messageId: a1 });
    expect(created.status).toBe(201);
    const branch = created.body.thread;
    expect(branch).toMatchObject({
      title: 'Branch: The first answer, with code.',
      visibility: 'private', branchCount: 0,
      branch: { rootId: root.id, rootTitle: 'Regression', inheritedCount: 2, inheritedFromTitle: 'Regression' },
      permissions: { branch: true, delete: true },
    });
    // Only the conversation through the branch point travels, flagged as inherited, in order and with its timestamps.
    const detail = await alice.json(`/api/threads/${branch.id}`);
    expect(detail.body.messages.map((m: any) => [m.role, m.content, m.inherited])).toEqual([['user', 'q1', true], ['assistant', 'The **first** answer, with `code`.', true]]);
    expect(detail.body.thread.lastRouteId).toBe('fake-route');
    expect(detail.body.thread.lastEffort).toBe('low');
    const original = await alice.json(`/api/threads/${root.id}`);
    expect(original.body.messages).toHaveLength(5);
    expect(original.body.messages.every((m: any) => m.inherited === false)).toBe(true);
    expect(original.body.thread.branchCount).toBe(1);
    // The sidebar lists both; the branch is a plain private chat with a parent.
    const ids = (await alice.json('/api/threads')).body.threads.map((t: any) => t.id);
    expect(ids).toEqual(expect.arrayContaining([root.id, branch.id]));

    // Branching a branch makes a sibling under the same root, inheriting from the branch it was taken from.
    const copiedA1 = detail.body.messages[1].id;
    const sibling = (await alice.post(`/api/threads/${branch.id}/branches`, { messageId: copiedA1, title: 'Another angle' })).body.thread;
    expect(sibling).toMatchObject({ title: 'Another angle', branch: { rootId: root.id, rootTitle: 'Regression', inheritedCount: 2, inheritedFromTitle: 'Branch: The first answer, with code.' } });
    expect((await alice.json(`/api/threads/${root.id}`)).body.thread.branchCount).toBe(2);
    expect(deps.threads.branchIds(root.id)).toEqual([branch.id, sibling.id]);
  });

  it('refuses branch points that are not a finished AI reply of this chat, and chats without an AI conversation', async () => {
    const { deps, user } = makeApp();
    const alice = user('alice@example.edu');
    const bob = user('bob@example.edu');
    const { thread: root, a1 } = await conversation(deps, alice);
    const userMessage = deps.messages.listForChat(root.id).find((m) => m.role === 'user')!.id;
    expect((await alice.post(`/api/threads/${root.id}/branches`, { messageId: userMessage })).status).toBe(400);
    expect((await alice.post(`/api/threads/${root.id}/branches`, {})).status).toBe(400);
    const other = await conversation(deps, alice, 'Other');
    expect((await alice.post(`/api/threads/${root.id}/branches`, { messageId: other.a1 })).status).toBe(404);
    const running = deps.messages.insertAssistantPlaceholder(root.id, 'attempt-x');
    expect((await alice.post(`/api/threads/${root.id}/branches`, { messageId: running })).status).toBe(409);
    // Someone else's private chat does not exist for the caller.
    expect((await bob.post(`/api/threads/${root.id}/branches`, { messageId: a1 })).status).toBe(404);
    // Discussions are conversations among people; they are not forked.
    const post = (await alice.post('/api/threads', { visibility: 'course', content: 'Anyone else stuck on PCA?' })).body.thread;
    expect(post.permissions.branch).toBe(false);
    const reply = deps.messages.insertNote(post.id, 'ai reply');
    const refused = await alice.post(`/api/threads/${post.id}/branches`, { messageId: reply });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe('not_branchable');
    // An announcement that takes replies for staff has no AI conversation to branch.
    const annId = Number(deps.db.prepare(`INSERT INTO announcements (user_id, title, content, ai_enabled) VALUES (?, 'Attendance', 'Reply here', 0)`).run(alice.id).lastInsertRowid);
    const annChat = Number(deps.db.prepare(`INSERT INTO chats (user_id, title, announcement_id, announcement_ai_enabled) VALUES (?, 'Attendance', ?, 0)`).run(alice.id, annId).lastInsertRowid);
    const opening = deps.messages.insertNote(annChat, 'Reply here');
    expect((await alice.json(`/api/threads/${annChat}`)).body.thread.permissions.branch).toBe(false);
    expect((await alice.post(`/api/threads/${annChat}/branches`, { messageId: opening })).status).toBe(400);
  });

  it('shares the root workspace with its branches, and deleting the root takes the branches along', async () => {
    const { deps, user } = makeApp();
    const alice = user('alice@example.edu');
    const { thread: root, a1 } = await conversation(deps, alice);
    const first = (await alice.post(`/api/threads/${root.id}/branches`, { messageId: a1 })).body.thread;
    const second = (await alice.post(`/api/threads/${root.id}/branches`, { messageId: a1 })).body.thread;
    const dir = workspaceDirFor(dataDir, root.id, alice.id);
    fs.writeFileSync(path.join(dir, 'notes.md'), 'shared');
    expect((await alice.json(`/api/threads/${second.id}/files`)).body.files.map((f: any) => f.path)).toEqual(['notes.md']);

    // A branch goes alone; the root and the folder stay.
    expect((await alice.del(`/api/threads/${first.id}`)).status).toBe(200);
    expect((await alice.json(`/api/threads/${root.id}`)).status).toBe(200);
    expect(fs.existsSync(path.join(dir, 'notes.md'))).toBe(true);
    expect((await alice.json(`/api/threads/${root.id}`)).body.thread.branchCount).toBe(1);

    // The root waits for an answering branch, then takes the rest of the family and the folder with it.
    deps.broker.create('attempt-b', second.id, alice.id, new AbortController());
    const busy = await alice.del(`/api/threads/${root.id}`);
    expect(busy.status).toBe(409);
    expect(busy.body.message).toContain('branch');
    deps.broker.end('attempt-b');
    expect((await alice.del(`/api/threads/${root.id}`)).status).toBe(200);
    expect((await alice.json(`/api/threads/${second.id}`)).status).toBe(404);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('lets the student delete files or empty the workspace, reports its size, and refuses while the family answers', async () => {
    const { deps, user } = makeApp();
    const alice = user('alice@example.edu');
    const bob = user('bob@example.edu');
    const { thread: root, a1 } = await conversation(deps, alice);
    const branch = (await alice.post(`/api/threads/${root.id}/branches`, { messageId: a1 })).body.thread;
    const dir = workspaceDirFor(dataDir, root.id, alice.id);
    fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'data/big.bin'), Buffer.alloc(4096));
    fs.writeFileSync(path.join(dir, 'notes.md'), 'keep me');
    fs.writeFileSync(path.join(dir, '.git/HEAD'), 'ref: refs/heads/main');
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), 'course instructions');
    // A pip install is where a full workspace's bytes usually hide: listed as one folder with its size, not walked.
    fs.mkdirSync(path.join(dir, '.venv/lib/torch'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.venv/lib/torch/big.so'), Buffer.alloc(65536));

    // The listing carries how full the folder is, against the configured limit.
    const listing = (await alice.json(`/api/threads/${branch.id}/files`)).body;
    expect(listing.files.map((f: any) => [f.path, f.kind])).toEqual([['.git', 'folder'], ['.venv', 'folder'], ['data/big.bin', undefined], ['notes.md', undefined]]);
    expect(listing.files.find((f: any) => f.path === '.venv').size).toBe(65536);
    expect(listing.bytes).toBeGreaterThanOrEqual(65536 + 4096 + 7);
    expect(listing.limitBytes).toBe(deps.env.SANDBOX_WORKSPACE_MAX_BYTES);

    // Paths that escape the folder or name the instruction files do not exist for the API; nothing is touched.
    for (const bad of ['../other', 'AGENTS.md', '', '/etc/passwd']) {
      expect((await alice.del(`/api/threads/${branch.id}/files?path=${encodeURIComponent(bad)}`)).status).toBe(404);
    }
    expect(fs.existsSync(path.join(dir, 'AGENTS.md'))).toBe(true);
    // A tool folder goes as one entry.
    expect((await alice.del(`/api/threads/${branch.id}/files?path=.venv`)).status).toBe(200);
    expect(fs.existsSync(path.join(dir, '.venv'))).toBe(false);
    // Someone else's chat is not there either.
    expect((await bob.del(`/api/threads/${branch.id}/files?path=notes.md`)).status).toBe(404);

    // Deleting from a branch acts on the shared folder, one entry at a time.
    const one = await alice.del(`/api/threads/${branch.id}/files?path=data%2Fbig.bin`);
    expect(one.status).toBe(200);
    expect(one.body).toMatchObject({ ok: true, removed: 1 });
    expect(fs.existsSync(path.join(dir, 'data/big.bin'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'notes.md'))).toBe(true);

    // While any member of the family answers, the folder is theirs.
    deps.broker.create('attempt-w', branch.id, alice.id, new AbortController());
    const busy = await alice.del(`/api/threads/${root.id}/files`);
    expect(busy.status).toBe(409);
    expect(busy.body.error).toBe('turn_in_progress');
    expect(fs.existsSync(path.join(dir, 'notes.md'))).toBe(true);
    deps.broker.end('attempt-w');

    // Emptying keeps only the instruction files, which the next turn rewrites anyway.
    const all = await alice.del(`/api/threads/${root.id}/files`);
    expect(all.status).toBe(200);
    expect(all.body).toMatchObject({ ok: true, removed: 3 }); // .git, data/ and notes.md
    expect(fs.readdirSync(dir).sort()).toEqual(['AGENTS.md']);
    expect((await alice.json(`/api/threads/${root.id}/files`)).body.files).toEqual([]);
  });

  it('lists, sizes and deletes in the repository checkout when a connector swaps one in, since that is what a turn measures', async () => {
    const { deps, user } = makeApp();
    const alice = user('alice@example.edu');
    const { thread: root, a1 } = await conversation(deps, alice);
    const branch = (await alice.post(`/api/threads/${root.id}/branches`, { messageId: a1 })).body.thread;
    const own = workspaceDirFor(dataDir, root.id, alice.id);
    fs.mkdirSync(own, { recursive: true });
    fs.writeFileSync(path.join(own, 'own.txt'), 'in the chat workspace');
    const checkout = path.join(dataDir, 'github-workspaces', `chat-${root.id}-repo-1`);
    fs.mkdirSync(path.join(checkout, '.venv'), { recursive: true });
    fs.writeFileSync(path.join(checkout, 'analysis.py'), 'print(1)');
    fs.writeFileSync(path.join(checkout, '.venv/big.so'), Buffer.alloc(8192));
    // A stub connector binding the root (and so its branches) to that checkout, like GitHub does for a bound chat.
    deps.connectors.register({
      id: 'stub', label: 'Stub', status: () => ({ id: 'stub', label: 'Stub', configured: true }), accountFor: () => null,
      connectUrl: () => '', handleCallback: async () => 'ok', refresh: async () => null, disconnect: () => {}, prepareTurn: async () => null,
      workspaceDir: (actor: { id: number }, chatId: number) => (actor.id === alice.id && chatId === root.id ? checkout : null),
    } as any);

    const listing = (await alice.json(`/api/threads/${branch.id}/files`)).body;
    expect(listing.repository).toBe(true);
    expect(listing.files.map((f: any) => f.path)).toEqual(['.venv', 'analysis.py']);
    expect(listing.bytes).toBe(8192 + 8);
    expect((await alice.json(`/api/threads/${branch.id}/files/download?path=analysis.py`)).status).toBe(200);
    expect((await alice.del(`/api/threads/${branch.id}/files?path=.venv`)).status).toBe(200);
    expect(fs.existsSync(path.join(checkout, '.venv'))).toBe(false);
    expect(fs.existsSync(path.join(own, 'own.txt'))).toBe(true); // the chat's own folder is untouched
  });

  it('a branch answers in the root workspace with the family note, and only one member of a family answers at a time', async () => {
    const { deps, runner, user } = makeApp();
    const alice = user('alice@example.edu');
    const root = (await alice.post('/api/threads', { title: 'Project' })).body.thread;
    deps.messages.insertUser(root.id, alice.id, 'q1');
    const a1 = deps.messages.insertNote(root.id, 'a1');
    const branch = (await alice.post(`/api/threads/${root.id}/branches`, { messageId: a1 })).body.thread;

    const seen: TurnContext[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let gated = true;
    const fake: AgentHarness = {
      id: 'codex',
      prepare(ctx) { seen.push(ctx); return { argv: ['sleep', '30'], env: {}, homeFiles: [], workspaceFiles: [] }; },
      async *run(ctx): AsyncGenerator<AgentEvent> {
        yield { type: 'turn_started', harness: 'codex', model: ctx.model.canonical };
        if (gated) await gate;
        yield { type: 'text_delta', delta: 'ok' };
        yield { type: 'turn_completed', status: 'completed' };
      },
    };
    HARNESSES.codex = fake;
    const route = routesForActor(deps.config, alice.actor)[0]!;
    const started = runner.start({ actor: alice.actor, thread: deps.threads.get(branch.id)!, content: 'q2', route, effort: 'low' });
    await until(() => seen.length === 1);
    // The tools reached through the relay act on the root, whose workspace the branch works in.
    expect(deps.attempts.get(started.attemptId)!.chatId).toBe(root.id);
    expect(seen[0]!.workspacePath).toBe(workspaceDirFor(dataDir, root.id, alice.id));
    expect(seen[0]!.instructions).toContain('branches of the same conversation');
    expect(seen[0]!.instructions).toContain('continues from an earlier point');
    expect(seen[0]!.transcript.map((m) => m.content)).toEqual(['q1', 'a1']);
    // The root cannot answer while its branch does: one workspace, one turn.
    const refused = await alice.post(`/api/threads/${root.id}/messages`, { content: 'hello?' });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe('turn_in_progress');
    expect(refused.body.message).toContain('branches');
    expect(deps.messages.listForChat(root.id)).toHaveLength(2);
    release();
    gated = false;
    await waitDone(deps, started.attemptId);
    expect(deps.messages.listForChat(branch.id).map((m) => m.content)).toEqual(['q1', 'a1', 'q2', 'ok']);
    // Afterwards the root answers again, in the same folder, with the same note.
    const again = runner.start({ actor: alice.actor, thread: deps.threads.get(root.id)!, content: 'q3', route, effort: 'low' });
    await waitDone(deps, again.attemptId);
    expect(seen[1]!.workspacePath).toBe(seen[0]!.workspacePath);
    expect(seen[1]!.instructions).toContain('branches of the same conversation');
    expect(seen[1]!.instructions).not.toContain('continues from an earlier point');
  });

  it('titles a branch after the branch point, or numbers it', () => {
    expect(branchTitle('Gradient descent minimises the loss by stepping against the gradient.', 0)).toBe('Branch: Gradient descent minimises the loss by steppi');
    expect(branchTitle('', 2)).toBe('Branch 3');
  });
});
