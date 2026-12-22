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
import { assignmentsRepo } from '../src/assignments/repo.ts';
import { groupsRepo } from '../src/db/groups.ts';
import { apiKeysRepo } from '../src/db/api-keys.ts';
import { scoresRepo } from '../src/grading/repo.ts';
import { announcementsRepo, parseAudience, serializeAudience, stripLegacyOpening } from '../src/db/announcements.ts';
import { createAvatarStore } from '../src/profile/avatars.ts';
import { loadEnv } from '../src/env.ts';
import { loadCourseConfig } from '../src/config/load.ts';
import { RelayGrants } from '../src/relay/grants.ts';
import { TurnBroker } from '../src/chat/broker.ts';
import { EventBus } from '../src/events/bus.ts';
import { ConnectorRegistry } from '../src/connectors/index.ts';
import { AttemptRegistry } from '../src/chat/attempts.ts';
import { createApp } from '../src/app.ts';
import { announcementInstructions, stageAnnouncementFiles } from '../src/announcements/staging.ts';
import { distanceMetres, venueVerdict } from '../src/announcements/attendance.ts';
import { resolveClientIp } from '../src/util/client-ip.ts';
import type { AppDeps } from '../src/deps.ts';

let dataDir: string;
beforeAll(() => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'd8ann-')); });
afterAll(() => { fs.rmSync(dataDir, { recursive: true, force: true }); });

function makeApp() {
  const env = loadEnv({ DATA_DIR: dataDir, CONFIG_DIR: path.join(import.meta.dirname, 'fixtures/config-fake'), ADMIN_EMAILS: 'admin@example.com', SANDBOX_MODE: 'none', FAKE_API_KEY: 'k' });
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
    const call = (url: string, init: RequestInit = {}) => app.request(url, { ...init, headers: { cookie, ...(init.body && !(init.body instanceof FormData) ? { 'content-type': 'application/json' } : {}), ...(init.headers ?? {}) } });
    return { id, email, cookie, call, json: async (url: string, init: RequestInit = {}) => { const r = await call(url, init); return { status: r.status, body: await r.json().catch(() => ({})) as any }; } };
  };
  return { app, deps, user };
}
type Api = ReturnType<ReturnType<typeof makeApp>['user']>;

const base = { title: 'Week 3 reading', content: 'Read **chapter 2** before Friday.', audience: { type: 'everyone' }, aiEnabled: false };
const publish = (who: Api, payload: Record<string, unknown>, files: Array<[string, string, string?]> = []) => {
  const form = new FormData();
  form.append('payload', JSON.stringify({ ...base, ...payload }));
  for (const [name, bytes, type] of files) form.append('files', new File([bytes], name, { type: type ?? 'text/plain' }));
  return who.json('/api/announcements', { method: 'POST', body: form });
};
const threadsOf = async (who: Api) => (await who.json('/api/threads')).body.threads as any[];
const announcementChat = async (who: Api, announcementId: number) => (await threadsOf(who)).find((t) => t.announcement?.id === announcementId);

