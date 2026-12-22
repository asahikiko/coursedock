import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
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
import { AttemptRegistry } from '../src/chat/attempts.ts';
import { assignmentsRepo } from '../src/assignments/repo.ts';
import { groupsRepo } from '../src/db/groups.ts';
import { apiKeysRepo } from '../src/db/api-keys.ts';
import { scoresRepo } from '../src/grading/repo.ts';
import { tarBlocks } from '../src/grading/tar.ts';
import { createAvatarStore } from '../src/profile/avatars.ts';
import { loadEnv } from '../src/env.ts';
import { loadCourseConfig } from '../src/config/load.ts';
import { RelayGrants } from '../src/relay/grants.ts';
import { TurnBroker } from '../src/chat/broker.ts';
import { EventBus } from '../src/events/bus.ts';
import { ConnectorRegistry } from '../src/connectors/index.ts';

import { createApp } from '../src/app.ts';
import type { AppDeps } from '../src/deps.ts';

let dataDir: string;
beforeAll(() => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'd8grade-')); });
afterAll(() => { fs.rmSync(dataDir, { recursive: true, force: true }); });

const hour = 3600 * 1000;
const at = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();

function makeApp() {
  const env = loadEnv({ DATA_DIR: dataDir, CONFIG_DIR: path.join(import.meta.dirname, 'fixtures/config-fake'), ADMIN_EMAILS: 'admin@example.com', SANDBOX_MODE: 'none', FAKE_API_KEY: 'k' });
  const config = loadCourseConfig(env.configDir, { FAKE_API_KEY: 'k' }); // demo and north, for scoping
  const db = openMemoryDatabase();
  const deps: AppDeps = {
    env, config, db,
    users: usersRepo(db), tokens: tokensRepo(db), threads: threadsRepo(db), messages: messagesRepo(db), usage: usageRepo(db),
    courseInfo: courseInfoRepo(db), library: libraryRepo(db), announcements: announcementsRepo(db), assignments: assignmentsRepo(db), groups: groupsRepo(db), apiKeys: apiKeysRepo(db), scores: scoresRepo(db), avatars: createAvatarStore(dataDir),
    grants: new RelayGrants(), broker: new TurnBroker(), bus: new EventBus(), connectors: new ConnectorRegistry(), attempts: new AttemptRegistry(),
  };
  const { app } = createApp(deps);
  const hash = bcrypt.hashSync('pass1234', 4);
  /** An account with a cookie session, and `bearer()` for the same account through a personal API key. */
  const user = (email: string, over: Partial<{ affiliation: string | null; staffRole: 'student' | 'institute_ta'; nickname: string }> = {}) => {
    const id = deps.users.create({ email, passwordHash: hash, affiliation: 'affiliation' in over ? over.affiliation! : 'demo', staffRole: over.staffRole, nickname: over.nickname ?? null });
    const cookie = `tabot_token=${deps.tokens.issue(id)}`;
    const make = (headers: Record<string, string>) => {
      const call = (url: string, init: RequestInit = {}) => app.request(url, { ...init, headers: { ...headers, ...(init.body && !(init.body instanceof FormData) ? { 'content-type': 'application/json' } : {}), ...(init.headers ?? {}) } });
      return { id, email, call, json: async (url: string, init: RequestInit = {}) => { const r = await call(url, init); return { status: r.status, body: await r.json().catch(() => ({})) as any }; } };
    };
    return { ...make({ cookie }), bearer: (secret: string) => make({ authorization: `Bearer ${secret}` }) };
  };
  return { app, deps, user };
}

const draft = (over: Record<string, unknown> = {}) => ({
  title: 'Problem set 1', instructions: 'Fit a linear model to the housing data and discuss the residuals.', aiInstructions: 'Never write the regression code for the student.',
  releaseAt: at(-hour), dueAt: at(24 * hour), lateDueAt: null, allowLate: false, allowResubmission: true, audience: { type: 'everyone' },
  questions: [{ title: 'Fit', prompt: 'Fit the model.', maxPointsMilli: '6' }, { title: 'Residuals', prompt: 'Plot them.', maxPointsMilli: '4.5' }],
  ...over,
});

const form = (fields: Record<string, string>, files: Array<[name: string, bytes: Buffer | string]> = []) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.append(k, v);
  for (const [name, bytes] of files) f.append('report', new File([bytes], name));
  return f;
};

const SHA = 'b'.repeat(40);

