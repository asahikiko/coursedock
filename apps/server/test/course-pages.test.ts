import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import sharp from 'sharp';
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
import { createAvatarStore } from '../src/profile/avatars.ts';
import { loadEnv } from '../src/env.ts';
import { loadCourseConfig } from '../src/config/load.ts';
import { RelayGrants } from '../src/relay/grants.ts';
import { TurnBroker } from '../src/chat/broker.ts';
import { EventBus } from '../src/events/bus.ts';
import { ConnectorRegistry } from '../src/connectors/index.ts';
import { AttemptRegistry } from '../src/chat/attempts.ts';
import { createApp } from '../src/app.ts';
import { libraryInstructions, stageLibrary } from '../src/library/staging.ts';
import type { AppDeps } from '../src/deps.ts';

let dataDir: string;
beforeAll(() => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'd8pages-')); });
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
  const user = (email: string, over: Partial<{ affiliation: string | null; staffRole: 'student' | 'institute_ta'; enrollmentStatus: 'confirmed' | 'audit'; nickname: string }> = {}) => {
    const id = deps.users.create({ email, passwordHash: hash, affiliation: 'affiliation' in over ? over.affiliation! : 'demo', staffRole: over.staffRole, enrollmentStatus: over.enrollmentStatus, nickname: over.nickname ?? null });
    const cookie = `tabot_token=${deps.tokens.issue(id)}`;
    const call = (url: string, init: RequestInit = {}) => app.request(url, { ...init, headers: { cookie, ...(init.body && !(init.body instanceof FormData) ? { 'content-type': 'application/json' } : {}), ...(init.headers ?? {}) } });
    return { id, cookie, call, json: async (url: string, init: RequestInit = {}) => { const r = await call(url, init); return { status: r.status, body: await r.json().catch(() => ({})) as any }; } };
  };
  return { app, deps, user };
}

const png = (w = 800, h = 600) => sharp({ create: { width: w, height: h, channels: 3, background: '#3d47c4' } }).png().toBuffer();
const upload = (field: string, files: Array<[name: string, bytes: Buffer | string, type?: string]>, fields: Record<string, string> = {}) => {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  for (const [name, bytes, type] of files) form.append(field, new File([bytes], name, { type: type ?? 'application/octet-stream' }));
  return form;
};

describe('course info', () => {
  it('everyone reads the tabs; only admins add, rename and delete them', async () => {
    const { user } = makeApp();
    const student = user('s@example.edu');
    const admin = user('admin@example.com');
    expect((await student.json('/api/course-info')).body).toEqual({ sections: [], legacySite: false });
    expect((await student.json('/api/course-info', { method: 'POST', body: JSON.stringify({ title: 'Schedule', content: '# Week 1' }) })).status).toBe(403);
    expect((await admin.json('/api/course-info', { method: 'POST', body: JSON.stringify({ title: '', content: '# Week 1' }) })).status).toBe(400);
    const created = await admin.json('/api/course-info', { method: 'POST', body: JSON.stringify({ title: 'Schedule', content: '# Week 1' }) });
    expect(created.status).toBe(201);
    const id = created.body.id as number;
    expect((await admin.json('/api/course-info', { method: 'PUT', body: JSON.stringify({ title: 'Timetable', content: '# Week 1\n\nMonday' }) }).then((r) => r.status))).toBe(404);
    expect((await admin.json(`/api/course-info/${id}`, { method: 'PUT', body: JSON.stringify({ title: 'Timetable', content: '# Week 1\n\nMonday' }) })).status).toBe(200);
    const listed = (await student.json('/api/course-info')).body.sections;
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ id, title: 'Timetable', content: '# Week 1\n\nMonday' });
    expect(listed[0].updatedAt).toBeTruthy();
    expect((await student.json(`/api/course-info/${id}`, { method: 'DELETE' })).status).toBe(403);
    expect((await admin.json(`/api/course-info/${id}`, { method: 'DELETE' })).status).toBe(200);
    expect((await student.json('/api/course-info')).body.sections).toEqual([]);
  });

  it('labels v1 rows that were saved without a title the way v1 displayed them', () => {
    const { deps } = makeApp();
    deps.db.prepare("INSERT INTO course_sections (title, content, sort_order) VALUES ('', '# CourseDock\n\nWelcome', 0), ('', '## Grading\n\n40%', 1), ('', 'no heading', 2)").run();
    expect(deps.courseInfo.list().map((s) => s.title)).toEqual(['Introduction', 'Grading', 'Section 3']);
  });
});