describe('publishing and delivery', () => {
  it('delivers one chat per active account with the opening message, attachments and ledger rows', async () => {
    const { user, deps } = makeApp();
    const admin = user('admin@example.com', { affiliation: null });
    const amy = user('amy@example.edu', { nickname: 'Amy' });
    const bob = user('bob@north.example.edu', { affiliation: 'north' });
    const gone = user('gone@example.edu');
    deps.db.prepare('UPDATE users SET disabled = 1 WHERE id = ?').run(gone.id);
    const r = await publish(admin, { deadline: '2030-01-10T10:00:00.000Z' }, [['syllabus.pdf', '%PDF-1.4 fake', 'application/pdf'], ['data.csv', 'a,b\n1,2', 'text/csv']]);
    expect(r.status).toBe(201);
    const ann = r.body.announcement;
    expect(ann).toMatchObject({ title: 'Week 3 reading', aiEnabled: false, audience: { type: 'everyone' }, audienceLabel: 'Everyone', deadline: '2030-01-10T10:00:00.000Z', pinned: false, archivedBy: null, canManage: true, stats: { recipients: 3, replied: 0 } });
    expect(ann.attachments.map((a: any) => a.name)).toEqual(['syllabus.pdf', 'data.csv']);
    expect(ann.chatId).toBeTypeOf('number'); // the publisher receives their own copy, as in v1
    expect(ann.author.displayName).toBe('admin');

    const rows = deps.db.prepare('SELECT c.user_id, c.title, c.announcement_ai_enabled FROM chats c WHERE c.announcement_id = ? ORDER BY c.user_id').all(ann.id) as any[];
    expect(rows.map((c) => c.user_id)).toEqual([admin.id, amy.id, bob.id]);
    expect(rows[0]).toMatchObject({ title: 'Week 3 reading', announcement_ai_enabled: 0 });
    expect((deps.db.prepare('SELECT COUNT(*) AS n FROM announcement_deliveries WHERE announcement_id = ?').get(ann.id) as any).n).toBe(3);
    // v1 compatibility: per-chat attachment rows share the announcement's stored file.
    const shared = deps.db.prepare('SELECT COUNT(DISTINCT stored_path) AS files, COUNT(*) AS refs FROM attachments').get() as any;
    expect(shared).toEqual({ files: 2, refs: 6 });
    const template = deps.db.prepare('SELECT name, sha256, position FROM announcement_attachments WHERE announcement_id = ? ORDER BY position').all(ann.id) as any[];
    expect(template.map((t) => t.name)).toEqual(['syllabus.pdf', 'data.csv']);
    expect(template[0].sha256).toMatch(/^[0-9a-f]{64}$/);

    const chat = await announcementChat(amy, ann.id);
    expect(chat).toMatchObject({ title: 'Week 3 reading', pinned: false, archived: false, announcement: { id: ann.id, aiEnabled: false, deadline: '2030-01-10T10:00:00.000Z', pinnedByStaff: false } });
    const detail = (await amy.json(`/api/threads/${chat.id}`)).body;
    expect(detail.messages).toHaveLength(1);
    expect(detail.messages[0]).toMatchObject({ role: 'assistant', content: 'Read **chapter 2** before Friday.' });
    expect(detail.announcement).toMatchObject({ id: ann.id, title: 'Week 3 reading', chatId: chat.id, canManage: false, author: { displayName: 'admin' } });
    expect(detail.announcement.aiInstructions).toBeUndefined();
    expect(detail.announcement.stats).toBeUndefined();
    expect(detail.announcement.attachments[0].url).toBe(`/api/announcements/${ann.id}/attachments/${ann.attachments[0].id}`);
  });

  it('serves attachments to recipients and staff in scope, and to nobody else', async () => {
    const { user } = makeApp();
    const admin = user('admin@example.com', { affiliation: null });
    const amy = user('amy@example.edu');
    const zed = user('zed@example.edu');
    const ta = user('ta@north.example.edu', { affiliation: 'north', staffRole: 'institute_ta' });
    const r = await publish(admin, { audience: { type: 'users', emails: ['amy@example.edu'] } }, [['notes.txt', 'hello']]);
    expect(r.status).toBe(201);
    const url = r.body.announcement.attachments[0].url;
    const mine = await amy.call(url);
    expect(mine.status).toBe(200);
    expect(await mine.text()).toBe('hello');
    expect(mine.headers.get('content-disposition')).toContain('attachment; filename="notes.txt"');
    expect((await zed.call(url)).status).toBe(404);
    expect((await ta.call(url)).status).toBe(404); // an DEMO-only audience is outside a NORTH TA's scope
    expect((await admin.call(url)).status).toBe(200);
    expect((await amy.call(`/api/announcements/999/attachments/${r.body.announcement.attachments[0].id}`)).status).toBe(404);
  });

  it('validates the payload and the audience', async () => {
    const { user } = makeApp();
    const admin = user('admin@example.com', { affiliation: null });
    user('amy@example.edu');
    expect((await publish(admin, { title: '' })).body.message).toBe('Give the announcement a title.');
    expect((await publish(admin, { content: '  ' })).status).toBe(400);
    expect((await publish(admin, { audience: { type: 'users', emails: ['nobody@example.edu', 'amy@example.edu'] } })).body.message).toBe('No active account for: nobody@example.edu.');
    expect((await publish(admin, { audience: { type: 'institutes', institutes: ['mit'] } })).body.message).toBe('Unknown institute: mit.');
    expect((await publish(admin, { audience: { type: 'groups', groupIds: [42] } })).status).toBe(400);
    expect((await publish(admin, { autoArchiveAt: '2001-01-01T00:00:00Z' })).body.message).toBe('The auto-archive time must be in the future.');
    const tooMany = await publish(admin, {}, [['1', 'a'], ['2', 'a'], ['3', 'a'], ['4', 'a'], ['5', 'a'], ['6', 'a']]);
    expect(tooMany.body.message).toBe('Attach at most 5 files.');
    const student = user('stu@example.edu');
    expect((await publish(student, {})).status).toBe(403);
  });

  it('targets institutes, groups and named people', async () => {
    const { user, deps } = makeApp();
    const admin = user('admin@example.com', { affiliation: null });
    const amy = user('amy@example.edu');
    const bob = user('bob@north.example.edu', { affiliation: 'north' });
    const cid = user('cid@example.edu');
    deps.db.prepare("INSERT INTO groups (id, name) VALUES (1, 'Team A')").run();
    deps.db.prepare('INSERT INTO group_members (group_id, user_id) VALUES (1, ?), (1, ?)').run(amy.id, bob.id);

    const inst = await publish(admin, { audience: { type: 'institutes', institutes: ['north'] } });
    expect(inst.body.announcement.audienceLabel).toBe('NORTH');
    expect(await announcementChat(bob, inst.body.announcement.id)).toBeTruthy();
    expect(await announcementChat(amy, inst.body.announcement.id)).toBeUndefined();
    expect(JSON.parse((deps.db.prepare('SELECT audience FROM announcements WHERE id = ?').get(inst.body.announcement.id) as any).audience)).toEqual({ type: 'affiliations', affiliations: ['north'], label: 'NORTH' });

    // A group audience is one shared chat per group (v1's delivery), listed by every member and by nobody else.
    const grp = await publish(admin, { audience: { type: 'groups', groupIds: [1] } });
    expect(grp.body.announcement).toMatchObject({ audienceLabel: 'Groups: Team A', stats: { recipients: 2 } });
    expect(await announcementChat(cid, grp.body.announcement.id)).toBeUndefined();
    const amyChat = await announcementChat(amy, grp.body.announcement.id);
    expect(amyChat).toMatchObject({ visibility: 'group', group: { id: 1, name: 'Team A' } });
    expect((await announcementChat(bob, grp.body.announcement.id)).id).toBe(amyChat.id);
    expect((deps.db.prepare('SELECT COUNT(*) AS n FROM chats WHERE announcement_id = ?').get(grp.body.announcement.id) as any).n).toBe(1);

    const ppl = await publish(admin, { audience: { type: 'users', emails: ['CID@example.edu', 'amy@example.edu'] } });
    expect(ppl.body.announcement).toMatchObject({ audienceLabel: '2 people', stats: { recipients: 2 } });
    expect(await announcementChat(cid, ppl.body.announcement.id)).toBeTruthy();
    expect(await announcementChat(bob, ppl.body.announcement.id)).toBeUndefined();
  });

  it('confines institute TAs to their institute, for publishing and for what they see', async () => {
    const { user } = makeApp();
    const admin = user('admin@example.com', { affiliation: null });
    const ta = user('ta@example.edu', { staffRole: 'institute_ta' });
    const ta2 = user('ta2@example.edu', { staffRole: 'institute_ta' });
    user('amy@example.edu');
    user('bob@north.example.edu', { affiliation: 'north' });
    expect((await publish(ta, {})).status).toBe(403);
    expect((await publish(ta, { audience: { type: 'institutes', institutes: ['north'] } })).status).toBe(403);
    expect((await publish(ta, { audience: { type: 'users', emails: ['bob@north.example.edu'] } })).status).toBe(403);
    expect((await publish(ta, { audience: { type: 'users', emails: ['amy@example.edu', 'bob@north.example.edu'] } })).status).toBe(403);
    const own = await publish(ta, { audience: { type: 'institutes', institutes: ['demo'] } });
    expect(own.status).toBe(201);
    expect(own.body.announcement).toMatchObject({ canManage: true, stats: { recipients: 3 } });
    const everyone = await publish(admin, { title: 'Course-wide' });

    const options = (await ta.json('/api/announcements/audience')).body;
    expect(options.institutes).toEqual([{ code: 'demo', label: 'DEMO', count: 3 }]);
    expect(options.groups).toEqual([]);
    expect(options.people.map((p: any) => p.email)).toEqual(['amy@example.edu', 'ta@example.edu', 'ta2@example.edu']);
    expect((await admin.json('/api/announcements/audience')).body.institutes.map((i: any) => i.code)).toEqual(['demo', 'north']);

    // The TA received the course-wide one as a recipient but manages only their own.
    const list = (await ta.json('/api/announcements')).body.announcements as any[];
    expect(list.map((a: any) => [a.title, a.canManage, 'stats' in a])).toEqual([['Course-wide', false, false], ['Week 3 reading', true, true]]);
    expect((await ta2.json(`/api/announcements/${own.body.announcement.id}`, { method: 'PATCH', body: JSON.stringify({ archived: true }) })).status).toBe(403);
    expect((await ta.json(`/api/announcements/${everyone.body.announcement.id}`, { method: 'PATCH', body: JSON.stringify({ archived: true }) })).status).toBe(404);
    expect((await ta.json(`/api/announcements/${everyone.body.announcement.id}/replies`)).status).toBe(404);
    expect((await admin.json(`/api/announcements/${own.body.announcement.id}`, { method: 'PATCH', body: JSON.stringify({ archived: true }) })).body.announcement.archivedBy).toBe('staff');
    expect((await user('stu@example.edu').json('/api/announcements/audience')).status).toBe(403);
  });
});