/** Admin releases an assignment to everyone; two students submit (one DEMO, one NORTH) naming a commit in their course repository, one DEMO student does not. */
async function released(over: Record<string, unknown> = {}) {
  const ctx = makeApp();
  const admin = ctx.user('admin@example.com');
  const sam = ctx.user('sam@example.edu', { nickname: 'Sam' });
  const lin = ctx.user('lin@north.example.edu', { affiliation: 'north', nickname: 'Lin' });
  const idle = ctx.user('idle@example.edu');
  const ta = ctx.user('ta@example.edu', { staffRole: 'institute_ta' });
  const id = (await admin.json('/api/assignments/manage', { method: 'POST', body: JSON.stringify(draft(over)) })).body.assignment.id as number;
  await admin.json(`/api/assignments/manage/${id}/publish`, { method: 'POST' });
  const questions = (await admin.json(`/api/assignments/manage/${id}`)).body.assignment.questions as Array<{ id: string; title: string }>;
  const repoFor = (who: typeof sam, githubId: number, name: string) => {
    const repoId = Number(ctx.deps.db.prepare(`INSERT INTO github_repositories (github_repo_id, owner, name, full_name, html_url, clone_url) VALUES (?, 'org', ?, ?, ?, ?)`).run(githubId, name, `org/${name}`, `https://x/org/${name}`, `https://x/org/${name}.git`).lastInsertRowid);
    ctx.deps.db.prepare('INSERT INTO github_repository_users (repository_id, user_id, permission) VALUES (?, ?, ?)').run(repoId, who.id, 'maintain');
    return `org/${name}`;
  };
  const submitAs = async (who: typeof sam, report: [string, string], repository = `org/${who.email.split('@')[0]}-hw`) => {
    const chatId = ctx.deps.threads.assignmentChatFor(id, who.id)!.id;
    ctx.deps.messages.insertUser(chatId, who.id, `Here is my attempt, ${who.email}`);
    const r = await who.json(`/api/assignments/${id}/submissions`, { method: 'POST', body: form({ note: `by ${who.email}`, repositoryName: repository, commitSha: SHA }, [report]) });
    expect(r.status).toBe(201);
    return r.body.submission as { id: number; receipt: string };
  };
  repoFor(sam, 1, 'sam-hw');
  repoFor(lin, 2, 'lin-hw');
  const samSub = await submitAs(sam, ['report.pdf', '%PDF-1.4 sam']);
  const linSub = await submitAs(lin, ['notes.md', '# lin']);
  return { ...ctx, admin, sam, lin, idle, ta, id, questions, samSub, linSub, submitAs };
}

/** Writes the tar.gz body to disk and unpacks it with the system tar, returning the file list relative to the unpacked root. */
async function unpack(res: Response, label: string) {
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toBe('application/gzip');
  const dir = fs.mkdtempSync(path.join(dataDir, `unpack-${label}-`));
  const file = path.join(dir, 'bundle.tar.gz');
  fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  execFileSync('tar', ['-xzf', file, '-C', dir]);
  const roots = fs.readdirSync(dir).filter((f) => f !== 'bundle.tar.gz');
  expect(roots).toHaveLength(1);
  const root = path.join(dir, roots[0]!);
  const files: string[] = [];
  const walk = (d: string, rel: string) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const r = rel ? `${rel}/${e.name}` : e.name; if (e.isDirectory()) walk(path.join(d, e.name), r); else files.push(r); } };
  walk(root, '');
  const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');
  return { root: roots[0]!, files: files.sort(), read, json: (rel: string) => JSON.parse(read(rel)), disposition: res.headers.get('content-disposition') };
}

describe('api keys', () => {
  it('are made and revoked by staff in a signed-in session, shown once, and open the grading API as their owner', async () => {
    const { user } = makeApp();
    const student = user('s@example.edu');
    const ta = user('ta@example.edu', { staffRole: 'institute_ta' });
    expect((await student.json('/api/grading/keys', { method: 'POST', body: JSON.stringify({ label: 'x' }) })).status).toBe(403);
    expect((await student.json('/api/grading/me')).status).toBe(403);
    expect((await ta.json('/api/grading/keys', { method: 'POST', body: JSON.stringify({ label: '' }) })).status).toBe(400);
    const made = await ta.json('/api/grading/keys', { method: 'POST', body: JSON.stringify({ label: 'laptop agent' }) });
    expect(made.status).toBe(201);
    expect(made.body.secret).toMatch(/^d8014_[0-9a-f]{40}$/);
    expect(made.body.key).toMatchObject({ label: 'laptop agent', prefix: made.body.secret.slice(0, 12), lastUsedAt: null, revokedAt: null });
    const listed = (await ta.json('/api/grading/keys')).body.keys;
    expect(listed).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain(made.body.secret.slice(12));
    // The key acts as the TA.
    const agent = ta.bearer(made.body.secret);
    const me = await agent.json('/api/grading/me');
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ me: { email: 'ta@example.edu', role: 'institute_ta', institute: 'demo' }, via: 'api_key', apiKey: { label: 'laptop agent' } });
    expect((await ta.json('/api/grading/me')).body.via).toBe('session');
    expect((await ta.json('/api/grading/keys')).body.keys[0].lastUsedAt).not.toBeNull();
    // A key cannot mint or list keys, and a bad key is refused even beside a valid cookie.
    expect((await agent.json('/api/grading/keys', { method: 'POST', body: JSON.stringify({ label: 'y' }) })).status).toBe(401);
    expect((await agent.json('/api/grading/keys')).status).toBe(401);
    const both = await ta.json('/api/grading/me', { headers: { authorization: 'Bearer d8014_nope' } });
    expect(both.status).toBe(401);
    expect(both.body.error).toBe('invalid_api_key');
    // Instructions read as text and name this origin.
    const text = await agent.call('/api/grading/instructions');
    expect(text.headers.get('content-type')).toMatch(/text\/markdown/);
    expect(await text.text()).toContain('http://localhost/api/grading/assignments');
    // Revoked: the owner's list keeps it, the key stops working, nobody else can revoke it.
    const other = user('ta2@example.edu', { staffRole: 'institute_ta' });
    expect((await other.json(`/api/grading/keys/${made.body.key.id}`, { method: 'DELETE' })).status).toBe(404);
    expect((await ta.json(`/api/grading/keys/${made.body.key.id}`, { method: 'DELETE' })).status).toBe(200);
    expect((await ta.json('/api/grading/keys')).body.keys[0].revokedAt).not.toBeNull();
    expect((await agent.json('/api/grading/me')).status).toBe(401);
  });

  it('stop working when the owner is demoted or disabled', async () => {
    const { user, deps } = makeApp();
    const ta = user('ta@example.edu', { staffRole: 'institute_ta' });
    const secret = (await ta.json('/api/grading/keys', { method: 'POST', body: JSON.stringify({ label: 'k' }) })).body.secret as string;
    deps.db.prepare(`UPDATE users SET staff_role = 'student' WHERE id = ?`).run(ta.id);
    expect((await ta.bearer(secret).json('/api/grading/me')).status).toBe(403);
    deps.db.prepare(`UPDATE users SET staff_role = 'institute_ta', disabled = 1 WHERE id = ?`).run(ta.id);
    expect((await ta.bearer(secret).json('/api/grading/me')).status).toBe(401);
  });
});

