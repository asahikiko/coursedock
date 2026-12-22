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
import { loadCourseConfig } from '../src/config/load.ts';
import { RelayGrants } from '../src/relay/grants.ts';
import { TurnBroker } from '../src/chat/broker.ts';
import { EventBus, type BusEvent } from '../src/events/bus.ts';
import { ConnectorRegistry } from '../src/connectors/index.ts';
import { createApp } from '../src/app.ts';
import { HARNESSES } from '../src/harness/index.ts';
import type { AgentHarness, TurnContext } from '../src/harness/types.ts';
import { courseInstructions } from '../src/chat/instructions.ts';
import type { AppDeps } from '../src/deps.ts';

let dataDir: string;
const realCodex = HARNESSES.codex;
beforeAll(() => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'd8groups-')); });
afterAll(() => { HARNESSES.codex = realCodex; fs.rmSync(dataDir, { recursive: true, force: true }); });

function makeApp(over: Record<string, string> = {}) {
  const env = loadEnv({ DATA_DIR: dataDir, CONFIG_DIR: path.join(import.meta.dirname, 'fixtures/config-fake'), ADMIN_EMAILS: 'admin@example.com', SANDBOX_MODE: 'none', FAKE_API_KEY: 'k', RELAY_PORT: '3100', ...over });
  const config = loadCourseConfig(env.configDir, { FAKE_API_KEY: 'k' });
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
      const r = await app.request(url, { ...init, headers: { cookie, ...(init.body && !(init.body instanceof FormData) ? { 'content-type': 'application/json' } : {}), ...(init.headers ?? {}) } });
      return { status: r.status, body: await r.json().catch(() => ({})) as any };
    };
    return { id, email, json, post: (url: string, body: unknown = {}) => json(url, { method: 'POST', body: JSON.stringify(body) }), patch: (url: string, body: unknown) => json(url, { method: 'PATCH', body: JSON.stringify(body) }), del: (url: string) => json(url, { method: 'DELETE' }) };
  };
  return { app, deps, user };
}
type Api = ReturnType<ReturnType<typeof makeApp>['user']>;

/** Alice starts a group and Bob accepts her invitation. */
async function team(user: ReturnType<typeof makeApp>['user'], name = 'Team A') {
  const alice = user('alice@example.edu', { nickname: 'Alice' });
  const bob = user('bob@example.edu', { nickname: 'Bob' });
  const created = await alice.post('/api/groups', { name });
  expect(created.status).toBe(201);
  const group = created.body.group;
  expect((await alice.post(`/api/groups/${group.id}/invitations`, { email: 'BOB@example.edu' })).status).toBe(201);
  const inv = (await bob.json('/api/groups')).body.invitations[0];
  expect((await bob.post(`/api/groups/invitations/${inv.id}`, { accept: true })).body.accepted).toBe(true);
  return { alice, bob, group };
}

const waitDone = (deps: AppDeps, attemptId: string) => new Promise<void>((resolve, reject) => {
  const started = Date.now();
  const t = setInterval(() => {
    if (deps.broker.isDone(attemptId)) { clearInterval(t); resolve(); }
    else if (Date.now() - started > 15_000) { clearInterval(t); reject(new Error('turn did not finish')); }
  }, 20);
});