describe('pinning, archiving and the chat list', () => {
  it('pins for every recipient until the time passes and archives by schedule or by staff', async () => {
    const { user, deps } = makeApp();
    const admin = user('admin@example.com', { affiliation: null });
    const amy = user('amy@example.edu');
    const forever = await publish(admin, { title: 'Pinned', pinUntil: 'forever' });
    const soon = await publish(admin, { title: 'Temporary', pinUntil: '2030-01-01T00:00:00Z', autoArchiveAt: '2031-01-01T00:00:00Z' });
    expect(forever.body.announcement).toMatchObject({ pinned: true, pinUntil: 'forever' });
    expect(soon.body.announcement).toMatchObject({ pinned: true, pinUntil: '2030-01-01T00:00:00.000Z', autoArchiveAt: '2031-01-01T00:00:00.000Z', archivedBy: null });
    let chats = await threadsOf(amy);
    expect(chats.map((c) => [c.title, c.pinned, c.announcement.pinnedByStaff, c.archived])).toEqual([['Temporary', true, true, false], ['Pinned', true, true, false]]);

    // Time passes: the pin lapses and the auto-archive time arrives.
    deps.db.prepare("UPDATE announcements SET pin_until = '2020-01-01T00:00:00.000Z', auto_archive_at = '2020-01-02T00:00:00.000Z' WHERE id = ?").run(soon.body.announcement.id);
    chats = await threadsOf(amy);
    expect(chats.find((c) => c.title === 'Temporary')).toMatchObject({ pinned: false, archived: true, announcement: { pinnedByStaff: false } });
    expect((await amy.json('/api/announcements')).body.announcements.find((a: any) => a.title === 'Temporary')).toMatchObject({ archivedBy: 'schedule', pinned: false });

    // Staff unpin and archive by hand.
    const id = forever.body.announcement.id;
    expect((await admin.json(`/api/announcements/${id}`, { method: 'PATCH', body: JSON.stringify({ pinUntil: null }) })).body.announcement.pinned).toBe(false);
    expect((await admin.json(`/api/announcements/${id}`, { method: 'PATCH', body: JSON.stringify({ archived: true }) })).body.announcement.archivedBy).toBe('staff');
    expect((await announcementChat(amy, id))).toMatchObject({ pinned: false, archived: true });
    expect((await admin.json(`/api/announcements/${id}`, { method: 'PATCH', body: JSON.stringify({ archived: false, pinUntil: '2040-01-01T00:00:00Z' }) })).body.announcement).toMatchObject({ archivedBy: null, pinned: true });
  });

  it('lets students pin an announcement chat but not rename, archive or delete it', async () => {
    const { user } = makeApp();
    const admin = user('admin@example.com', { affiliation: null });
    const amy = user('amy@example.edu');
    const r = await publish(admin, {});
    const chat = await announcementChat(amy, r.body.announcement.id);
    expect((await amy.json(`/api/threads/${chat.id}`, { method: 'PATCH', body: JSON.stringify({ title: 'Mine' }) })).status).toBe(403);
    expect((await amy.json(`/api/threads/${chat.id}`, { method: 'PATCH', body: JSON.stringify({ archived: true }) })).body.message).toMatch(/stay in your chat list/);
    expect((await amy.json(`/api/threads/${chat.id}`, { method: 'DELETE' })).status).toBe(403);
    expect((await amy.json(`/api/threads/${chat.id}`, { method: 'PATCH', body: JSON.stringify({ pinned: true }) })).body.thread).toMatchObject({ pinned: true, announcement: { pinnedByStaff: false } });
    // Admins keep full control of their own copy.
    const adminChat = await announcementChat(admin, r.body.announcement.id);
    expect((await admin.json(`/api/threads/${adminChat.id}`, { method: 'PATCH', body: JSON.stringify({ archived: true }) })).body.thread.archived).toBe(true);
  });
});