describe('tar writer', () => {
  it('produces an archive the system tar unpacks, long names included', async () => {
    const long = `${'a'.repeat(70)}/${'b'.repeat(70)}/file.txt`;
    const chunks: Buffer[] = [];
    const big = path.join(dataDir, 'big.bin');
    fs.writeFileSync(big, Buffer.alloc(1500, 7));
    for await (const b of tarBlocks([{ name: 'short.txt', content: 'hi' }, { name: long, content: 'deep' }, { name: 'dir/big.bin', file: big, size: 1500 }, { name: 'dir/empty', content: '' }])) chunks.push(b);
    const dir = fs.mkdtempSync(path.join(dataDir, 'tar-'));
    fs.writeFileSync(path.join(dir, 'x.tar'), Buffer.concat(chunks));
    execFileSync('tar', ['-xf', 'x.tar'], { cwd: dir });
    expect(fs.readFileSync(path.join(dir, 'short.txt'), 'utf8')).toBe('hi');
    expect(fs.readFileSync(path.join(dir, long), 'utf8')).toBe('deep');
    expect(fs.readFileSync(path.join(dir, 'dir/big.bin')).equals(Buffer.alloc(1500, 7))).toBe(true);
    expect(fs.statSync(path.join(dir, 'dir/empty')).size).toBe(0);
  });
});