describe('project groups', () => {
  it('a student starts a group, invites a classmate from the roster, and the invitation is accepted or declined', async () => {
    const { user, deps } = makeApp();
    const alice = user('alice@example.edu', { nickname: 'Alice' });
    const bob = user('bob@example.edu', { nickname: 'Bob' });
    const carol = user('carol@example.edu');
    expect((await alice.post('/api/groups', { name: '' })).status).toBe(400);
    const created = await alice.post('/api/groups', { name: 'Team A' });
    expect(created.status).toBe(201);
    expect(created.body.group).toMatchObject({ name: 'Team A', mine: true, member: true, institute: 'demo', instituteLabel: 'DEMO', mixed: false, createdBy: alice.id });
    expect(created.body.group.members.map((m: any) => m.displayName)).toEqual(['Alice']);
    expect((await alice.post('/api/groups', { name: 'team a' })).status).toBe(201); // names are case-sensitive in v1's UNIQUE index
    expect((await alice.post('/api/groups', { name: 'Team A' })).status).toBe(409);
    const g = created.body.group.id;
    // Only members invite; the invitee must exist, not be the inviter, and not already be in.
    expect((await carol.post(`/api/groups/${g}/invitations`, { email: 'bob@example.edu' })).status).toBe(403);
    expect((await alice.post(`/api/groups/${g}/invitations`, { email: 'nobody@example.edu' })).status).toBe(404);
    expect((await alice.post(`/api/groups/${g}/invitations`, { email: 'alice@example.edu' })).status).toBe(400);
    const seen: BusEvent[] = [];
    deps.bus.subscribe(bob.id, (e) => seen.push(e));
    expect((await alice.post(`/api/groups/${g}/invitations`, { email: 'bob@example.edu' })).status).toBe(201);
    expect((await alice.post(`/api/groups/${g}/invitations`, { email: 'bob@example.edu' })).status).toBe(409);
    expect(seen.map((e) => e.type)).toEqual(['invitations']);
    const mine = (await bob.json('/api/groups')).body;
    expect(mine.groups).toEqual([]);
    expect(mine.invitations).toHaveLength(1);
    expect(mine.invitations[0]).toMatchObject({ group: { id: g, name: 'Team A' }, from: { id: alice.id, displayName: 'Alice' } });
    // Someone else cannot answer it.
    expect((await carol.post(`/api/groups/invitations/${mine.invitations[0].id}`, { accept: true })).status).toBe(404);
    expect((await bob.post(`/api/groups/invitations/${mine.invitations[0].id}`, { accept: false })).body.accepted).toBe(false);
    expect((await bob.json('/api/groups')).body.invitations).toEqual([]);
    // Declined, so a fresh invitation may be sent; accepting joins.
    expect((await alice.post(`/api/groups/${g}/invitations`, { email: 'bob@example.edu' })).status).toBe(201);
    const again = (await bob.json('/api/groups')).body.invitations[0];
    const accepted = await bob.post(`/api/groups/invitations/${again.id}`, { accept: true });
    expect(accepted.body.group).toMatchObject({ id: g, member: true, mine: false });
    expect((await bob.json('/api/groups')).body.groups.map((x: any) => x.name)).toEqual(['Team A']);
    expect((await bob.post(`/api/groups/invitations/${again.id}`, { accept: true })).status).toBe(404);
    // The roster shows the membership, and only classmates of the same institute get an invite offer (the client's rule; the server's is tested below).
    const roster = (await carol.json('/api/classmates')).body.classmates;
    expect(roster.find((c: any) => c.email === 'bob@example.edu').groups).toEqual(['Team A']);
  });

  it('keeps a group inside one institute, at invitation, at acceptance and when an admin adds members', async () => {
    const { user, deps } = makeApp();
    const { alice, group } = await team(user);
    const dan = user('dan@north.example.edu', { affiliation: 'north' });
    const eve = user('eve@example.com', { affiliation: null });
    const admin = user('admin@example.com', { affiliation: null });
    expect((await alice.post(`/api/groups/${group.id}/invitations`, { email: 'dan@north.example.edu' })).body.message).toBe('That group belongs to DEMO; project groups stay within one institute.');
    expect((await alice.post(`/api/groups/${group.id}/invitations`, { email: 'eve@example.com' })).body.message).toBe('Choose your institute before joining a project group.');
    expect((await eve.post('/api/groups', { name: 'Loners' })).status).toBe(409);
    // An institute chosen after the invitation was sent still counts at acceptance; one lost afterwards does not.
    const fay = user('fay@example.edu');
    expect((await alice.post(`/api/groups/${group.id}/invitations`, { email: 'fay@example.edu' })).status).toBe(201);
    deps.db.prepare("UPDATE users SET affiliation = 'north' WHERE id = ?").run(fay.id);
    const inv = (await fay.json('/api/groups')).body.invitations[0];
    expect((await fay.post(`/api/groups/invitations/${inv.id}`, { accept: true })).status).toBe(409);
    // Admins add members directly, each address checked on its own.
    const added = await admin.post(`/api/groups/${group.id}/members`, { emails: ['dan@north.example.edu', 'ghost@example.edu', 'FAY@example.edu'] });
    expect(added.status).toBe(200);
    expect(added.body).toMatchObject({ added: [], unknown: ['ghost@example.edu'] });
    expect(added.body.rejected.map((r: any) => r.email)).toEqual(['dan@north.example.edu', 'fay@example.edu']);
    deps.db.prepare("UPDATE users SET affiliation = 'demo' WHERE id = ?").run(fay.id);
    expect((await admin.post(`/api/groups/${group.id}/members`, { emails: ['fay@example.edu'] })).body.added).toEqual(['fay@example.edu']);
    // A pre-rule group that already spans institutes keeps working but cannot grow.
    deps.db.prepare('INSERT INTO group_members (group_id, user_id) VALUES (?, ?)').run(group.id, dan.id);
    const all = (await admin.json('/api/groups/all')).body.groups;
    expect(all.find((g: any) => g.id === group.id)).toMatchObject({ mixed: true, institute: null });
    const gina = user('gina@example.edu');
    expect((await alice.post(`/api/groups/${group.id}/invitations`, { email: 'gina@example.edu' })).body.message).toBe('That group already spans institutes. Ask course staff to split it before adding anyone.');
    expect(gina.id).toBeGreaterThan(0);
    // Students cannot use the admin routes.
    expect((await alice.json('/api/groups/all')).status).toBe(403);
    expect((await alice.post(`/api/groups/${group.id}/members`, { emails: ['gina@example.edu'] })).status).toBe(403);
  });

  it('limits a student to a number of invitations per day; staff are exempt', async () => {
    const { user } = makeApp({ GROUP_INVITATION_LIMIT_PER_DAY: '2' });
    const { alice, group } = await team(user);
    for (const e of ['c1@example.edu', 'c2@example.edu', 'c3@example.edu']) user(e);
    expect((await alice.post(`/api/groups/${group.id}/invitations`, { email: 'c1@example.edu' })).status).toBe(201);
    const third = await alice.post(`/api/groups/${group.id}/invitations`, { email: 'c2@example.edu' });
    expect(third.status).toBe(429);
    expect(third.body.message).toBe('You can send at most 2 group invitations per day.');
    const ta = user('ta@example.edu', { staffRole: 'institute_ta' });
    const admin = user('admin@example.com', { affiliation: null });
    await admin.post(`/api/groups/${group.id}/members`, { emails: ['ta@example.edu'] });
    for (const e of ['c2@example.edu', 'c3@example.edu']) expect((await ta.post(`/api/groups/${group.id}/invitations`, { email: e })).status).toBe(201);
  });

  it('shares group chats among current members only, with each turn labelled by its writer', async () => {
    const { user, deps } = makeApp();
    const { alice, bob, group } = await team(user);
    const carol = user('carol@example.edu');
    const admin = user('admin@example.com', { affiliation: null });
    // Only a member opens a chat in the group.
    expect((await carol.post('/api/threads', { visibility: 'group', groupId: group.id })).status).toBe(404);
    expect((await alice.post('/api/threads', { visibility: 'group' })).status).toBe(404);
    const created = await alice.post('/api/threads', { visibility: 'group', groupId: group.id, title: 'Project plan' });
    expect(created.status).toBe(201);
    const chat = created.body.thread;
    expect(chat).toMatchObject({ visibility: 'group', group: { id: group.id, name: 'Team A' }, author: null, permissions: { post: true, rename: true, moderate: false, delete: false, branch: false, copyToGroup: false } });
    // Both members list and read it; an outsider and an admin who is not a member get 404.
    expect((await bob.json('/api/threads')).body.threads.map((t: any) => t.id)).toEqual([chat.id]);
    expect((await bob.json(`/api/threads/${chat.id}`)).status).toBe(200);
    expect((await carol.json(`/api/threads/${chat.id}`)).status).toBe(404);
    expect((await admin.json(`/api/threads/${chat.id}`)).status).toBe(404);
    expect((await carol.json('/api/threads')).body.threads).toEqual([]);
    // Every message carries its sender, and any member may rename the chat; pins are per member.
    deps.messages.insertUser(chat.id, alice.id, 'Shall we start with the EDA?');
    deps.messages.insertNote(chat.id, 'Good idea.');
    deps.messages.insertUser(chat.id, bob.id, 'Yes, I will load the data.');
    const forBob = await bob.json(`/api/threads/${chat.id}`);
    expect(forBob.body.messages.map((m: any) => [m.role, m.author?.name ?? null, m.author?.me ?? null])).toEqual([['user', 'Alice', false], ['assistant', null, null], ['user', 'Bob', true]]);
    expect((await bob.patch(`/api/threads/${chat.id}`, { title: 'EDA plan', pinned: true })).body.thread).toMatchObject({ title: 'EDA plan', pinned: true });
    expect((await alice.json(`/api/threads/${chat.id}`)).body.thread).toMatchObject({ title: 'EDA plan', pinned: false });
    // Group chats are not moderated, edited or branched, and cannot carry a repository.
    expect((await alice.patch(`/api/threads/${chat.id}`, { locked: true })).status).toBe(403);
    expect((await bob.patch(`/api/threads/${chat.id}/messages/${forBob.body.messages[2].id}`, { content: 'edited' })).status).toBe(403);
    expect((await alice.post(`/api/threads/${chat.id}/branches`, { messageId: forBob.body.messages[1].id })).status).toBe(400);
    expect((await alice.json(`/api/threads/${chat.id}/repository`)).status).toBe(404);
    // Members cannot delete a group chat (an admin member could); leaving closes it at once.
    expect((await alice.del(`/api/threads/${chat.id}`)).status).toBe(403);
    expect((await bob.del(`/api/groups/${group.id}/membership`)).body).toEqual({ ok: true, ownershipTransferred: false });
    expect((await bob.json(`/api/threads/${chat.id}`)).status).toBe(404);
    expect((await bob.json('/api/threads')).body.threads).toEqual([]);
    expect((await alice.json(`/api/threads/${chat.id}`)).status).toBe(200);
  });

  it('copies a private chat into a group as a new shared chat, and refuses course-delivered ones', async () => {
    const { user, deps } = makeApp();
    const { alice, bob, group } = await team(user);
    const priv = (await alice.post('/api/threads', { title: 'My notes' })).body.thread;
    expect(priv.permissions.copyToGroup).toBe(true);
    deps.messages.insertUser(priv.id, alice.id, 'How do I normalise features?');
    deps.messages.insertNote(priv.id, 'Subtract the mean and divide by the standard deviation.');
    expect((await alice.post(`/api/threads/${priv.id}/copy`, {})).status).toBe(400);
    expect((await alice.post(`/api/threads/${priv.id}/copy`, { groupId: 999 })).status).toBe(404);
    expect((await bob.post(`/api/threads/${priv.id}/copy`, { groupId: group.id })).status).toBe(404);
    const copied = await alice.post(`/api/threads/${priv.id}/copy`, { groupId: group.id });
    expect(copied.status).toBe(201);
    expect(copied.body.thread).toMatchObject({ title: 'My notes', visibility: 'group', group: { id: group.id } });
    const shared = await bob.json(`/api/threads/${copied.body.thread.id}`);
    expect(shared.body.messages.map((m: any) => [m.role, m.content, m.inherited, m.author?.name ?? null])).toEqual([
      ['user', 'How do I normalise features?', false, 'Alice'], ['assistant', 'Subtract the mean and divide by the standard deviation.', false, null],
    ]);
    // The original is untouched and still private.
    expect((await bob.json(`/api/threads/${priv.id}`)).status).toBe(404);
    expect((await alice.json(`/api/threads/${priv.id}`)).body.messages).toHaveLength(2);
    // A group chat, an announcement chat and an assignment chat cannot be copied by a student.
    expect((await alice.post(`/api/threads/${copied.body.thread.id}/copy`, { groupId: group.id })).status).toBe(400);
    const annId = Number(deps.db.prepare("INSERT INTO announcements (user_id, title, content) VALUES (?, 'Week 1', 'Read chapter 1')").run(alice.id).lastInsertRowid);
    const annChat = deps.db.prepare('INSERT INTO chats (user_id, title, announcement_id) VALUES (?, ?, ?)').run(alice.id, 'Week 1', annId).lastInsertRowid;
    const refused = await alice.post(`/api/threads/${annChat}/copy`, { groupId: group.id });
    expect(refused.status).toBe(400);
    expect(refused.body.message).toBe('Announcement chats cannot be copied to a group.');
    expect((await alice.json(`/api/threads/${annChat}`)).body.thread.permissions.copyToGroup).toBe(false);
  });

  it('lets the creator or an admin delete a group with its chats, hands an emptied group to staff, and notifies members', async () => {
    const { user, deps } = makeApp();
    const { alice, bob, group } = await team(user);
    const admin = user('admin@example.com', { affiliation: null });
    const chat = (await alice.post('/api/threads', { visibility: 'group', groupId: group.id })).body.thread;
    const seen: BusEvent[] = [];
    deps.bus.subscribe(bob.id, (e) => seen.push(e));
    // A member who did not create the group may not delete it; the creator and an admin may.
    expect((await bob.del(`/api/groups/${group.id}`)).status).toBe(403);
    // The creator leaving hands the group to the remaining member.
    expect((await alice.del(`/api/groups/${group.id}/membership`)).body).toEqual({ ok: true, ownershipTransferred: true });
    expect((await bob.json('/api/groups')).body.groups[0]).toMatchObject({ mine: true, createdBy: bob.id });
    expect(seen.some((e) => e.type === 'groups' && e.groupId === group.id)).toBe(true);
    // The last member leaving makes it staff-managed rather than deleting shared history.
    expect((await bob.del(`/api/groups/${group.id}/membership`)).body.ownershipTransferred).toBe(false);
    expect(deps.groups.get(group.id)).toMatchObject({ created_by: null });
    expect((await admin.json('/api/groups/all')).body.groups[0]).toMatchObject({ id: group.id, createdBy: null, members: [] });
    expect((await bob.json(`/api/threads/${chat.id}`)).status).toBe(404);
    // An admin deletes it with its chats; the workspace directory goes too.
    const ws = path.join(dataDir, 'workspaces', `chat-${chat.id}-user-${alice.id}`);
    fs.mkdirSync(ws, { recursive: true });
    const deleted = await admin.del(`/api/groups/${group.id}`);
    expect(deleted.body).toEqual({ ok: true, deletedChats: 1 });
    expect(fs.existsSync(ws)).toBe(false);
    expect(deps.threads.get(chat.id)).toBeNull();
    expect((await admin.json(`/api/groups/${group.id}`)).status).toBe(404);
  });

  it('delivers a groups announcement as one shared chat per group, which every member lists and replies in', async () => {
    const { user, deps } = makeApp();
    const { alice, bob, group } = await team(user);
    const admin = user('admin@example.com', { affiliation: null });
    const carol = user('carol@example.edu');
    const form = new FormData();
    form.append('payload', JSON.stringify({ title: 'Team check-in', content: 'Post your progress here.', audience: { type: 'groups', groupIds: [group.id] }, aiEnabled: false }));
    const r = await admin.json('/api/announcements', { method: 'POST', body: form });
    expect(r.status).toBe(201);
    expect(r.body.announcement).toMatchObject({ audienceLabel: 'Groups: Team A', stats: { recipients: 2, replied: 0 } });
    const forAlice = (await alice.json('/api/threads')).body.threads;
    const forBob = (await bob.json('/api/threads')).body.threads;
    expect(forAlice).toHaveLength(1);
    expect(forAlice[0]).toMatchObject({ visibility: 'group', group: { id: group.id }, announcement: { id: r.body.announcement.id, aiEnabled: false }, title: 'Team check-in' });
    expect(forBob[0].id).toBe(forAlice[0].id);
    expect((await carol.json('/api/threads')).body.threads).toEqual([]);
    // The announcement list points both members at the same chat; a reply is saved for staff and attributed.
    expect((await bob.json('/api/announcements')).body.announcements[0].chatId).toBe(forAlice[0].id);
    const reply = await bob.post(`/api/threads/${forAlice[0].id}/messages`, { content: 'Data loaded, EDA tomorrow.' });
    expect(reply.status).toBe(201);
    expect(reply.body.message.author.name).toBe('Bob');
    const replies = (await admin.json(`/api/announcements/${r.body.announcement.id}/replies`)).body.replies;
    expect(replies.map((x: any) => [x.email, x.chatId])).toEqual([['bob@example.edu', forAlice[0].id]]);
    // Students cannot rename or archive a delivered announcement, in a group chat as in their own.
    expect((await alice.patch(`/api/threads/${forAlice[0].id}`, { archived: true })).status).toBe(403);
    // Retracting keeps a replied chat (its owner is the publisher; the group still reads it).
    await admin.del(`/api/announcements/${r.body.announcement.id}`);
    expect((await bob.json(`/api/threads/${forAlice[0].id}`)).status).toBe(200);
    expect(deps.announcements.get(r.body.announcement.id)).toBeNull();
  });

  it('runs an AI turn in a group chat with the group setting and speaker labels, and notifies every member', async () => {
    const { user, deps } = makeApp();
    const { alice, bob, group } = await team(user);
    const chat = (await alice.post('/api/threads', { visibility: 'group', groupId: group.id })).body.thread;
    deps.messages.insertUser(chat.id, bob.id, 'I loaded the data.');
    deps.messages.insertNote(chat.id, 'Great.');
    let seenCtx: TurnContext | null = null;
    const fake: AgentHarness = {
      id: 'codex',
      prepare(ctx: TurnContext) { seenCtx = ctx; return { argv: ['true'], env: {}, homeFiles: [], workspaceFiles: [] }; },
      async *run(): AsyncGenerator<AgentEvent> { yield { type: 'text_delta', delta: 'Hello Alice and Bob.' }; yield { type: 'turn_completed', status: 'completed' }; },
    };
    HARNESSES.codex = fake;
    const events: BusEvent[] = [];
    deps.bus.subscribe(bob.id, (e) => events.push(e));
    const res = await alice.json(`/api/threads/${chat.id}/messages`, { method: 'POST', body: JSON.stringify({ content: 'What next?' }) });
    expect(res.status).toBe(200);
    const attemptId = deps.broker.runningForChat(chat.id) ?? (deps.db.prepare('SELECT attempt_id FROM messages WHERE chat_id = ? AND role = ? ORDER BY id DESC LIMIT 1').get(chat.id, 'assistant') as any).attempt_id;
    await waitDone(deps, attemptId);
    expect(seenCtx).not.toBeNull();
    expect(seenCtx!.speaker).toBe('Alice');
    expect(seenCtx!.transcript.map((m) => [m.role, m.speaker ?? null])).toEqual([['user', 'Bob'], ['assistant', null]]);
    expect(seenCtx!.instructions).toContain('shared by the project group "Team A" (2 members)');
    expect(seenCtx!.instructions).toContain('each member of the group has their own working directory');
    // Bob's tab learned a reply started and ended in the shared chat.
    expect(events.filter((e) => e.type === 'thread' && e.chatId === chat.id && e.visibility === 'group').length).toBeGreaterThanOrEqual(2);
    expect((await bob.json(`/api/threads/${chat.id}`)).body.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'Hello Alice and Bob.' });
  });

  it('describes the group setting in the course instructions', () => {
    const actor = { id: 1, email: 'a@example.edu', displayName: 'Alice', role: 'student' as const, institute: 'demo', instituteLabel: 'DEMO', enrollmentStatus: 'confirmed' as const, avatar: null };
    const text = courseInstructions(actor, { instituteLabel: 'DEMO', workspaceNote: 'note', group: { name: 'Team A', members: 3 } });
    expect(text).toContain('project group "Team A" (3 members)');
    expect(text).toContain('the newest message is from Alice');
    expect(text).not.toContain('summoned you');
  });
});