describe('replies', () => {
  it('saves a reply without an AI turn when the announcement was published without AI', async () => {
    const { user, deps } = makeApp();
    const admin = user('admin@example.com', { affiliation: null });
    const amy = user('amy@example.edu', { nickname: 'Amy' });
    const r = await publish(admin, { deadline: '2020-01-01T00:00:00Z' });
    const chat = await announcementChat(amy, r.body.announcement.id);
    const reply = await amy.json(`/api/threads/${chat.id}/messages`, { method: 'POST', body: JSON.stringify({ content: 'Present!' }) });
    expect(reply.status).toBe(201);
    expect(reply.body.message).toMatchObject({ role: 'user', content: 'Present!', status: 'complete' });
    const detail = (await amy.json(`/api/threads/${chat.id}`)).body;
    expect(detail.messages.map((m: any) => m.role)).toEqual(['assistant', 'user']);
    expect(detail.runningAttempt).toBeNull();
    expect((deps.db.prepare('SELECT COUNT(*) AS n FROM usage_log').get() as any).n).toBe(0);

    const staffList = (await admin.json('/api/announcements')).body.announcements[0];
    expect(staffList.stats).toEqual({ recipients: 2, replied: 1 });
    const replies = (await admin.json(`/api/announcements/${r.body.announcement.id}/replies`)).body.replies;
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ email: 'amy@example.edu', displayName: 'Amy', instituteLabel: 'DEMO', chatId: chat.id, late: true, messages: [{ content: 'Present!' }] });
    expect((await amy.json(`/api/announcements/${r.body.announcement.id}/replies`)).status).toBe(403);
  });
});