describe('download', () => {
  it('bundles every student in scope for an admin: brief, manifest, template, and each submission with its files and transcript', async () => {
    const { admin, id, sam, samSub, linSub } = await released();
    const list = (await admin.json('/api/grading/assignments')).body.assignments;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id, title: 'Problem set 1', maxPoints: '10.5', counts: { recipients: 3, submitted: 2, missing: 1, scored: 0 }, downloadUrl: `/api/grading/assignments/${id}/download` });
    expect(list[0].questions.map((q: any) => q.maxPoints)).toEqual(['6', '4.5']);
    const b = await unpack(await admin.call(`/api/grading/assignments/${id}/download`), 'admin');
    expect(b.root).toBe(`assignment-${id}-problem-set-1`);
    expect(b.disposition).toBe(`attachment; filename="assignment-${id}-problem-set-1.tar.gz"`);
    expect(b.files).toEqual([
      'README.md', 'assignment.json', 'assignment.md', 'manifest.json', 'scores.template.json',
      'students/lin@north.example.edu/submission.json', 'students/lin@north.example.edu/transcript.json', 'students/lin@north.example.edu/transcript.md', 'students/lin@north.example.edu/uploads/notes.md',
      `students/sam@example.edu/submission.json`, 'students/sam@example.edu/transcript.json', 'students/sam@example.edu/transcript.md', 'students/sam@example.edu/uploads/report.pdf',
    ]);
    expect(b.read('students/sam@example.edu/uploads/report.pdf')).toBe('%PDF-1.4 sam');
    expect(b.read('students/sam@example.edu/transcript.md')).toContain('Here is my attempt, sam@example.edu');
    expect(b.read('students/sam@example.edu/transcript.md')).toContain('### Staff ·');
    expect(b.read('assignment.md')).toContain('### 2. Residuals (4.5 points)');
    expect(b.read('README.md')).toContain(`/api/grading/assignments/${id}/scores`);
    const submission = b.json('students/sam@example.edu/submission.json');
    // The code is the named commit, with where to clone it from; the bundle carries no copy of it.
    expect(submission).toMatchObject({ email: 'sam@example.edu', displayName: 'Sam', submissionId: samSub.id, receipt: samSub.receipt, version: 1, status: 'on_time', note: 'by sam@example.edu', score: null,
      repository: { fullName: 'org/sam-hw', commitSha: SHA, branch: null, htmlUrl: 'https://x/org/sam-hw', cloneUrl: 'https://x/org/sam-hw.git' } });
    expect(submission.artifacts.map((a: any) => [a.kind, a.path])).toEqual([['attachment', 'uploads/report.pdf'], ['repository_commit', null]]);
    expect(b.read('README.md')).toContain('git clone <cloneUrl>');
    const manifest = b.json('manifest.json');
    expect(manifest.generatedFor).toBe('admin@example.com');
    expect(manifest.students[2].repository.commitSha).toBe(SHA);
    expect(manifest.students.map((s: any) => [s.email, s.submitted, s.folder])).toEqual([['idle@example.edu', false, null], ['lin@north.example.edu', true, 'students/lin@north.example.edu'], ['sam@example.edu', true, 'students/sam@example.edu']]);
    expect(manifest.skipped).toEqual([]);
    const template = b.json('scores.template.json');
    expect(template.maxPoints).toBe('10.5');
    expect(template.scores.map((s: any) => [s.email, s.submissionId, s.score])).toEqual([['idle@example.edu', null, null], ['lin@north.example.edu', linSub.id, null], ['sam@example.edu', samSub.id, null]]);
    expect(template.scores[2].questions.map((q: any) => [q.title, q.maxPoints, q.score])).toEqual([['Fit', '6', null], ['Residuals', '4.5', null]]);
    expect(b.json('assignment.json').audience).toEqual({ type: 'everyone' });
    // A student cannot download anything.
    expect((await sam.call(`/api/grading/assignments/${id}/download`)).status).toBe(403);
  });

  it('narrows by institute, student id or email, and scopes an institute TA to their own students', async () => {
    const { admin, ta, id, sam, lin, idle, user } = await released();
    const byInstitute = await unpack(await admin.call(`/api/grading/assignments/${id}/download?institute=north`), 'north');
    expect(byInstitute.disposition).toContain('-north.tar.gz');
    expect(byInstitute.files.filter((f) => f.startsWith('students/'))).toEqual(byInstitute.files.filter((f) => f.startsWith('students/lin@north.example.edu/')));
    expect(byInstitute.json('manifest.json').students.map((s: any) => s.email)).toEqual(['lin@north.example.edu']);
    const one = await unpack(await admin.call(`/api/grading/assignments/${id}/download?user=${sam.id}`), 'one');
    expect(one.disposition).toContain('-sam@example.edu.tar.gz');
    expect(one.json('manifest.json').students.map((s: any) => s.email)).toEqual(['sam@example.edu']);
    expect(one.json('scores.template.json').scores).toHaveLength(1);
    expect((await admin.json(`/api/grading/assignments/${id}/download?institute=mit`)).status).toBe(400);
    expect((await admin.json(`/api/grading/assignments/${id}/download?email=nobody@example.edu`)).status).toBe(404);
    // The TA, through a key: DEMO only; NORTH does not exist for them.
    const secret = (await ta.json('/api/grading/keys', { method: 'POST', body: JSON.stringify({ label: 'k' }) })).body.secret as string;
    const agent = ta.bearer(secret);
    expect((await agent.json('/api/grading/assignments')).body.assignments[0].counts).toMatchObject({ recipients: 2, submitted: 1, missing: 1 });
    const mine = await unpack(await agent.call(`/api/grading/assignments/${id}/download`), 'ta');
    expect(mine.json('manifest.json').students.map((s: any) => s.email)).toEqual(['idle@example.edu', 'sam@example.edu']);
    expect(mine.json('assignment.json').audience).toBeNull();
    expect(mine.files.some((f) => f.includes('lin@north.example.edu'))).toBe(false);
    expect((await agent.json(`/api/grading/assignments/${id}/download?institute=north`)).status).toBe(404);
    expect((await agent.json(`/api/grading/assignments/${id}/download?email=${lin.email}`)).status).toBe(404);
    expect((await agent.json(`/api/grading/assignments/${id}/download?user=${idle.id}`)).status).toBe(200);
    const detail = await agent.json(`/api/grading/assignments/${id}`);
    expect(detail.body.students.map((s: any) => s.email)).toEqual(['idle@example.edu', 'sam@example.edu']);
    expect(detail.body.institutes).toEqual([{ code: 'demo', label: expect.any(String) }]);
    // An NORTH TA sees the NORTH student, and an assignment with none of their students is a 404.
    const northTa = user('ta@north.example.edu', { staffRole: 'institute_ta', affiliation: 'north' });
    expect((await northTa.json(`/api/grading/assignments/${id}`)).body.students.map((s: any) => s.email)).toEqual(['lin@north.example.edu']);
    const demoOnly = (await admin.json('/api/assignments/manage', { method: 'POST', body: JSON.stringify(draft({ title: 'DEMO only', audience: { type: 'institutes', institutes: ['demo'] } })) })).body.assignment.id;
    await admin.json(`/api/assignments/manage/${demoOnly}/publish`, { method: 'POST' });
    expect((await northTa.json(`/api/grading/assignments/${demoOnly}/download`)).status).toBe(404);
    expect((await northTa.json('/api/grading/assignments')).body.assignments.map((a: any) => a.id)).toEqual([id]);
  });

  it('still exports a working tree captured by an earlier version under workspace/, with safe paths', async () => {
    const { admin, id, deps, samSub } = await released();
    // What v2 wrote before October 2026 (and v1): repository_file rows with the bytes under the snapshot's workspace/.
    const row = deps.assignments.getSubmission(samSub.id)!;
    const put = (rel: string, content: string, order: number) => {
      const p = path.join(row.snapshot_dir, 'workspace', rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, content);
      deps.assignments.insertArtifact({ id: `artifact_legacy_${order}`, submissionId: samSub.id, snapshotMessageId: null, sourceAttachmentId: null, kind: 'repository_file', name: path.basename(rel), mime: null, size: content.length, storedPath: p, extractedText: null, sha256: null, repositoryPath: rel, order });
    };
    put('analysis/model.py', 'print(1)\n', 10);
    put(`deep/${'d'.repeat(60)}/${'f'.repeat(60)}.txt`, 'long path', 11);
    put('../escape.txt', 'nope', 12);
    const b = await unpack(await admin.call(`/api/grading/assignments/${id}/download?email=sam@example.edu`), 'legacy');
    expect(b.files.filter((f) => f.includes('/workspace/'))).toEqual(['students/sam@example.edu/workspace/analysis/model.py', `students/sam@example.edu/workspace/deep/${'d'.repeat(60)}/${'f'.repeat(60)}.txt`, 'students/sam@example.edu/workspace/escape.txt']);
    expect(b.read('students/sam@example.edu/workspace/analysis/model.py')).toBe('print(1)\n');
    expect(b.read(`students/sam@example.edu/workspace/deep/${'d'.repeat(60)}/${'f'.repeat(60)}.txt`)).toBe('long path');
  });

  it('records a missing file in the manifest instead of failing', async () => {
    const { admin, id, deps, samSub } = await released();
    const art = deps.assignments.artifactsOf(samSub.id).find((a) => a.name === 'report.pdf')!;
    fs.rmSync(art.stored_path!);
    const b = await unpack(await admin.call(`/api/grading/assignments/${id}/download?email=sam@example.edu`), 'missing');
    expect(b.files).not.toContain('students/sam@example.edu/uploads/report.pdf');
    expect(b.json('manifest.json').skipped).toEqual([{ email: 'sam@example.edu', artifact: 'report.pdf', reason: 'file not on this server' }]);
    expect(b.json('students/sam@example.edu/submission.json').artifacts.find((a: any) => a.name === 'report.pdf').path).toBeNull();
  });
});