describe('classmates', () => {
  it('orders the roster by institute, staff, confirmed, audit, then name, and exposes only roster fields', async () => {
    const { user, deps } = makeApp();
    const zed = user('zed@example.edu', { nickname: 'Zed' });
    const amy = user('amy@example.edu', { nickname: 'Amy' });
    const ta = user('ta@example.edu', { staffRole: 'institute_ta', nickname: 'Tina' });
    const audit = user('aud@example.edu', { enrollmentStatus: 'audit', nickname: 'Aaron' });
    const nowhere = user('x@other.edu', { affiliation: null, nickname: 'Xan' });
    deps.db.prepare("INSERT INTO groups (name) VALUES ('Team B')").run();
    deps.db.prepare('INSERT INTO group_members (group_id, user_id) VALUES (1, ?)').run(amy.id);
    deps.db.prepare("UPDATE users SET student_number = '3035', legal_name = 'Amy Legal', department = 'CS' WHERE id = ?").run(amy.id);
    const { status, body } = await zed.json('/api/classmates');
    expect(status).toBe(200);
    expect(body.classmates.map((c: any) => c.displayName)).toEqual(['Tina', 'Amy', 'Zed', 'Aaron', 'Xan']);
    const a = body.classmates.find((c: any) => c.userId === amy.id);
    expect(a).toMatchObject({ email: 'amy@example.edu', institute: 'demo', instituteLabel: 'DEMO', department: 'CS', groups: ['Team B'], isStaff: false, isAudit: false, me: false, avatarUrl: null });
    expect(Object.keys(a)).not.toContain('studentNumber');
    expect(Object.keys(a)).not.toContain('legalName');
    expect(body.classmates.find((c: any) => c.userId === ta.id)).toMatchObject({ isStaff: true, role: 'staff', entranceYear: null });
    expect(body.classmates.find((c: any) => c.userId === audit.id)).toMatchObject({ isAudit: true });
    expect(body.classmates.find((c: any) => c.userId === zed.id).me).toBe(true);
    expect(body.classmates.find((c: any) => c.userId === nowhere.id).instituteLabel).toBeNull();
  });
});