describe('attendance checks', () => {
  // The lecture theatre, a seat in it, and a flat across the harbour.
  const venue = { latitude: 12.2830, longitude: 104.1371, accuracyM: 20 };
  const seat = { latitude: 12.2832, longitude: 104.1373, accuracyM: 35 };
  const flat = { latitude: 12.3193, longitude: 104.1694, accuracyM: 50 };
  const reply = (who: Api, chatId: number, body: Record<string, unknown>) => who.json(`/api/threads/${chatId}/messages`, { method: 'POST', body: JSON.stringify(body) });

  it('refuses a student reply without a location and records the first one that has it', async () => {
    const { app, user, deps } = makeApp();
    const admin = user('admin@example.com', { affiliation: null });
    const amy = user('amy@example.edu', { nickname: 'Amy' });
    const r = await publish(admin, { title: 'Lecture 5 attendance', attendance: { venue, radiusM: 100 } });
    expect(r.status).toBe(201);
    expect(r.body.announcement).toMatchObject({ aiEnabled: false, attendance: { locationRequired: false, checkedInAt: null, venue, radiusM: 100, checkedIn: 0 } });
    expect((await publish(admin, { attendance: {}, aiEnabled: true })).status).toBe(400);
    expect((await publish(admin, { attendance: { venue: { latitude: 122, longitude: 0 } } })).status).toBe(400);

    const chat = await announcementChat(amy, r.body.announcement.id);
    expect(chat.announcement).toMatchObject({ attendance: true, aiEnabled: false });
    // What the student is told: that a location is needed, not where the class meets or who else checked in.
    const before = (await amy.json(`/api/threads/${chat.id}`)).body.announcement;
    expect(before.attendance).toEqual({ locationRequired: true, checkedInAt: null });

    const refused = await reply(amy, chat.id, { content: 'Present!' });
    expect(refused).toMatchObject({ status: 403, body: { error: 'location_required' } });
    expect((await reply(amy, chat.id, { content: 'Present!', checkin: { latitude: 'here', longitude: 1 } })).status).toBe(400);
    expect((await amy.json(`/api/threads/${chat.id}`)).body.messages).toHaveLength(1);
    expect(deps.announcements.checkinCount(r.body.announcement.id)).toBe(0);

    // Production shape: the request arrives from cloudflared on loopback with Cloudflare's headers.
    const sent = await app.request(`/api/threads/${chat.id}/messages`, {
      method: 'POST', body: JSON.stringify({ content: 'Present!', checkin: seat }),
      headers: { cookie: amy.cookie, 'content-type': 'application/json', 'cf-connecting-ip': '192.0.2.30', 'cf-ipcountry': 'HK', 'x-forwarded-for': '10.0.0.9, 192.0.2.30' },
    }, { incoming: { socket: { remoteAddress: '127.0.0.1' } } });
    expect(sent.status).toBe(201);
    expect((await sent.json() as any).message).toMatchObject({ role: 'user', content: 'Present!' });
    const row = deps.announcements.checkin(r.body.announcement.id, amy.id)!;
    expect(row).toMatchObject({ chat_id: chat.id, latitude: seat.latitude, longitude: seat.longitude, accuracy_m: 35, ip: '192.0.2.30', ip_country: 'HK' });

    // Checked in: later replies need no location, and one sent anyway does not move the record.
    const after = (await amy.json(`/api/threads/${chat.id}`)).body.announcement;
    expect(after.attendance).toEqual({ locationRequired: false, checkedInAt: row.created_at });
    expect((await reply(amy, chat.id, { content: 'Sorry, one question.' })).status).toBe(201);
    expect((await reply(amy, chat.id, { content: 'Thanks', checkin: flat })).status).toBe(201);
    expect(deps.announcements.checkin(r.body.announcement.id, amy.id)).toEqual(row);
    expect((deps.db.prepare('SELECT COUNT(*) AS n FROM usage_log').get() as any).n).toBe(0);
  });

  it('shows staff each check-in against the venue, and takes none from staff', async () => {
    const { user, deps } = makeApp();
    const admin = user('admin@example.com', { affiliation: null });
    const amy = user('amy@example.edu', { nickname: 'Amy' });
    const bob = user('bob@example.edu', { nickname: 'Bob' });
    const ta = user('ta@example.edu', { staffRole: 'institute_ta' });
    const id = (await publish(admin, { attendance: { venue, radiusM: 100 } })).body.announcement.id;
    expect((await reply(amy, (await announcementChat(amy, id)).id, { content: 'Here', checkin: seat })).status).toBe(201);
    expect((await reply(bob, (await announcementChat(bob, id)).id, { content: 'Here too', checkin: flat })).status).toBe(201);
    expect((await reply(ta, (await announcementChat(ta, id)).id, { content: 'Room is full.' })).status).toBe(201);

    const replies = (await admin.json(`/api/announcements/${id}/replies`)).body.replies as any[];
    const by = (email: string) => replies.find((x) => x.email === email);
    expect(by('amy@example.edu').checkin).toMatchObject({ ...seat, ip: null, ipCountry: null, venue: 'inside' });
    expect(by('amy@example.edu').checkin.distanceM).toBeLessThan(40);
    expect(by('bob@example.edu').checkin).toMatchObject({ venue: 'outside' });
    expect(by('bob@example.edu').checkin.distanceM).toBeGreaterThan(4000);
    expect(by('ta@example.edu').checkin).toBeNull();
    expect((await admin.json('/api/announcements')).body.announcements[0]).toMatchObject({ stats: { replied: 3 }, attendance: { checkedIn: 2 } });
    expect((await amy.json(`/api/announcements/${id}/replies`)).status).toBe(403);

    // Without a venue the positions are recorded and nothing is judged.
    const open = (await publish(admin, { title: 'Field trip', attendance: {} })).body.announcement;
    expect(open.attendance).toMatchObject({ venue: null, radiusM: 250 });
    await reply(amy, (await announcementChat(amy, open.id)).id, { content: 'On the bus', checkin: flat });
    expect((await admin.json(`/api/announcements/${open.id}/replies`)).body.replies[0].checkin).toMatchObject({ ...flat, distanceM: null, venue: null });

    // Ordinary announcements are untouched, and a location sent to one is dropped.
    const plain = (await publish(admin, { title: 'Reading' })).body.announcement;
    expect(plain.attendance).toBeNull();
    const plainChat = await announcementChat(amy, plain.id);
    expect(plainChat.announcement.attendance).toBe(false);
    expect((await reply(amy, plainChat.id, { content: 'Noted', checkin: seat })).status).toBe(201);
    expect((await admin.json(`/api/announcements/${plain.id}/replies`)).body.replies[0].checkin).toBeNull();
    expect((deps.db.prepare('SELECT COUNT(*) AS n FROM announcement_checkins').get() as any).n).toBe(3);
  });

  it('takes a check-in from each member of a group chat and drops them when the check is withdrawn', async () => {
    const { user, deps } = makeApp();
    const admin = user('admin@example.com', { affiliation: null });
    const amy = user('amy@example.edu');
    const bob = user('bob@example.edu');
    const groupId = Number(deps.db.prepare("INSERT INTO groups (name) VALUES ('Team A')").run().lastInsertRowid);
    for (const u of [amy, bob]) deps.db.prepare('INSERT INTO group_members (group_id, user_id) VALUES (?, ?)').run(groupId, u.id);
    const id = (await publish(admin, { audience: { type: 'groups', groupIds: [groupId] }, attendance: { venue } })).body.announcement.id;
    const chat = await announcementChat(amy, id);
    expect((await announcementChat(bob, id)).id).toBe(chat.id);
    expect((await reply(amy, chat.id, { content: 'Amy here', checkin: seat })).status).toBe(201);
    // Amy's check-in does not stand in for Bob's.
    expect((await reply(bob, chat.id, { content: 'Bob here' })).status).toBe(403);
    expect((await reply(bob, chat.id, { content: 'Bob here', checkin: seat })).status).toBe(201);
    expect(deps.announcements.checkinCount(id)).toBe(2);

    expect((await admin.json(`/api/announcements/${id}`, { method: 'DELETE' })).body).toMatchObject({ ok: true, removedChats: 0 });
    expect((deps.db.prepare('SELECT COUNT(*) AS n FROM announcement_checkins').get() as any).n).toBe(0);
    // The kept chat is an ordinary saved-for-staff chat now: no location is asked for.
    expect((await announcementChat(amy, id)).announcement).toMatchObject({ attendance: false, aiEnabled: false });
    expect((await reply(amy, chat.id, { content: 'Still here?' })).status).toBe(201);
  });

  it('measures distance and reads the visitor address only from a proxy on this machine', () => {
    expect(distanceMetres(venue, venue)).toBe(0);
    expect(Math.round(distanceMetres({ latitude: 0, longitude: 0 }, { latitude: 0, longitude: 1 }))).toBe(111_195);
    expect(venueVerdict({ venue, radiusM: 100 }, seat)).toMatchObject({ venue: 'inside' });
    // 150 m out with a 100 m radius: outside on the point, reachable within a laptop's 80 m accuracy.
    const near = { latitude: venue.latitude + 0.00135, longitude: venue.longitude, accuracyM: 80 };
    expect(venueVerdict({ venue, radiusM: 100 }, near)).toMatchObject({ distanceM: 150, venue: 'uncertain' });
    expect(venueVerdict({ venue, radiusM: 100 }, { ...near, accuracyM: null })).toMatchObject({ venue: 'outside' });

    const headers = (h: Record<string, string>) => (name: string) => h[name];
    const cloudflare = { 'cf-connecting-ip': '2001:db8::7', 'cf-ipcountry': 'hk', 'x-forwarded-for': '2001:db8::7' };
    expect(resolveClientIp('127.0.0.1', headers(cloudflare))).toEqual({ ip: '2001:db8::7', country: 'HK' });
    expect(resolveClientIp('::ffff:127.0.0.1', headers({ 'x-forwarded-for': '1.1.1.1, 192.0.2.30' }))).toEqual({ ip: '192.0.2.30', country: null });
    expect(resolveClientIp('::1', headers({ 'cf-connecting-ip': 'not-an-address', 'cf-ipcountry': 'XX' }))).toEqual({ ip: '::1', country: null });
    // Reached directly: the headers are the sender's own and count for nothing.
    expect(resolveClientIp('203.0.113.9', headers(cloudflare))).toEqual({ ip: '203.0.113.9', country: null });
    expect(resolveClientIp('::ffff:203.0.113.9', headers({}))).toEqual({ ip: '203.0.113.9', country: null });
    expect(resolveClientIp(null, headers(cloudflare))).toEqual({ ip: null, country: null });
  });
});