describe('scores', () => {
  it('are uploaded by a key, all or nothing, and appear on the staff page', async () => {
    const { admin, ta, id, questions, samSub, sam, lin } = await released();
    const secret = (await ta.json('/api/grading/keys', { method: 'POST', body: JSON.stringify({ label: 'grader' }) })).body.secret as string;
    const agent = ta.bearer(secret);
    const [fit, residuals] = questions;
    // Every kind of problem, in one refused upload.
    const bad = await agent.json(`/api/grading/assignments/${id}/scores`, { method: 'PUT', body: JSON.stringify({ scores: [
      { email: 'sam@example.edu', score: '11' },
      { email: 'lin@north.example.edu', score: 1 },
      { email: 'ghost@example.edu', score: 1 },
      { userId: sam.id, score: 5, questions: [{ questionId: fit!.id, score: 7 }] },
      { email: 'idle@example.edu', questions: [{ questionId: 'question_x', score: 1 }] },
      { email: 'idle@example.edu' },
      { score: 1 },
    ] }) });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('invalid_scores');
    expect(bad.body.problems.map((p: any) => [p.index, p.code])).toEqual([
      [0, 'score_out_of_bounds'], [1, 'unknown_student'], [2, 'unknown_student'], [3, 'duplicate_student'], [4, 'unknown_question'], [4, 'no_score'], [5, 'duplicate_student'], [6, 'no_student'],
    ]);
    expect((await agent.json(`/api/grading/assignments/${id}/scores`)).body.scores).toEqual([]);
    const mismatch = await agent.json(`/api/grading/assignments/${id}/scores`, { method: 'POST', body: JSON.stringify({ scores: [{ email: 'sam@example.edu', score: '9', questions: [{ questionId: fit!.id, score: '6' }, { questionId: residuals!.id, score: '2.5' }] }] }) });
    expect(mismatch.body.problems.map((p: any) => p.code)).toEqual(['total_mismatch']);
    // A good upload: the total from the questions, feedback kept, the active submission recorded.
    const ok = await agent.json(`/api/grading/assignments/${id}/scores`, { method: 'PUT', body: JSON.stringify({ scores: [
      { email: 'sam@example.edu', submissionId: samSub.id, feedback: 'Clear model, residual plot missing.', questions: [{ questionId: fit!.id, score: '6', feedback: 'good' }, { questionId: residuals!.id, score: '2.5', feedback: 'No plot.' }] },
      { email: 'idle@example.edu', score: 0, feedback: 'Nothing handed in.' },
    ] }) });
    expect(ok.status).toBe(200);
    expect(ok.body.saved).toBe(2);
    expect(ok.body.scores.map((s: any) => [s.email, s.score, s.maxPoints, s.submissionId, s.gradedBy, s.apiKeyLabel, s.revision])).toEqual([['idle@example.edu', '0', '10.5', null, 'ta@example.edu', 'grader', 1], ['sam@example.edu', '8.5', '10.5', samSub.id, 'ta@example.edu', 'grader', 1]]);
    expect(ok.body.scores[1].questions).toEqual([{ questionId: fit!.id, title: 'Fit', score: '6', maxPoints: '6', bonus: false, feedback: 'good' }, { questionId: residuals!.id, title: 'Residuals', score: '2.5', maxPoints: '4.5', bonus: false, feedback: 'No plot.' }]);
    expect(ok.body.scores[1].released).toBe(false);
    // The staff page shows it; the NORTH student stays unscored and invisible to the TA.
    const roster = (await admin.json(`/api/assignments/manage/${id}`)).body;
    expect(roster.assignment.counts).toMatchObject({ scored: 2 });
    expect(roster.recipients.map((r: any) => [r.email, r.score?.points ?? null, r.score?.gradedBy ?? null])).toEqual([['idle@example.edu', '0', 'ta@example.edu'], ['lin@north.example.edu', null, null], ['sam@example.edu', '8.5', 'ta@example.edu']]);
    expect((await agent.json(`/api/grading/assignments/${id}/scores`)).body.scores.map((s: any) => s.email)).toEqual(['idle@example.edu', 'sam@example.edu']);
    // Uploading again replaces the score and counts the revision; a session works too, with no key label.
    const again = await admin.json(`/api/grading/assignments/${id}/scores`, { method: 'PUT', body: JSON.stringify({ scores: [{ userId: sam.id, score: '10.5' }, { email: 'lin@north.example.edu', score: '7' }] }) });
    expect(again.status).toBe(200);
    expect(again.body.scores.map((s: any) => [s.email, s.score, s.gradedBy, s.apiKeyLabel, s.revision])).toEqual([['lin@north.example.edu', '7', 'admin@example.com', null, 1], ['sam@example.edu', '10.5', 'admin@example.com', null, 2]]);
    expect((await admin.json(`/api/grading/assignments/${id}/scores?institute=north`)).body.scores.map((s: any) => s.email)).toEqual(['lin@north.example.edu']);
    // The bundle now carries the recorded scores.
    const b = await unpack(await admin.call(`/api/grading/assignments/${id}/download?email=${lin.email}`), 'scored');
    expect(b.json('students/lin@north.example.edu/submission.json').score).toMatchObject({ points: '7', revision: 1 });
    // A student never sees any of this.
    expect((await sam.json(`/api/grading/assignments/${id}/scores`)).status).toBe(403);
  });

  it('refuses a score prepared against a submission the student has since replaced', async () => {
    const { admin, id, sam, samSub, submitAs } = await released();
    const newer = await submitAs(sam, ['v2.txt', 'second']);
    expect(newer.id).not.toBe(samSub.id);
    const stale = await admin.json(`/api/grading/assignments/${id}/scores`, { method: 'PUT', body: JSON.stringify({ scores: [{ email: 'sam@example.edu', submissionId: samSub.id, score: 5 }] }) });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toBe('submission_superseded');
    expect(stale.body.problems[0].message).toContain(newer.receipt);
    expect((await admin.json(`/api/grading/assignments/${id}/scores`)).body.scores).toEqual([]);
    const fresh = await admin.json(`/api/grading/assignments/${id}/scores`, { method: 'PUT', body: JSON.stringify({ scores: [{ email: 'sam@example.edu', submissionId: newer.id, score: 5 }] }) });
    expect(fresh.status).toBe(200);
    expect(fresh.body.scores[0].submissionId).toBe(newer.id);
  });

  it('accepts any total on an assignment without points, and rejects malformed bodies and drafts', async () => {
    const { admin, id } = await released({ questions: [] });
    expect((await admin.json(`/api/grading/assignments/${id}/scores`, { method: 'PUT', body: JSON.stringify({ scores: [{ email: 'sam@example.edu', score: '95.25' }] }) })).body.scores[0].score).toBe('95.25');
    expect((await admin.json(`/api/grading/assignments/${id}/scores`, { method: 'PUT', body: JSON.stringify({ scores: [] }) })).status).toBe(400);
    expect((await admin.json(`/api/grading/assignments/${id}/scores`, { method: 'PUT', body: JSON.stringify({ scores: [{ email: 'sam@example.edu', score: '1.2345' }] }) })).status).toBe(400);
    expect((await admin.json(`/api/grading/assignments/${id}/scores`, { method: 'PUT', body: 'not json' })).status).toBe(400);
    const draftId = (await admin.json('/api/assignments/manage', { method: 'POST', body: JSON.stringify(draft({ title: 'Draft' })) })).body.assignment.id;
    expect((await admin.json(`/api/grading/assignments/${draftId}`)).status).toBe(404);
    expect((await admin.json(`/api/grading/assignments/${draftId}/download`)).status).toBe(404);
  });
});