describe('profile and photos', () => {
  it('updates profile fields and locks the academic role for staff', async () => {
    const { user } = makeApp();
    const s = user('s@example.edu');
    const admin = user('admin@example.com');
    let r = await s.json('/api/profile', { method: 'PATCH', body: JSON.stringify({ nickname: ' Sam ', role: 'phd', entranceYear: '2026', department: '' }) });
    expect(r.status).toBe(200);
    expect(r.body.profile).toMatchObject({ nickname: 'Sam', role: 'phd', entranceYear: '2026', department: null, roleLocked: false, avatarUrl: null });
    expect((await s.json('/api/auth/me')).body.me.displayName).toBe('Sam');
    expect((await s.json('/api/profile', { method: 'PATCH', body: JSON.stringify({ entranceYear: 'soon' }) })).status).toBe(400);
    r = await admin.json('/api/profile', { method: 'PATCH', body: JSON.stringify({ role: 'phd' }) });
    expect(r.body.profile).toMatchObject({ role: 'staff', roleLocked: true });
  });

  it('changes the password with the current one and keeps only this session signed in', async () => {
    const { user, deps } = makeApp();
    const s = user('s@example.edu');
    const other = deps.tokens.issue(s.id);
    expect((await s.json('/api/profile/password', { method: 'POST', body: JSON.stringify({ current: 'nope', next: 'longenough' }) })).status).toBe(403);
    expect((await s.json('/api/profile/password', { method: 'POST', body: JSON.stringify({ current: 'pass1234', next: 'short' }) })).status).toBe(400);
    expect((await s.json('/api/profile/password', { method: 'POST', body: JSON.stringify({ current: 'pass1234', next: 'longenough' }) })).status).toBe(200);
    expect(deps.tokens.userIdFor(other)).toBeNull();
    expect((await s.json('/api/auth/me')).status).toBe(200);
    expect(bcrypt.compareSync('longenough', deps.users.findById(s.id)!.password_hash)).toBe(true);
  });

  it('normalises an uploaded photo to a small WebP master and serves cached, versioned variants', async () => {
    const { user, deps } = makeApp();
    const s = user('s@example.edu');
    const viewer = user('v@example.edu');
    const original = await png(1600, 1200);
    const r = await s.json('/api/profile/avatar', { method: 'POST', body: upload('avatar', [['me.png', original, 'image/png']]) });
    expect(r.status).toBe(200);
    expect(r.body.avatarUrl).toMatch(new RegExp(`^/api/avatars/${s.id}\\?v=[0-9a-f]{10}$`));
    const stored = deps.users.findById(s.id)!.avatar!;
    expect(stored).toMatch(/\.webp$/);
    const master = await sharp(path.join(dataDir, 'uploads', stored)).metadata();
    expect([master.width, master.height, master.format]).toEqual([512, 512, 'webp']);
    expect(fs.statSync(path.join(dataDir, 'uploads', stored)).size).toBeLessThan(original.length / 10);

    const res = await viewer.call(`${r.body.avatarUrl}&s=44`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/webp');
    expect(res.headers.get('cache-control')).toContain('max-age=2592000');
    const bytes = Buffer.from(await res.arrayBuffer());
    const meta = await sharp(bytes).metadata();
    expect([meta.width, meta.height]).toEqual([48, 48]); // snapped up to the 48px variant
    expect(bytes.length).toBeLessThan(4000);
    expect(fs.existsSync(path.join(dataDir, 'avatars', `${stored}-48.webp`))).toBe(true);
    const etag = res.headers.get('etag')!;
    expect((await viewer.call(`${r.body.avatarUrl}&s=44`, { headers: { 'if-none-match': etag } })).status).toBe(304);
    expect((await viewer.json(`/api/auth/me`)).body.me.avatarUrl).toBeNull();
    expect((await s.json(`/api/auth/me`)).body.me.avatarUrl).toBe(r.body.avatarUrl);

    // A new upload replaces the master, its variants and the URL version.
    const again = await s.json('/api/profile/avatar', { method: 'POST', body: upload('avatar', [['me2.png', await png(300, 300), 'image/png']]) });
    expect(again.body.avatarUrl).not.toBe(r.body.avatarUrl);
    expect(fs.existsSync(path.join(dataDir, 'uploads', stored))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, 'avatars', `${stored}-48.webp`))).toBe(false);

    expect((await s.json('/api/profile/avatar', { method: 'POST', body: upload('avatar', [['x.txt', 'not an image', 'text/plain']]) })).status).toBe(400);
    expect((await s.json('/api/profile/avatar', { method: 'DELETE' })).body.avatarUrl).toBeNull();
    expect((await viewer.call(`/api/avatars/${s.id}`)).status).toBe(404);
  });

  it('shrinks a v1-era original on first request instead of serving it as-is', async () => {
    const { user, deps } = makeApp();
    const s = user('s@example.edu');
    const big = await sharp({ create: { width: 3000, height: 2000, channels: 3, background: '#c2417e' } }).jpeg({ quality: 95 }).toBuffer();
    fs.writeFileSync(path.join(dataDir, 'uploads', 'v1photo.jpg'), big);
    deps.users.setAvatar(s.id, 'v1photo.jpg');
    const res = await s.call('/api/avatars/me?s=96');
    expect(res.status).toBe(200);
    const bytes = Buffer.from(await res.arrayBuffer());
    expect(bytes.length).toBeLessThan(big.length / 20);
    expect(await sharp(bytes).metadata()).toMatchObject({ width: 96, height: 96, format: 'webp' });
    expect(fs.existsSync(path.join(dataDir, 'uploads', 'v1photo.jpg'))).toBe(true); // v1 still serves the original
  });
});