describe('legacy rows and late accounts', () => {
  it('reads v1 rows: the affiliations audience, the bold-title opening and the deadline line', async () => {
    const { user, deps } = makeApp();
    const amy = user('amy@example.edu');
    const admin = user('admin@example.com', { affiliation: null });
    deps.db.prepare("INSERT INTO announcements (id, user_id, title, content, ai_enabled, audience, deadline) VALUES (5, ?, 'Old notice', 'Bring your laptop.', 1, ?, '2025-09-01T02:00:00.000Z')")
      .run(admin.id, JSON.stringify({ type: 'affiliations', affiliations: ['demo'], label: 'DEMO' }));
    deps.db.prepare('INSERT INTO chats (id, user_id, title, announcement_id, announcement_ai_enabled) VALUES (50, ?, ?, 5, 1)').run(amy.id, 'Old notice');
    deps.db.prepare("INSERT INTO messages (chat_id, role, content) VALUES (50, 'assistant', ?)").run('**Old notice**\n\nBring your laptop.\n\n⏰ **Deadline:** Mon 1 Sep 2025, 10:00 (HKT)');
    deps.db.prepare("INSERT INTO announcement_deliveries (announcement_id, user_id, chat_id, status, attempts, delivered_at) VALUES (5, ?, 50, 'delivered', 1, datetime('now'))").run(amy.id);
    const detail = (await amy.json('/api/threads/50')).body;
    expect(detail.messages[0].content).toBe('Bring your laptop.');
    expect(detail.announcement).toMatchObject({ id: 5, audience: { type: 'institutes', institutes: ['demo'] }, audienceLabel: 'DEMO', aiEnabled: true, deadline: '2025-09-01T02:00:00.000Z' });
    expect(detail.thread.announcement).toMatchObject({ id: 5, aiEnabled: true });
    expect(parseAudience(null)).toEqual({ type: 'everyone' });
    expect(parseAudience('{"type":"groups","groupIds":["3","3",0]}')).toEqual({ type: 'groups', groupIds: [3] });
    expect(parseAudience('not json')).toEqual({ type: 'everyone' });
    expect(JSON.parse(serializeAudience({ type: 'users', emails: ['a@x'] }, 'a@x'))).toEqual({ type: 'users', emails: ['a@x'], label: 'a@x' });
    expect(stripLegacyOpening('**T**\n\nbody', 'T')).toBe('body');
    expect(stripLegacyOpening('plain body', 'T')).toBe('plain body');
  });

  it('delivers active course-wide and institute announcements to accounts created later', async () => {
    const { user, deps } = makeApp();
    const admin = user('admin@example.com', { affiliation: null });
    user('amy@example.edu');
    const everyone = await publish(admin, { title: 'For all' });
    const demoOnly = await publish(admin, { title: 'DEMO only', audience: { type: 'institutes', institutes: ['demo'] } });
    const archived = await publish(admin, { title: 'Archived' });
    await admin.json(`/api/announcements/${archived.body.announcement.id}`, { method: 'PATCH', body: JSON.stringify({ archived: true }) });
    const late = user('late@north.example.edu', { affiliation: 'north' });
    expect((await threadsOf(late)).map((t) => t.title)).toEqual(['For all']);
    const lateDemo = user('late@example.edu');
    expect((await lateDemo.json('/api/announcements')).body.announcements.map((a: any) => a.title).sort()).toEqual(['DEMO only', 'For all']);
    expect((deps.db.prepare('SELECT COUNT(*) AS n FROM announcement_deliveries WHERE user_id = ?').get(lateDemo.id) as any).n).toBe(2);
    expect((await threadsOf(lateDemo)).length).toBe(2); // idempotent on the next list
    void everyone; void demoOnly;
  });
});