describe('bonus questions', () => {
  it('count toward a score but not the maximum, so a total may exceed it by the bonus', async () => {
    const { admin, sam, id } = await released({ questions: [{ title: 'Core', maxPointsMilli: '10' }, { title: 'Extra', maxPointsMilli: '2', bonus: true }] });
    const a = (await admin.json(`/api/assignments/manage/${id}`)).body.assignment;
    expect([a.maxPoints, a.bonusPoints, a.questions.map((q: any) => q.bonus)]).toEqual(['10', '2', [false, true]]);
    expect((await sam.json(`/api/assignments/${id}`)).body.assignment).toMatchObject({ maxPoints: '10', bonusPoints: '2' });
    const listed = (await admin.json('/api/grading/assignments')).body.assignments.find((x: any) => x.id === id);
    expect([listed.maxPoints, listed.bonusPoints]).toEqual(['10', '2']);
    const [core, extra] = a.questions;
    const put = (scores: unknown) => admin.json(`/api/grading/assignments/${id}/scores`, { method: 'PUT', body: JSON.stringify({ scores }) });
    const over = await put([{ email: 'sam@example.edu', questions: [{ questionId: core.id, score: 10 }, { questionId: extra.id, score: 2.5 }] }, { email: 'idle@example.edu', score: '12.5' }]);
    // Sam: the bonus question over its 2 points, and so the total over 12; Idle: the total over 12.
    expect(over.body.problems.map((p: any) => [p.index, p.code])).toEqual([[0, 'score_out_of_bounds'], [0, 'score_out_of_bounds'], [1, 'score_out_of_bounds']]);
    expect(over.body.problems[2].message).toContain('plus 2 bonus');
    const ok = await put([{ email: 'sam@example.edu', questions: [{ questionId: core.id, score: 9.5 }, { questionId: extra.id, score: 2 }] }, { email: 'idle@example.edu', score: '12' }]);
    expect(ok.body.scores.map((s: any) => [s.email, s.score, s.maxPoints])).toEqual([['idle@example.edu', '12', '10'], ['sam@example.edu', '11.5', '10']]);
    // The bundle and its template tell a grading agent which questions are bonus.
    const b = await unpack(await admin.call(`/api/grading/assignments/${id}/download?email=sam@example.edu`), 'bonus');
    expect(b.json('assignment.json')).toMatchObject({ maxPoints: '10', bonusPoints: '2' });
    expect(b.json('scores.template.json').scores[0].questions.map((q: any) => q.bonus)).toEqual([false, true]);
    expect(b.read('assignment.md')).toContain('Extra (2 bonus points)');
  });
});