describe('library', () => {
  it('keeps personal items private, lets admins publish shared ones, and enforces rename/delete ownership', async () => {
    const { user } = makeApp();
    const s = user('s@example.edu');
    const other = user('o@example.edu');
    const admin = user('admin@example.com');
    const mine = await s.json('/api/library', { method: 'POST', body: upload('files', [['notes.md', '# notes'], ['data.csv', 'a,b\n1,2', 'text/csv']], { name: 'My notes' }) });
    expect(mine.status).toBe(201);
    expect(mine.body.item).toMatchObject({ name: 'My notes', scope: 'personal', category: 'material', kind: 'files', active: true, manageable: true, downloadable: false, size: 14 });
    expect(mine.body.item.files.map((f: any) => f.name)).toEqual(['notes.md', 'data.csv']);
    expect((await s.json('/api/library', { method: 'POST', body: upload('files', [['x.md', 'x']], { destination: 'course' }) })).status).toBe(403);
    expect((await admin.json('/api/library', { method: 'POST', body: upload('files', [['deck.txt', 'x']], { destination: 'slides' }) })).status).toBe(400);
    const deck = await admin.json('/api/library', { method: 'POST', body: upload('files', [['week1.pdf', '%PDF-1.4 fake', 'application/pdf']], { destination: 'slides', name: 'Week 1' }) });
    expect(deck.body.item).toMatchObject({ scope: 'course', category: 'slides', downloadable: true, manageable: true });
    const ref = await admin.json('/api/library', { method: 'POST', body: upload('files', [['paper.pdf', '%PDF-1.4 paper', 'application/pdf']], { destination: 'course' }) });
    expect(ref.body.item).toMatchObject({ name: 'paper.pdf', scope: 'course', category: 'material' });

    const names = (b: any) => b.items.map((i: any) => i.name).sort();
    expect(names((await s.json('/api/library')).body)).toEqual(['My notes', 'Week 1', 'paper.pdf']);
    expect(names((await other.json('/api/library')).body)).toEqual(['Week 1', 'paper.pdf']);
    const seenByOther = (await other.json('/api/library')).body.items.find((i: any) => i.name === 'Week 1');
    expect(seenByOther.manageable).toBe(false);

    const id = mine.body.item.id;
    expect((await other.json(`/api/library/${id}`, { method: 'PATCH', body: JSON.stringify({ name: 'stolen' }) })).status).toBe(404);
    expect((await other.json(`/api/library/${deck.body.item.id}`, { method: 'PATCH', body: JSON.stringify({ name: 'x' }) })).status).toBe(403);
    expect((await other.json(`/api/library/${deck.body.item.id}`, { method: 'DELETE' })).status).toBe(403);
    expect((await s.json(`/api/library/${id}`, { method: 'PATCH', body: JSON.stringify({ name: 'Renamed' }) })).body.item.name).toBe('Renamed');

    // Each user's on/off switch is their own.
    expect((await other.json(`/api/library/${deck.body.item.id}`, { method: 'PATCH', body: JSON.stringify({ active: false }) })).body.item.active).toBe(false);
    expect((await s.json('/api/library')).body.items.find((i: any) => i.id === deck.body.item.id).active).toBe(true);

    // Slides download; references only open as PDFs in the reader; other files stay AI context.
    const dl = await s.call(`/api/library/${deck.body.item.id}/files/0?download=1`);
    expect(dl.status).toBe(200);
    expect(dl.headers.get('content-disposition')).toContain('attachment');
    expect(await dl.text()).toBe('%PDF-1.4 fake');
    expect((await s.call(`/api/library/${ref.body.item.id}/files/0?download=1`)).status).toBe(404);
    const inline = await s.call(`/api/library/${ref.body.item.id}/files/0`);
    expect(inline.status).toBe(200);
    expect(inline.headers.get('content-type')).toBe('application/pdf');
    expect((await s.call(`/api/library/${id}/files/0`)).status).toBe(415);
    expect((await other.call(`/api/library/${id}/files/0`)).status).toBe(404);

    const stored = (await s.json('/api/library')).body.items.length;
    expect((await s.json(`/api/library/${id}`, { method: 'DELETE' })).status).toBe(200);
    expect((await s.json('/api/library')).body.items.length).toBe(stored - 1);
  });

  it('publishes homework solutions as admin-only, downloadable handouts of any file type', async () => {
    const { user } = makeApp();
    const s = user('s@example.edu');
    const admin = user('admin@example.com');
    expect((await s.json('/api/library', { method: 'POST', body: upload('files', [['hw1.py', 'x']], { destination: 'solutions' }) })).status).toBe(403);
    expect((await admin.json('/api/library/repo', { method: 'POST', body: JSON.stringify({ url: 'github.com/a/b', destination: 'solutions' }) })).status).toBe(400);
    const sol = await admin.json('/api/library', { method: 'POST', body: upload('files', [['hw1.ipynb', '{"cells":[]}', 'application/json']], { destination: 'solutions', name: 'Homework 1' }) });
    expect(sol.status).toBe(201);
    expect(sol.body.item).toMatchObject({ name: 'Homework 1', scope: 'course', category: 'solutions', downloadable: true });
    expect((await s.json('/api/library')).body.items.find((i: any) => i.id === sol.body.item.id)).toMatchObject({ category: 'solutions', manageable: false, active: true });
    const dl = await s.call(`/api/library/${sol.body.item.id}/files/0?download=1`);
    expect(dl.status).toBe(200);
    expect(dl.headers.get('content-disposition')).toContain('attachment');
    expect(await dl.text()).toBe('{"cells":[]}');
  });

  it('rejects repository inputs that are not a public repo on a known host', async () => {
    const { user } = makeApp();
    const s = user('s@example.edu');
    for (const url of ['', 'ext::sh -c id', 'file:///etc/passwd', 'git@github.com:a/b.git', 'https://evil.example/a/b', 'https://github.com/only-owner']) {
      expect((await s.json('/api/library/repo', { method: 'POST', body: JSON.stringify({ url }) })).status, url).toBe(400);
    }
  });

  it('stages active items into the workspace for a turn and leaves nothing behind', () => {
    const root = fs.mkdtempSync(path.join(dataDir, 'stage-'));
    const store = path.join(root, 'library');
    fs.mkdirSync(store);
    fs.writeFileSync(path.join(store, 'a1'), 'notes');
    fs.writeFileSync(path.join(store, 'b1'), 'one');
    fs.writeFileSync(path.join(store, 'b2'), 'two');
    fs.mkdirSync(path.join(store, 'repo1', 'src'), { recursive: true });
    fs.writeFileSync(path.join(store, 'repo1', 'src', 'main.py'), 'print(1)');
    const items = [
      { item: { id: 1, user_id: 1, scope: 'personal', category: 'material', name: 'My notes', kind: 'files', source_url: null, created_at: '' } as const, files: [{ id: 1, item_id: 1, name: 'notes.md', mime: 'text/markdown', size: 5, stored_path: path.join(store, 'a1') }] },
      { item: { id: 2, user_id: 1, scope: 'course', category: 'material', name: 'Bundle', kind: 'files', source_url: null, created_at: '' } as const, files: [{ id: 2, item_id: 2, name: 'x.txt', mime: '', size: 3, stored_path: path.join(store, 'b1') }, { id: 3, item_id: 2, name: 'x.txt', mime: '', size: 3, stored_path: path.join(store, 'b2') }] },
      { item: { id: 3, user_id: 1, scope: 'course', category: 'material', name: 'cookbook', kind: 'repo', source_url: 'o/cookbook', created_at: '' } as const, files: [{ id: 4, item_id: 3, name: 'cookbook', mime: 'inode/directory', size: 8, stored_path: path.join(store, 'repo1') }] },
      { item: { id: 4, user_id: 1, scope: 'course', category: 'material', name: 'gone', kind: 'files', source_url: null, created_at: '' } as const, files: [{ id: 5, item_id: 4, name: 'gone.pdf', mime: '', size: 1, stored_path: path.join(store, 'missing') }] },
    ];
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws);

    const host = stageLibrary({ dataDir: root, attemptId: 'att1', hostWorkspace: ws, docker: false, items: [...items] })!;
    expect(host.entries).toEqual(['My notes.md', 'Bundle/ (x.txt, x.txt)', 'cookbook/']);
    expect(host.mount).toBeNull();
    expect(fs.readlinkSync(path.join(ws, 'library', 'My notes.md'))).toBe(path.join(store, 'a1'));
    expect(fs.readdirSync(path.join(ws, 'library', 'Bundle')).sort()).toEqual(['x-2.txt', 'x.txt']);
    expect(fs.readFileSync(path.join(ws, 'library', 'cookbook', 'src', 'main.py'), 'utf8')).toBe('print(1)');
    expect(libraryInstructions(host.entries)).toContain('`library/`');
    host.cleanup();
    expect(fs.existsSync(path.join(ws, 'library'))).toBe(false);
    expect(fs.existsSync(path.join(store, 'a1'))).toBe(true);

    const docker = stageLibrary({ dataDir: root, attemptId: 'att2', hostWorkspace: ws, docker: true, items: [...items] })!;
    expect(docker.mount).toEqual({ host: path.join(root, 'attempts', 'att2', 'library'), container: '/workspace/library', readonly: true });
    expect(fs.lstatSync(path.join(docker.mount!.host, 'My notes.md')).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(path.join(docker.mount!.host, 'cookbook', 'src', 'main.py'), 'utf8')).toBe('print(1)');
    expect(fs.readdirSync(path.join(ws, 'library'))).toEqual([]); // the mount point only
    docker.cleanup();
    expect(fs.existsSync(path.join(ws, 'library'))).toBe(false);

    fs.mkdirSync(path.join(ws, 'library'));
    fs.writeFileSync(path.join(ws, 'library', 'theirs.txt'), 'student file');
    expect(() => stageLibrary({ dataDir: root, attemptId: 'att3', hostWorkspace: ws, docker: false, items: [...items] })).toThrow(/already has/);
    expect(fs.readFileSync(path.join(ws, 'library', 'theirs.txt'), 'utf8')).toBe('student file');
    expect(stageLibrary({ dataDir: root, attemptId: 'att4', hostWorkspace: ws, docker: false, items: [] })).toBeNull();
  });
});