const edit = (who: Api, id: number, payload: Record<string, unknown>, files: Array<[string, string]> = []) => {
  const form = new FormData();
  form.append('payload', JSON.stringify(payload));
  for (const [name, bytes] of files) form.append('files', new File([bytes], name, { type: 'text/plain' }));
  return who.json(`/api/announcements/${id}`, { method: 'PUT', body: form });
};

describe('editing', () => {
  it('updates the text, deadline and files in every delivery chat and removes the replaced file', async () => {
    const { user, deps } = makeApp();
    const admin = user('admin@example.com', { affiliation: null });
    const amy = user('amy@example.edu');
    const bob = user('bob@example.edu');
    const r = await publish(admin, { audience: { type: 'users', emails: ['amy@example.edu', 'bob@example.edu'] } }, [['old.pdf', 'v1'], ['keep.csv', 'k']]);
    const ann = r.body.announcement;
    const [old, keep] = ann.attachments;
    const oldPath = (deps.db.prepare('SELECT stored_path FROM announcement_attachments WHERE id = ?').get(old.id) as any).stored_path;
    const amyChat = await announcementChat(amy, ann.id);
    await amy.json(`/api/threads/${amyChat.id}/messages`, { method: 'POST', body: JSON.stringify({ content: 'noted' }) });

    const e = await edit(admin, ann.id, { title: 'Week 3 reading (updated)', content: 'Read **chapter 3** instead.', deadline: '2030-01-12T10:00:00.000Z', keepAttachmentIds: [keep.id] }, [['new.pdf', 'v2']]);
    expect(e.status).toBe(200);
    expect(e.body.announcement).toMatchObject({ title: 'Week 3 reading (updated)', content: 'Read **chapter 3** instead.', deadline: '2030-01-12T10:00:00.000Z', stats: { recipients: 2, replied: 1 } });
    expect(e.body.announcement.editedAt).toEqual(expect.any(String));
    expect(e.body.announcement.attachments.map((f: any) => f.name)).toEqual(['keep.csv', 'new.pdf']);

    for (const who of [amy, bob]) {
      const chat = await announcementChat(who, ann.id);
      expect(chat).toMatchObject({ title: 'Week 3 reading (updated)', announcement: { deadline: '2030-01-12T10:00:00.000Z' } });
      const detail = (await who.json(`/api/threads/${chat.id}`)).body;
      expect(detail.messages[0]).toMatchObject({ role: 'assistant', content: 'Read **chapter 3** instead.' });
      expect(detail.announcement.attachments.map((f: any) => f.name)).toEqual(['keep.csv', 'new.pdf']);
      const fresh = await who.call(detail.announcement.attachments[1].url);
      expect(await fresh.text()).toBe('v2');
    }
    // Amy's reply survives; the old file is gone from the server and from v1's per-chat rows.
    expect((await amy.json(`/api/threads/${amyChat.id}`)).body.messages.map((m: any) => m.content)).toEqual(['Read **chapter 3** instead.', 'noted']);
    expect((await amy.call(old.url)).status).toBe(404);
    expect(deps.db.prepare('SELECT name FROM attachments ORDER BY name').all().map((a: any) => a.name)).toEqual(['keep.csv', 'keep.csv', 'new.pdf', 'new.pdf']);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fs.existsSync(oldPath)).toBe(false);
  });

  it('keeps the audience and reply mode, and lets only those who may manage it edit', async () => {
    const { user } = makeApp();
    const admin = user('admin@example.com', { affiliation: null });
    const amy = user('amy@example.edu');
    const ta = user('ta@example.edu', { staffRole: 'institute_ta' });
    const r = await publish(admin, { aiEnabled: true, aiInstructions: 'secret v1' });
    const id = r.body.announcement.id;
    const body = { title: 'T', content: 'C' };
    expect((await edit(amy, id, body)).status).toBe(403);
    expect((await edit(ta, id, body)).status).toBe(404); // course-wide is outside a TA's scope
    expect((await edit(admin, id, { ...body, title: '' })).status).toBe(400);
    expect((await edit(admin, id, body, Array.from({ length: 6 }, (_, i) => [`f${i}.txt`, 'x'] as [string, string]))).status).toBe(400);
    const ok = await edit(admin, id, { ...body, aiInstructions: 'secret v2' });
    expect(ok.body.announcement).toMatchObject({ title: 'T', aiEnabled: true, aiInstructions: 'secret v2', audience: { type: 'everyone' }, deadline: null });
    expect((await edit(admin, 999, body)).status).toBe(404);
  });
});