describe('grade release', () => {
  const release = (who: { json: (u: string, i?: RequestInit) => Promise<{ status: number; body: any }> }, id: number, institutes: string[], action = 'release') =>
    who.json(`/api/assignments/manage/${id}/grades/${action}`, { method: 'POST', body: JSON.stringify({ institutes }) });

  it('shows students nothing until staff release, then their own score and feedback, per institute', async () => {
    const ctx = await released();
    const { admin, ta, sam, lin, idle, id, questions, deps } = ctx;
    const [fit, residuals] = questions;
    await admin.json(`/api/grading/assignments/${id}/scores`, { method: 'PUT', body: JSON.stringify({ scores: [
      { email: 'sam@example.edu', feedback: 'Well argued.', questions: [{ questionId: fit!.id, score: '6' }, { questionId: residuals!.id, score: '2.5', feedback: '-2: no residual plot.' }] },
      { email: 'lin@north.example.edu', score: '7' },
    ] }) });
    expect((await sam.json(`/api/assignments/${id}`)).body.assignment.grade).toBeNull();
    // Releasing while submissions are still open is refused, so nobody resubmits after seeing a grade.
    const open = await release(admin, id, ['demo']);
    expect(open.status).toBe(409);
    expect(open.body.error).toBe('still_open');
    await admin.json(`/api/assignments/manage/${id}/close`, { method: 'POST' });
    // An DEMO TA may release for DEMO only, not for NORTH or the whole course; students may not at all.
    expect((await release(ta, id, ['north'])).status).toBe(403);
    expect((await release(ta, id, ['*'])).status).toBe(403);
    expect((await release(sam, id, ['demo'])).status).toBe(403);
    expect((await release(admin, id, ['mars'])).status).toBe(400);
    const events: unknown[] = [];
    deps.bus.subscribe(sam.id, (e) => events.push(e));
    const done = await release(ta, id, ['demo']);
    expect(done.status).toBe(200);
    expect(done.body.changed).toEqual(['demo']);
    expect(done.body.assignment.gradeReleases).toMatchObject([{ institute: 'demo', label: expect.any(String), releasedBy: 'ta@example.edu' }]);
    expect(done.body.assignment.releasableInstitutes).toEqual(['demo']);
    expect(events).toContainEqual({ type: 'assignment', assignmentId: id });
    // Sam sees their score; Lin (NORTH) does not yet, and Idle, released but unscored, has nothing to see.
    const grade = (await sam.json(`/api/assignments/${id}`)).body.assignment.grade;
    expect(grade).toMatchObject({ score: '8.5', maxPoints: '10.5', bonusPoints: '0', feedback: 'Well argued.' });
    expect(grade.questions.map((q: any) => [q.title, q.score, q.maxPoints, q.feedback])).toEqual([['Fit', '6', '6', ''], ['Residuals', '2.5', '4.5', '-2: no residual plot.']]);
    expect((await lin.json(`/api/assignments/${id}`)).body.assignment.grade).toBeNull();
    expect((await idle.json(`/api/assignments/${id}`)).body.assignment.grade).toBeNull();
    // Staff see who is covered; the grading API says so per score.
    const roster = (await admin.json(`/api/assignments/manage/${id}`)).body.recipients;
    expect(roster.map((r: any) => [r.email, r.released])).toEqual([['idle@example.edu', true], ['lin@north.example.edu', false], ['sam@example.edu', true]]);
    expect((await admin.json(`/api/grading/assignments/${id}/scores`)).body.scores.map((s: any) => [s.email, s.released])).toEqual([['lin@north.example.edu', false], ['sam@example.edu', true]]);
    // A TA does not learn about another institute's release, but sees the course-wide one.
    await release(admin, id, ['north']);
    expect((await ta.json(`/api/assignments/manage/${id}`)).body.assignment.gradeReleases.map((r: any) => r.institute)).toEqual(['demo']);
    expect((await lin.json(`/api/assignments/${id}`)).body.assignment.grade).toMatchObject({ score: '7' });
    // A released grade is live: a correction shows at once and the student's card is told.
    events.length = 0;
    await admin.json(`/api/grading/assignments/${id}/scores`, { method: 'PUT', body: JSON.stringify({ scores: [{ email: 'sam@example.edu', score: '9' }] }) });
    expect((await sam.json(`/api/assignments/${id}`)).body.assignment.grade.score).toBe('9');
    expect(events).toContainEqual({ type: 'assignment', assignmentId: id });
    // Withdrawing hides it again; a TA cannot withdraw another institute's release.
    expect((await release(ta, id, ['north'], 'withdraw')).status).toBe(403);
    expect((await release(ta, id, ['demo'], 'withdraw')).body.changed).toEqual(['demo']);
    expect((await sam.json(`/api/assignments/${id}`)).body.assignment.grade).toBeNull();
    expect((await lin.json(`/api/assignments/${id}`)).body.assignment.grade).not.toBeNull();
  });

  it('releases to everyone at once for an admin, including students without an institute', async () => {
    const ctx = await released();
    const { admin, ta, id, user } = ctx;
    const loner = user('loner@example.org', { affiliation: null });
    ctx.deps.assignments.get(id); // the audience is everyone; deliver to the new account
    const { deliverAssignment } = await import('../src/assignments/service.ts');
    deliverAssignment(ctx.deps, ctx.deps.assignments.get(id)!);
    await admin.json(`/api/grading/assignments/${id}/scores`, { method: 'PUT', body: JSON.stringify({ scores: [{ email: 'loner@example.org', score: '3' }] }) });
    await admin.json(`/api/assignments/manage/${id}/close`, { method: 'POST' });
    const done = await release(admin, id, ['*']);
    expect(done.body.assignment.gradeReleases.map((r: any) => [r.institute, r.label])).toEqual([['*', 'Everyone']]);
    expect(done.body.assignment.releasableInstitutes).toEqual(['*', 'demo', 'north']);
    expect((await loner.json(`/api/assignments/${id}`)).body.assignment.grade).toMatchObject({ score: '3' });
    // The TA sees the course-wide release but may not withdraw it.
    expect((await ta.json(`/api/assignments/manage/${id}`)).body.assignment.gradeReleases.map((r: any) => r.institute)).toEqual(['*']);
    expect((await release(ta, id, ['*'], 'withdraw')).status).toBe(403);
    // Releasing twice keeps the first release.
    const again = await release(admin, id, ['*']);
    expect(again.body.changed).toEqual([]);
  });
});

