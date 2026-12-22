import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import bcrypt from 'bcryptjs';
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
import { loadCourseConfig } from '../src/config/load.ts';
import { RelayGrants } from '../src/relay/grants.ts';
import { TurnBroker } from '../src/chat/broker.ts';
import { EventBus, type BusEvent } from '../src/events/bus.ts';
import { ConnectorRegistry } from '../src/connectors/index.ts';
import { createApp } from '../src/app.ts';
import { buildPrompt } from '../src/harness/types.ts';
import type { AppDeps } from '../src/deps.ts';

let dataDir: string;
beforeAll(() => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'd8disc-')); });
afterAll(() => { fs.rmSync(dataDir, { recursive: true, force: true }); });

function makeApp() {
  const env = loadEnv({ DATA_DIR: dataDir, CONFIG_DIR: path.join(import.meta.dirname, 'fixtures/config-fake'), ADMIN_EMAILS: 'admin@example.com', SANDBOX_MODE: 'none', FAKE_API_KEY: 'k' });
  const config = loadCourseConfig(env.configDir, { FAKE_API_KEY: 'k' });
  // A second institute, so cross-institute rules have something to hide.
  config.institutes.north = { ...config.institutes.demo!, id: 'north', label: 'NORTH', emailDomains: ['north.example.edu'] };
  const db = openMemoryDatabase();
  const deps: AppDeps = {
    env, config, db,
    users: usersRepo(db), tokens: tokensRepo(db), threads: threadsRepo(db), messages: messagesRepo(db), usage: usageRepo(db),
    courseInfo: courseInfoRepo(db), library: libraryRepo(db), announcements: announcementsRepo(db), assignments: assignmentsRepo(db), groups: groupsRepo(db), apiKeys: apiKeysRepo(db), scores: scoresRepo(db), avatars: createAvatarStore(dataDir),
    grants: new RelayGrants(), broker: new TurnBroker(), bus: new EventBus(), connectors: new ConnectorRegistry(), attempts: new AttemptRegistry(),
  };
  const { app } = createApp(deps);
  const hash = bcrypt.hashSync('pass1234', 4);
  const user = (email: string, over: Partial<{ affiliation: string | null; staffRole: 'student' | 'institute_ta'; nickname: string }> = {}) => {
    const id = deps.users.create({ email, passwordHash: hash, affiliation: 'affiliation' in over ? over.affiliation! : 'demo', staffRole: over.staffRole, nickname: over.nickname ?? null });
    const cookie = `tabot_token=${deps.tokens.issue(id)}`;
    const json = async (url: string, init: RequestInit = {}) => {
      const r = await app.request(url, { ...init, headers: { cookie, ...(init.body ? { 'content-type': 'application/json' } : {}), ...(init.headers ?? {}) } });
      return { status: r.status, body: await r.json().catch(() => ({})) as any, headers: r.headers };
    };
    return { id, json, post: (url: string, body: unknown) => json(url, { method: 'POST', body: JSON.stringify(body) }), patch: (url: string, body: unknown) => json(url, { method: 'PATCH', body: JSON.stringify(body) }), del: (url: string) => json(url, { method: 'DELETE' }) };
  };
  return { app, deps, user };
}