describe('retracting', () => {
  it('removes unreplied chats and their files, keeps replied chats with their attachment', async () => {
    const { user, deps } = makeApp();
    const admin = user('admin@example.com', { affiliation: null });
    const amy = user('amy@example.edu');
    const bob = user('bob@example.edu');
    const r = await publish(admin, { audience: { type: 'users', emails: ['amy@example.edu', 'bob@example.edu'] } }, [['keep.txt', 'k']]);
    const id = r.body.announcement.id;
    const stored = (deps.db.prepare('SELECT stored_path FROM announcement_attachments WHERE announcement_id = ?').get(id) as any).stored_path;
    const amyChat = await announcementChat(amy, id);
    const bobChat = await announcementChat(bob, id);
    await amy.json(`/api/threads/${amyChat.id}/messages`, { method: 'POST', body: JSON.stringify({ content: 'noted' }) });
    const del = await admin.json(`/api/announcements/${id}`, { method: 'DELETE' });
    expect(del.body).toEqual({ ok: true, removedChats: 1, retainedChats: 1 });
    expect(deps.threads.get(bobChat.id)).toBeNull();
    expect(deps.threads.get(amyChat.id)).toMatchObject({ announcement_id: id, announcement_ai_enabled: 0 });
    expect(fs.existsSync(stored)).toBe(true); // Amy's retained chat still references it
    const detail = (await amy.json(`/api/threads/${amyChat.id}`)).body;
    expect(detail.announcement).toBeNull();
    expect(detail.thread.announcement).toMatchObject({ id, aiEnabled: false, deadline: null });
    expect((await amy.json(`/api/threads/${amyChat.id}/messages`, { method: 'POST', body: JSON.stringify({ content: 'still no AI' }) })).status).toBe(201);
    expect((await admin.json(`/api/announcements/${id}`, { method: 'DELETE' })).status).toBe(404);

    const r2 = await publish(admin, { audience: { type: 'users', emails: ['bob@example.edu'] } }, [['drop.txt', 'd']]);
    const stored2 = (deps.db.prepare('SELECT stored_path FROM announcement_attachments WHERE announcement_id = ?').get(r2.body.announcement.id) as any).stored_path;
    expect((await admin.json(`/api/announcements/${r2.body.announcement.id}`, { method: 'DELETE' })).body).toMatchObject({ removedChats: 1, retainedChats: 0 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fs.existsSync(stored2)).toBe(false);
  });
});

describe('AI context for announcement chats', () => {
  it('stages the files read-only and writes the confidential instructions into the fragment', () => {
    const root = fs.mkdtempSync(path.join(dataDir, 'stage-'));
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws);
    const stored = path.join(root, 'abc.pdf');
    fs.writeFileSync(stored, 'pdf');
    const files = [{ id: 'a', announcement_id: 1, name: 'Week 3 slides.pdf', mime: 'application/pdf', size: 3, stored_path: stored, position: 0 }, { id: 'b', announcement_id: 1, name: 'missing.txt', mime: 'text/plain', size: 0, stored_path: path.join(root, 'nope'), position: 1 }];
    const host = stageAnnouncementFiles({ dataDir: root, attemptId: 'a1', hostWorkspace: ws, docker: false, files })!;
    expect(host.entries).toEqual(['Week 3 slides.pdf']);
    expect(fs.lstatSync(path.join(ws, 'announcement', 'Week 3 slides.pdf')).isSymbolicLink()).toBe(true);
    host.cleanup();
    expect(fs.existsSync(path.join(ws, 'announcement'))).toBe(false);
    const docker = stageAnnouncementFiles({ dataDir: root, attemptId: 'a2', hostWorkspace: ws, docker: true, files })!;
    expect(docker.mount).toEqual({ host: path.join(root, 'attempts', 'a2', 'announcement'), container: '/workspace/announcement', readonly: true });
    expect(fs.readFileSync(path.join(root, 'attempts', 'a2', 'announcement', 'Week 3 slides.pdf'), 'utf8')).toBe('pdf');
    docker.cleanup();
    expect(stageAnnouncementFiles({ dataDir: root, attemptId: 'a3', hostWorkspace: ws, docker: false, files: [] })).toBeNull();

    const text = announcementInstructions({ title: 'Quiz 1', created_at: '2026-09-20 08:00:00', deadline: '2026-09-27T10:00:00.000Z', backend_instruction: 'The answer is 42; grade leniently.' }, ['quiz.pdf']);
    expect(text).toContain('course announcement "Quiz 1"');
    expect(text).toContain('deadline Sun, 27 Sep 2026 10:00:00 GMT');
    expect(text).toContain('`announcement/` inside your working directory: quiz.pdf');
    expect(text).toContain('The answer is 42; grade leniently.');
    expect(announcementInstructions({ title: 'Plain', created_at: '2026-09-20 08:00:00', deadline: null, backend_instruction: null }, [])).not.toContain('Staff-only');
  });
});