describe('regrade requests', () => {
  it('open per release until a deadline, take one paragraph per student, and are answered by staff in scope', async () => {
    const { admin, ta, sam, lin, idle, id, questions } = await released();
    await admin.json(`/api/grading/assignments/${id}/scores`, { method: 'PUT', body: JSON.stringify({ scores: [
      { email: 'sam@example.edu', questions: [{ questionId: questions[0]!.id, score: '6' }, { questionId: questions[1]!.id, score: '2', feedback: '-2.5: no plot.' }] },
      { email: 'lin@north.example.edu', score: '7' },
    ] }) });
    await admin.json(`/api/assignments/manage/${id}/close`, { method: 'POST' });
    await admin.json(`/api/assignments/manage/${id}/grades/release`, { method: 'POST', body: JSON.stringify({ institutes: ['demo'] }) });
    const window = (who: typeof admin, institute: string, dueAt: string | null) => who.json(`/api/assignments/manage/${id}/grades/regrade-window`, { method: 'PUT', body: JSON.stringify({ institute, dueAt }) });
    const ask = (who: typeof sam, body: string) => who.json(`/api/assignments/${id}/regrade`, { method: 'PUT', body: JSON.stringify({ body }) });
    const regradeOf = async (who: typeof sam) => (await who.json(`/api/assignments/${id}`)).body.assignment.regrade;

    // Released but no deadline yet: nothing to write. Unreleased or unscored students have no regrade at all.
    expect(await regradeOf(sam)).toEqual({ dueAt: null, open: false, request: null });
    expect((await ask(sam, 'Part 2 has a plot.')).body.error).toBe('regrade_closed');
    expect(await regradeOf(lin)).toBeNull();
    expect((await ask(lin, 'please')).body.error).toBe('not_released');
    expect(await regradeOf(idle)).toBeNull();

    // Deadlines belong to a release: the TA sets DEMO's, not NORTH's; nobody sets one for an unreleased institute.
    expect((await window(ta, 'north', at(48 * hour))).status).toBe(403);
    expect((await window(admin, 'north', at(48 * hour))).body.error).toBe('not_released');
    expect((await window(sam, 'demo', at(48 * hour))).status).toBe(403);
    expect((await window(ta, 'demo', 'tomorrow-ish')).status).toBe(400);
    const due = at(48 * hour);
    const set = await window(ta, 'demo', due);
    expect(set.status).toBe(200);
    expect(set.body.assignment.gradeReleases[0].regradeDueAt).toBe(due);

    // The student writes, then rewrites, one request.
    expect((await ask(sam, '   ')).status).toBe(400);
    const first = await ask(sam, 'Part 2: my residual plot is on page 4.');
    expect(first.status).toBe(200);
    expect(first.body.assignment.regrade).toMatchObject({ dueAt: due, open: true, request: { body: 'Part 2: my residual plot is on page 4.', status: 'open', response: '' } });
    const second = (await ask(sam, 'Residuals: the plot is Figure 3 on page 4.')).body.assignment.regrade.request;
    expect(second.id).toBe(first.body.assignment.regrade.request.id);
    expect(second.body).toBe('Residuals: the plot is Figure 3 on page 4.');

    // Staff see it on the assignment page and through the grading API, scoped to their students.
    const page = (await ta.json(`/api/assignments/manage/${id}`)).body;
    expect(page.assignment.counts.regradesOpen).toBe(1);
    expect(page.regrades.map((r: any) => [r.email, r.status, r.body])).toEqual([['sam@example.edu', 'open', second.body]]);
    expect((await admin.json(`/api/grading/assignments/${id}/regrades`)).body.regrades.map((r: any) => r.email)).toEqual(['sam@example.edu']);
    expect((await admin.json(`/api/grading/assignments/${id}/regrades?institute=north`)).body.regrades).toEqual([]);

    // Students cannot answer; staff resolve with a reply, which locks the request.
    const answer = (who: typeof admin, body: Record<string, unknown>) => who.json(`/api/assignments/manage/${id}/regrades/${second.id}`, { method: 'PUT', body: JSON.stringify(body) });
    expect((await answer(sam as any, { response: 'ok', resolved: true })).status).toBe(403);
    const done = await answer(ta, { response: 'Found it; +2.5 on Residuals.', resolved: true });
    expect(done.body.regrade).toMatchObject({ status: 'resolved', response: 'Found it; +2.5 on Residuals.', resolvedBy: 'ta@example.edu' });
    expect(await regradeOf(sam)).toMatchObject({ open: false, request: { status: 'resolved', response: 'Found it; +2.5 on Residuals.' } });
    expect((await ask(sam, 'one more thing')).body.error).toBe('regrade_closed');
    expect((await sam.json(`/api/assignments/${id}/regrade`, { method: 'DELETE' })).status).toBe(409);
    expect((await ta.json(`/api/assignments/manage/${id}`)).body.assignment.counts.regradesOpen).toBe(0);

    // Reopened, the student may edit or withdraw it again until the deadline passes.
    await answer(admin, { response: '', resolved: false });
    expect((await regradeOf(sam)).open).toBe(true);
    expect((await sam.json(`/api/assignments/${id}/regrade`, { method: 'DELETE' })).status).toBe(200);
    expect((await regradeOf(sam)).request).toBeNull();
    await window(ta, 'demo', at(-hour));
    expect(await regradeOf(sam)).toMatchObject({ open: false });
    expect((await ask(sam, 'late')).body.error).toBe('regrade_closed');
    await window(ta, 'demo', null);
    expect((await regradeOf(sam)).dueAt).toBeNull();
  });
});