describe('public posts and institute questions', () => {
  it('opens a course-wide post with its first message and lists it for the whole course, never in a sidebar', async () => {
    const { user } = makeApp();
    const alice = user('alice@example.edu', { nickname: 'Alice' });
    const bob = user('bob@north.example.edu', { affiliation: 'north' });
    expect((await alice.post('/api/threads', { visibility: 'course' })).status).toBe(400);
    const created = await alice.post('/api/threads', { visibility: 'course', content: 'Is the deadline for problem set 2 still Friday?' });
    expect(created.status).toBe(201);
    expect(created.body.thread).toMatchObject({ visibility: 'course', title: 'Is the deadline for problem set 2 still Friday?', replyCount: 0, author: { name: 'Alice', me: true, staff: false }, permissions: { post: true, rename: true, moderate: false, delete: true } });
    const board = await bob.json('/api/threads?visibility=course');
    expect(board.body.threads.map((t: any) => t.id)).toEqual([created.body.thread.id]);
    expect(board.body.threads[0].author.me).toBe(false);
    expect(board.body.threads[0].permissions).toEqual({ post: true, rename: false, moderate: false, delete: false, branch: false, copyToGroup: false });
    expect((await alice.json('/api/threads')).body.threads).toEqual([]);
    const detail = await bob.json(`/api/threads/${created.body.thread.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.messages).toHaveLength(1);
    expect(detail.body.messages[0]).toMatchObject({ role: 'user', author: { name: 'Alice' }, endorsed: false, deleted: false, permissions: { edit: false, delete: false, endorse: false } });
  });

  it('keeps an institute question inside that institute and the admins, and admins choose the queue', async () => {
    const { user } = makeApp();
    const alice = user('alice@example.edu');
    const bob = user('bob@north.example.edu', { affiliation: 'north' });
    const admin = user('admin@example.com', { affiliation: null });
    const nobody = user('new@example.com', { affiliation: null });
    expect((await nobody.post('/api/threads', { visibility: 'institute', content: 'help' })).status).toBe(409);
    expect((await admin.post('/api/threads', { visibility: 'institute', content: 'help' })).status).toBe(409);
    // A student's request to post into another queue lands in their own.
    const q = await alice.post('/api/threads', { visibility: 'institute', institute: 'north', title: 'Office hours?', content: 'When are office hours this week?' });
    expect(q.status).toBe(201);
    expect(q.body.thread).toMatchObject({ visibility: 'institute', institute: 'demo', instituteLabel: 'DEMO', title: 'Office hours?' });
    const fromAdmin = await admin.post('/api/threads', { visibility: 'institute', institute: 'north', content: 'Testing the NORTH queue' });
    expect(fromAdmin.body.thread).toMatchObject({ institute: 'north', author: { staff: true } });
    expect((await bob.json(`/api/threads/${q.body.thread.id}`)).status).toBe(404);
    // Naming another institute's queue does not reach it: everyone but admins reads their own.
    expect((await bob.json('/api/threads?visibility=institute&institute=demo')).body.threads.map((t: any) => t.id)).toEqual([fromAdmin.body.thread.id]);
    expect((await bob.json('/api/threads?visibility=institute')).body.threads.map((t: any) => t.id)).toEqual([fromAdmin.body.thread.id]);
    expect((await alice.json('/api/threads?visibility=institute')).body.threads.map((t: any) => t.id)).toEqual([q.body.thread.id]);
    expect((await admin.json('/api/threads?visibility=institute&institute=demo')).body.threads.map((t: any) => t.id)).toEqual([q.body.thread.id]);
    expect((await admin.json('/api/threads?visibility=institute&institute=north')).body.threads.map((t: any) => t.id)).toEqual([fromAdmin.body.thread.id]);
  });

  it('posts human replies as JSON, notifies the audience, and refuses replies in a locked thread', async () => {
    const { user, deps } = makeApp();
    const alice = user('alice@example.edu');
    const carol = user('carol@example.edu', { nickname: 'Carol' });
    const ta = user('ta@example.edu', { staffRole: 'institute_ta' });
    const seen: BusEvent[] = [];
    deps.bus.subscribe(carol.id, (e) => seen.push(e), { institute: 'demo', admin: false });
    const outsider: BusEvent[] = [];
    deps.bus.subscribe(99, (e) => outsider.push(e), { institute: 'north', admin: false });
    const q = (await alice.post('/api/threads', { visibility: 'institute', content: 'Where do I submit the notebook?' })).body.thread;
    const reply = await carol.post(`/api/threads/${q.id}/messages`, { content: 'Same place as last week, under Assignments.' });
    expect(reply.status).toBe(201);
    expect(reply.body.message).toMatchObject({ role: 'user', author: { name: 'Carol', me: true }, permissions: { edit: true, delete: true, endorse: false } });
    expect(seen.filter((e) => e.type === 'thread' && e.chatId === q.id)).toHaveLength(2);
    expect(outsider).toEqual([]);
    expect((await alice.json(`/api/threads/${q.id}`)).body.thread.replyCount).toBe(1);
    expect((await alice.json(`/api/threads/${q.id}`)).body.messages).toHaveLength(2);
    expect((await carol.patch(`/api/threads/${q.id}`, { locked: true })).status).toBe(403);
    expect((await ta.patch(`/api/threads/${q.id}`, { locked: true })).body.thread.locked).toBe(true);
    expect((await carol.post(`/api/threads/${q.id}/messages`, { content: 'one more thing' })).status).toBe(403);
    expect((await ta.post(`/api/threads/${q.id}/messages`, { content: 'Thread closed, see the answer above.' })).status).toBe(201);
    expect((await carol.json(`/api/threads/${q.id}`)).body.thread.permissions.post).toBe(false);
  });

  it('starts an AI turn only when a message mentions the AI', async () => {
    const { user, deps } = makeApp();
    const alice = user('alice@example.edu');
    const post = (await alice.post('/api/threads', { visibility: 'course', content: 'Anyone else stuck on PCA?' })).body.thread;
    const human = await alice.post(`/api/threads/${post.id}/messages`, { content: 'I mean the eigenvector part.' });
    expect(human.status).toBe(201);
    expect(deps.broker.runningForChat(post.id)).toBeNull();
    // Enrolment pending: the human reply above worked, the summons is refused before anything is stored.
    const audit = user('audit@example.edu');
    deps.db.prepare("UPDATE users SET enrollment_status = 'audit' WHERE id = ?").run(audit.id);
    const refused = await audit.post(`/api/threads/${post.id}/messages`, { content: '@ai can you explain eigenvectors?' });
    expect(refused.status).toBe(403);
    expect(refused.body.error).toBe('audit_ai_access_pending');
    expect((await alice.json(`/api/threads/${post.id}`)).body.messages).toHaveLength(2);
  });

  it('gives authors an edit window and staff the endorse and delete controls, within the admin boundary', async () => {
    const { user, deps } = makeApp();
    const alice = user('alice@example.edu');
    const carol = user('carol@example.edu');
    const ta = user('ta@example.edu', { staffRole: 'institute_ta' });
    const northTa = user('ta@north.example.edu', { affiliation: 'north', staffRole: 'institute_ta' });
    const admin = user('admin@example.com', { affiliation: null });
    const q = (await alice.post('/api/threads', { visibility: 'institute', content: 'Can I use PyTorch for the project?' })).body.thread;
    const m = (await carol.post(`/api/threads/${q.id}/messages`, { content: 'I think so' })).body.message;
    // Edit: own, in time; not someone else's; not after the window.
    expect((await alice.patch(`/api/threads/${q.id}/messages/${m.id}`, { content: 'nope' })).status).toBe(403);
    expect((await carol.patch(`/api/threads/${q.id}/messages/${m.id}`, { content: 'I think so, the syllabus allows it.' })).body.message).toMatchObject({ content: 'I think so, the syllabus allows it.' });
    expect((await carol.json(`/api/threads/${q.id}`)).body.messages[1].editedAt).toBeTruthy();
    deps.db.prepare("UPDATE messages SET created_at = datetime('now', '-16 minutes') WHERE id = ?").run(m.id);
    expect((await carol.patch(`/api/threads/${q.id}/messages/${m.id}`, { content: 'too late' })).status).toBe(403);
    expect((await carol.del(`/api/threads/${q.id}/messages/${m.id}`)).status).toBe(403);
    // Endorse: the TA of this queue, not a student, not the other institute's TA.
    expect((await carol.patch(`/api/threads/${q.id}/messages/${m.id}`, { endorsed: true })).status).toBe(403);
    expect((await northTa.patch(`/api/threads/${q.id}/messages/${m.id}`, { endorsed: true })).status).toBe(404);
    expect((await ta.patch(`/api/threads/${q.id}/messages/${m.id}`, { endorsed: true })).body.message.endorsed).toBe(true);
    // An admin's endorsement is a course decision the TA cannot undo.
    const a = (await admin.post(`/api/threads/${q.id}/messages`, { content: 'Yes, PyTorch is fine.' })).body.message;
    await admin.patch(`/api/threads/${q.id}/messages/${a.id}`, { endorsed: true });
    expect((await ta.patch(`/api/threads/${q.id}/messages/${a.id}`, { endorsed: false })).status).toBe(403);
    expect((await ta.del(`/api/threads/${q.id}/messages/${a.id}`)).status).toBe(403);
    expect((await ta.json(`/api/threads/${q.id}`)).body.messages[2].permissions).toEqual({ edit: false, delete: false, endorse: false });
    // The admin's reply also protects the thread from deletion by the TA; the author may still delete it.
    expect((await ta.del(`/api/threads/${q.id}`)).status).toBe(403);
    expect((await ta.patch(`/api/threads/${q.id}`, { pinnedGlobal: true })).body.thread.pinnedGlobal).toBe(true);
    await admin.patch(`/api/threads/${q.id}`, { locked: true });
    expect((await ta.patch(`/api/threads/${q.id}`, { locked: false })).status).toBe(403);
    expect((await admin.patch(`/api/threads/${q.id}`, { locked: false })).body.thread.locked).toBe(false);
    // Delete a message: tombstone stays, content is gone.
    expect((await ta.del(`/api/threads/${q.id}/messages/${m.id}`)).status).toBe(200);
    const after = (await alice.json(`/api/threads/${q.id}`)).body.messages[1];
    expect(after).toMatchObject({ deleted: true, content: '', endorsed: false, permissions: { edit: false, delete: false, endorse: false } });
    expect((await alice.del(`/api/threads/${q.id}`)).status).toBe(200);
    expect((await alice.json(`/api/threads/${q.id}`)).status).toBe(404);
  });

  it('keeps private chats private and unmoderated, and out of the discussion boards', async () => {
    const { user } = makeApp();
    const alice = user('alice@example.edu');
    const admin = user('admin@example.com', { affiliation: null });
    const chat = (await alice.post('/api/threads', {})).body.thread;
    expect(chat).toMatchObject({ visibility: 'private', author: null, permissions: { post: true, rename: true, moderate: false, delete: true } });
    expect((await admin.json(`/api/threads/${chat.id}`)).status).toBe(404);
    expect((await admin.patch(`/api/threads/${chat.id}`, { locked: true })).status).toBe(404);
    expect((await alice.patch(`/api/threads/${chat.id}`, { locked: true })).status).toBe(403);
    expect((await alice.json('/api/threads?visibility=course')).body.threads).toEqual([]);
    expect((await alice.json('/api/threads')).body.threads.map((t: any) => t.id)).toEqual([chat.id]);
  });

  it('names the speakers when a discussion is replayed to the model', () => {
    const prompt = buildPrompt({
      transcript: [{ role: 'user', content: 'Where is the dataset?', speaker: 'Alice' }, { role: 'user', content: 'In the Library.', speaker: 'Carol' }, { role: 'assistant', content: 'Under library/.' }],
      prompt: '@ai which file?', speaker: 'Alice',
    });
    expect(prompt).toContain('[User — Alice]\nWhere is the dataset?');
    expect(prompt).toContain('[User — Carol]\nIn the Library.');
    expect(prompt).toContain('[Assistant]\nUnder library/.');
    expect(prompt.endsWith('[User — Alice]\n\n@ai which file?')).toBe(true);
    expect(buildPrompt({ transcript: [], prompt: 'hello' })).toBe('hello');
  });
});
