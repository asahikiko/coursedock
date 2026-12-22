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
import { AttemptRegistry } from '../src/chat/attempts.ts';
import { assignmentsRepo } from '../src/assignments/repo.ts';
import { groupsRepo } from '../src/db/groups.ts';
import { apiKeysRepo } from '../src/db/api-keys.ts';
import { scoresRepo } from '../src/grading/repo.ts';
import { deliverDueAssignments } from '../src/assignments/service.ts';
import { assignmentInstructions } from '../src/assignments/instructions.ts';
import { closedReason, effectiveDeadline, submissionTiming } from '../src/assignments/timing.ts';
import { createAvatarStore } from '../src/profile/avatars.ts';
import { loadEnv } from '../src/env.ts';
import { loadCourseConfig } from '../src/config/load.ts';
import { RelayGrants } from '../src/relay/grants.ts';
import { TurnBroker } from '../src/chat/broker.ts';
import { EventBus } from '../src/events/bus.ts';
import { ConnectorRegistry } from '../src/connectors/index.ts';
import { workspaceDirFor } from '../src/sandbox/workspace.ts';
import { createApp } from '../src/app.ts';
import type { AppDeps } from '../src/deps.ts';

let dataDir: string;
beforeAll(() => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'd8assign-')); });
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
  const user = (email: string, over: Partial<{ affiliation: string | null; staffRole: 'student' | 'institute_ta'; nickname: string }> = {}) => {
    const id = deps.users.create({ email, passwordHash: hash, affiliation: 'affiliation' in over ? over.affiliation! : 'demo', staffRole: over.staffRole, nickname: over.nickname ?? null });
    const cookie = `tabot_token=${deps.tokens.issue(id)}`;
    const call = (url: string, init: RequestInit = {}) => app.request(url, { ...init, headers: { cookie, ...(init.body && !(init.body instanceof FormData) ? { 'content-type': 'application/json' } : {}), ...(init.headers ?? {}) } });
    return { id, cookie, call, json: async (url: string, init: RequestInit = {}) => { const r = await call(url, init); return { status: r.status, body: await r.json().catch(() => ({})) as any }; } };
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

describe('timing', () => {
  const a = { due_at: '2026-10-01T00:00:00.000Z', late_due_at: '2026-10-03T00:00:00.000Z', allow_late: 1, state: 'published', closed_at: null };
  it('adds the extension to both deadlines and classifies on time, late and closed', () => {
    expect(effectiveDeadline(a, 24 * hour)).toEqual({ dueAt: '2026-10-02T00:00:00.000Z', lateDueAt: '2026-10-04T00:00:00.000Z' });
    expect(submissionTiming(a, 0, new Date('2026-09-30T23:59:59Z')).status).toBe('on_time');
    expect(submissionTiming(a, 0, new Date('2026-10-02T00:00:00Z')).status).toBe('late');
    expect(submissionTiming(a, 0, new Date('2026-10-03T00:00:01Z'))).toMatchObject({ status: 'closed', reason: 'late_cutoff_passed' });
    expect(submissionTiming({ ...a, allow_late: 0 }, 0, new Date('2026-10-02T00:00:00Z'))).toMatchObject({ status: 'closed', reason: 'late_not_allowed' });
    expect(submissionTiming(a, 48 * hour, new Date('2026-10-02T00:00:00Z')).status).toBe('on_time');
  });
  it('explains why a student can no longer submit', () => {
    expect(closedReason(a, 0, new Date('2026-09-01T00:00:00Z'))).toBeNull();
    expect(closedReason(a, 0, new Date('2026-10-05T00:00:00Z'))).toBe('late_cutoff_passed');
    expect(closedReason({ ...a, allow_late: 0 }, 0, new Date('2026-10-02T00:00:00Z'))).toBe('deadline_passed');
    expect(closedReason({ ...a, state: 'closed', closed_at: 'x' }, 0, new Date('2026-09-01T00:00:00Z'))).toBe('closed_by_staff');
    expect(closedReason({ ...a, state: 'archived' }, 0, new Date('2026-09-01T00:00:00Z'))).toBe('archived');
  });
});

describe('release', () => {
  it('lets only admins create; validates dates and audience; hides drafts from students and TAs', async () => {
    const { user } = makeApp();
    const admin = user('admin@example.com');
    const ta = user('ta@example.edu', { staffRole: 'institute_ta' });
    const student = user('s@example.edu');
    expect((await ta.json('/api/assignments/manage', { method: 'POST', body: JSON.stringify(draft()) })).status).toBe(403);
    expect((await student.json('/api/assignments/manage')).status).toBe(403);
    let r = await admin.json('/api/assignments/manage', { method: 'POST', body: JSON.stringify(draft({ dueAt: at(-2 * hour) })) });
    expect(r.status).toBe(400);
    expect(r.body.message).toMatch(/due time/);
    r = await admin.json('/api/assignments/manage', { method: 'POST', body: JSON.stringify(draft({ audience: { type: 'institutes', institutes: ['mit'] } })) });
    expect(r.status).toBe(400);
    r = await admin.json('/api/assignments/manage', { method: 'POST', body: JSON.stringify(draft({ lateDueAt: at(48 * hour) })) });
    expect(r.status).toBe(400);
    expect(r.body.message).toMatch(/late/);
    r = await admin.json('/api/assignments/manage', { method: 'POST', body: JSON.stringify(draft()) });
    expect(r.status).toBe(201);
    expect(r.body.assignment).toMatchObject({ state: 'draft', maxPoints: '10.5', delivered: false, manageable: true, counts: { recipients: 0 }, audience: { type: 'everyone' } });
    expect(r.body.assignment.questions.map((q: any) => q.maxPoints)).toEqual(['6', '4.5']);
    const id = r.body.assignment.id;
    expect((await student.json(`/api/assignments/${id}`)).status).toBe(404);
    expect((await ta.json('/api/assignments/manage')).body.assignments).toEqual([]);
    expect((await student.json('/api/threads')).body.threads).toEqual([]);
  });

  it('publishes to the audience, seeds each chat, lists it in the sidebar, and keeps drafts and other institutes out', async () => {
    const { user, deps } = makeApp();
    const admin = user('admin@example.com');
    const demo = user('s@example.edu', { nickname: 'Sam' });
    const north = user('t@north.example.edu', { affiliation: 'north' });
    const ta = user('ta@example.edu', { staffRole: 'institute_ta' });
    const created = await admin.json('/api/assignments/manage', { method: 'POST', body: JSON.stringify(draft({ audience: { type: 'institutes', institutes: ['demo'] } })) });
    const id = created.body.assignment.id as number;
    const published = await admin.json(`/api/assignments/manage/${id}/publish`, { method: 'POST' });
    expect(published.status).toBe(200);
    expect(published.body.assignment).toMatchObject({ state: 'published', delivered: true });
    // Everyone at DEMO, staff included (as v1 delivered), gets a chat; the NORTH student does not.
    expect(published.body.delivered).toBe(3);
    const threads = (await demo.json('/api/threads')).body.threads;
    expect(threads).toHaveLength(1);
    expect(threads[0]).toMatchObject({ title: 'Problem set 1', archived: false, assignment: { id, submissionStatus: 'not_submitted', canSubmit: true, closed: false, autoArchived: false } });
    expect((await north.json('/api/threads')).body.threads).toEqual([]);
    const detail = (await demo.json(`/api/threads/${threads[0].id}`)).body;
    expect(detail.messages).toHaveLength(1);
    expect(detail.messages[0]).toMatchObject({ role: 'assistant', status: 'complete' });
    expect(detail.messages[0].content).toContain('# Problem set 1');
    expect(detail.messages[0].content).toContain('### 2. Residuals (4.5 points)');
    expect(detail.messages[0].content).not.toContain('Never write');
    // The student's view.
    const mine = (await demo.json(`/api/assignments/${id}`)).body.assignment;
    expect(mine).toMatchObject({ rootChatId: threads[0].id, maxPoints: '10.5', submissionStatus: 'not_submitted', canSubmit: true, extensionMillis: 0, latestSubmission: null, allowResubmission: true });
    expect(mine).not.toHaveProperty('aiInstructions');
    expect(mine.uploadPolicy).toEqual({ maxFiles: 1, maxBytes: 20 * 1024 * 1024 });
    expect((await north.json(`/api/assignments/${id}`)).status).toBe(404);
    // Publishing again is idempotent, and the TA now sees it with only their institute's students counted.
    expect((await admin.json(`/api/assignments/manage/${id}/publish`, { method: 'POST' })).body.delivered).toBe(0);
    const taView = await ta.json(`/api/assignments/manage/${id}`);
    expect(taView.status).toBe(200);
    expect(taView.body.assignment).toMatchObject({ manageable: false, aiInstructions: null, audience: null, counts: { recipients: 1, submitted: 0, missing: 1 } });
    expect(taView.body.recipients.map((r: any) => r.email)).toEqual(['s@example.edu']);
    expect(taView.body.assignment.myChatId).toBe(deps.threads.assignmentChatFor(id, ta.id)!.id);
    // A late joiner is delivered on the next sweep; a student outside the audience still is not.
    const late = user('late@example.edu');
    deliverDueAssignments(deps);
    expect((await late.json('/api/threads')).body.threads).toHaveLength(1);
    expect((await north.json('/api/threads')).body.threads).toEqual([]);
    // Assignment chats cannot be deleted.
    expect((await demo.json(`/api/threads/${threads[0].id}`, { method: 'DELETE' })).status).toBe(409);
  });

  it('waits for the release time, then delivers on the sweep', async () => {
    const { user, deps } = makeApp();
    const admin = user('admin@example.com');
    const student = user('s@example.edu');
    const id = (await admin.json('/api/assignments/manage', { method: 'POST', body: JSON.stringify(draft({ releaseAt: at(hour), dueAt: at(48 * hour) })) })).body.assignment.id;
    const published = await admin.json(`/api/assignments/manage/${id}/publish`, { method: 'POST' });
    expect(published.body.delivered).toBe(0);
    expect(published.body.assignment.delivered).toBe(false);
    expect((await student.json('/api/threads')).body.threads).toEqual([]);
    deps.db.prepare('UPDATE assignments SET release_at = ? WHERE id = ?').run(at(-1000), id);
    deliverDueAssignments(deps);
    expect((await student.json('/api/threads')).body.threads[0].assignment.id).toBe(id);
  });

  it('edits, closes, archives and deletes with the lifecycle rules', async () => {
    const { user } = makeApp();
    const admin = user('admin@example.com');
    const student = user('s@example.edu');
    const id = (await admin.json('/api/assignments/manage', { method: 'POST', body: JSON.stringify(draft()) })).body.assignment.id;
    let r = await admin.json(`/api/assignments/manage/${id}`, { method: 'PUT', body: JSON.stringify(draft({ title: 'Problem set 1b', questions: [{ title: 'Only', prompt: '', maxPointsMilli: '3' }] })) });
    expect(r.body.assignment).toMatchObject({ title: 'Problem set 1b', maxPoints: '3', definitionVersion: 2 });
    expect(r.body.assignment.questions).toHaveLength(1);
    expect((await admin.json(`/api/assignments/manage/${id}/close`, { method: 'POST' })).status).toBe(409);
    await admin.json(`/api/assignments/manage/${id}/publish`, { method: 'POST' });
    expect((await admin.json(`/api/assignments/manage/${id}`, { method: 'DELETE' })).status).toBe(409);
    // After release the release time is frozen, everything else follows.
    r = await admin.json(`/api/assignments/manage/${id}`, { method: 'PUT', body: JSON.stringify(draft({ releaseAt: at(5 * hour), dueAt: at(72 * hour), allowLate: true, lateDueAt: at(96 * hour) })) });
    expect(r.status).toBe(200);
    expect(new Date(r.body.assignment.releaseAt).getTime()).toBeLessThan(Date.now());
    expect(r.body.assignment.allowLate).toBe(true);
    expect((await student.json(`/api/assignments/${id}`)).body.assignment.effectiveLateDueAt).toBeTruthy();
    r = await admin.json(`/api/assignments/manage/${id}/close`, { method: 'POST' });
    expect(r.body.assignment.state).toBe('closed');
    expect((await student.json(`/api/assignments/${id}`)).body.assignment).toMatchObject({ canSubmit: false, closed: true, closedReason: 'closed_by_staff', autoArchived: false });
    expect((await student.json('/api/threads')).body.threads[0].archived).toBe(false);
    r = await admin.json(`/api/assignments/manage/${id}/archive`, { method: 'POST' });
    expect(r.body.assignment.state).toBe('archived');
    expect((await student.json('/api/threads')).body.threads[0]).toMatchObject({ archived: true, assignment: { autoArchived: true } });
    expect((await admin.json(`/api/assignments/manage/${id}`, { method: 'PUT', body: JSON.stringify(draft()) })).status).toBe(409);
    const draftId = (await admin.json('/api/assignments/manage', { method: 'POST', body: JSON.stringify(draft()) })).body.assignment.id;
    expect((await admin.json(`/api/assignments/manage/${draftId}`, { method: 'DELETE' })).status).toBe(200);
    expect((await admin.json(`/api/assignments/manage/${draftId}`)).status).toBe(404);
  });

  it('refuses to publish to an empty audience', async () => {
    const { user } = makeApp();
    const admin = user('admin@example.com');
    const id = (await admin.json('/api/assignments/manage', { method: 'POST', body: JSON.stringify(draft({ audience: { type: 'users', emails: ['nobody@example.edu'] } })) })).body.assignment.id;
    const r = await admin.json(`/api/assignments/manage/${id}/publish`, { method: 'POST' });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('no_recipients');
  });
});

describe('submission', () => {
  const SHA = 'b'.repeat(40);
  /** A released assignment, a student who holds a course repository, and `handIn`: a complete submission form with fields to override. */
  async function released(over: Record<string, unknown> = {}) {
    const ctx = makeApp();
    const admin = ctx.user('admin@example.com');
    const student = ctx.user('s@example.edu', { nickname: 'Sam' });
    const id = (await admin.json('/api/assignments/manage', { method: 'POST', body: JSON.stringify(draft(over)) })).body.assignment.id as number;
    await admin.json(`/api/assignments/manage/${id}/publish`, { method: 'POST' });
    const chatId = ctx.deps.threads.assignmentChatFor(id, student.id)!.id;
    ctx.deps.db.prepare(`INSERT INTO github_repositories (github_repo_id, owner, name, full_name, html_url, clone_url) VALUES (1, 'org', 'coursedock-s-hw', 'org/coursedock-s-hw', 'https://x/org/coursedock-s-hw', 'https://x/org/coursedock-s-hw.git')`).run();
    ctx.deps.db.prepare('INSERT INTO github_repository_users (repository_id, user_id, permission) VALUES (1, ?, ?)').run(student.id, 'maintain');
    const handIn = (fields: Record<string, string> = {}, files: Array<[name: string, bytes: Buffer | string]> = [['report.pdf', '%PDF-1.4 fake']]) =>
      form({ repositoryName: 'org/coursedock-s-hw', commitSha: SHA, ...fields }, files);
    return { ...ctx, admin, student, id, chatId, handIn };
  }

  it('freezes the transcript, the named commit and the report as one version with a receipt, and never the working tree', async () => {
    const { deps, student, admin, id, chatId, user, handIn } = await released();
    deps.messages.insertUser(chatId, student.id, 'Here is my attempt');
    const ws = workspaceDirFor(deps.env.dataDir, chatId, student.id);
    fs.mkdirSync(path.join(ws, 'analysis'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'analysis/model.py'), 'print(1)\n');
    const r = await student.json(`/api/assignments/${id}/submissions`, { method: 'POST', body: handIn({ note: 'First go' }) });
    expect(r.status).toBe(201);
    const s = r.body.submission;
    expect(s).toMatchObject({ version: 1, status: 'on_time', active: true, note: 'First go', receipt: `A${id}-S${s.id}-V1`, repository: { fullName: 'org/coursedock-s-hw', commitSha: SHA, branch: null, captureMode: 'reference' } });
    expect(s.artifacts.map((a: any) => [a.kind, a.name, a.source])).toEqual([['attachment', 'report.pdf', 'direct_upload'], ['repository_commit', `org/coursedock-s-hw@${SHA}`, 'repository_commit']]);
    expect(s.artifacts[0]).toMatchObject({ size: 13, mime: 'application/pdf', sha256: expect.any(String), downloadUrl: expect.stringContaining('/artifacts/') });
    expect(s.artifacts[1].downloadUrl).toBeNull();
    // On disk: the report and the manifest, nothing from the working directory.
    const row = deps.assignments.getSubmission(s.id)!;
    expect(fs.readdirSync(row.snapshot_dir).sort()).toEqual(['attachments', 'v2-manifest.json']);
    expect(fs.readdirSync(path.join(dataDir, 'assignment-submission-staging'))).toEqual([]);
    // The transcript snapshot: the seeded opening message is staff, the student's message is theirs.
    const full = (await student.json(`/api/assignments/${id}/submissions/${s.id}`)).body.submission;
    expect(full.transcript).toHaveLength(1);
    expect(full.transcript[0].messages.map((m: any) => m.authorType)).toEqual(['staff', 'student']);
    // Standing and sidebar follow.
    expect((await student.json(`/api/assignments/${id}`)).body.assignment).toMatchObject({ submissionStatus: 'submitted_on_time', canSubmit: true, latestSubmission: { version: 1, receipt: s.receipt } });
    expect((await student.json('/api/threads')).body.threads[0]).toMatchObject({ archived: false, assignment: { submissionStatus: 'submitted_on_time', autoArchived: false } });
    // Downloads: the owner, an admin and the institute's TA; not a classmate or another institute's TA.
    const url = s.artifacts[0].downloadUrl as string;
    const mine = await student.call(url);
    expect(mine.status).toBe(200);
    expect(await mine.text()).toBe('%PDF-1.4 fake');
    expect(mine.headers.get('content-type')).toBe('application/pdf');
    const consumed = async (r: Response) => { await r.arrayBuffer(); return r.status; };
    expect(await consumed(await admin.call(url))).toBe(200);
    expect(await consumed(await user('ta@example.edu', { staffRole: 'institute_ta' }).call(url))).toBe(200);
    expect((await user('ta@north.example.edu', { staffRole: 'institute_ta', affiliation: 'north' }).call(url)).status).toBe(404);
    expect((await user('peer@example.edu').call(url)).status).toBe(404);
    // Staff roster shows the receipt.
    const roster = (await admin.json(`/api/assignments/manage/${id}`)).body;
    expect(roster.assignment.counts).toEqual({ recipients: 1, submitted: 1, onTime: 1, late: 0, missing: 0, scored: 0, regradesOpen: 0 });
    expect(roster.recipients[0]).toMatchObject({ email: 's@example.edu', displayName: 'Sam', latest: { version: 1, status: 'on_time', artifactCount: 2 } });
  });

  it('pre-fills the chat\'s last push and records the branch when the named repository is the bound one', async () => {
    const { deps, student, id, chatId, handIn } = await released();
    deps.db.prepare(`INSERT INTO chat_repositories (chat_id, repository_id, branch_name, last_commit_sha) VALUES (?, 1, 'codex/b', ?)`).run(chatId, 'a'.repeat(40));
    expect((await student.json(`/api/assignments/${id}`)).body.assignment.repository).toEqual({ fullName: 'org/coursedock-s-hw', branch: 'codex/b', lastCommitSha: 'a'.repeat(40) });
    const s = (await student.json(`/api/assignments/${id}/submissions`, { method: 'POST', body: handIn({ commitSha: 'a'.repeat(40) }) })).body.submission;
    expect(s.repository).toEqual({ fullName: 'org/coursedock-s-hw', commitSha: 'a'.repeat(40), branch: 'codex/b', captureMode: 'reference' });
    // Omitting the repository submits only the report and transcript, even with a binding.
    const r = await student.json(`/api/assignments/${id}/submissions`, { method: 'POST', body: form({}, [['report.pdf', '%PDF-1.4 fake']]) });
    expect(r.status).toBe(201);
    expect(r.body.submission.repository).toBeNull();
    expect(r.body.submission.artifacts.some((a: { kind: string }) => a.kind === 'repository_commit')).toBe(false);
  });

  it('checks the named commit through the connector and refuses other people\'s repositories and half-filled fields', async () => {
    const { deps, student, id, handIn } = await released();
    const post = (body: FormData) => student.json(`/api/assignments/${id}/submissions`, { method: 'POST', body });
    const asked: string[] = [];
    deps.connectors.register({
      id: 'fake', label: 'Fake', status: () => ({ id: 'fake', label: 'Fake', configured: true }), accountFor: () => null, connectUrl: () => '', handleCallback: async () => 'ok', refresh: async () => null, disconnect: () => {}, prepareTurn: async () => null,
      verifyCommit: async ({ fullName, commitSha }) => { asked.push(`${fullName}@${commitSha}`); return commitSha.startsWith('ffffffff') ? 'missing' : 'found'; },
    });
    // By bare name, upper-cased SHA: resolved through the student's own assignments and normalised.
    const ok = await post(handIn({ repositoryName: 'coursedock-s-hw', commitSha: SHA.toUpperCase() }));
    expect(ok.status).toBe(201);
    expect(ok.body.submission.repository).toEqual({ fullName: 'org/coursedock-s-hw', commitSha: SHA, branch: null, captureMode: 'reference' });
    expect(asked).toEqual([`org/coursedock-s-hw@${SHA}`]);
    // A commit GitHub does not know is refused, and nothing is recorded.
    const missing = await post(handIn({ commitSha: 'f'.repeat(40) }));
    expect(missing.status).toBe(400);
    expect(missing.body.error).toBe('commit_not_found');
    // Someone else's repository is not an option, by name or by full name.
    deps.db.prepare(`INSERT INTO github_repositories (github_repo_id, owner, name, full_name, html_url, clone_url) VALUES (3, 'org', 'coursedock-other', 'org/coursedock-other', 'https://y', 'https://y.git')`).run();
    const theirs = await post(handIn({ repositoryName: 'org/coursedock-other' }));
    expect(theirs.status).toBe(403);
    expect(theirs.body.error).toBe('repository_not_assigned');
    expect((await post(handIn({ repositoryName: 'coursedock-other' }))).status).toBe(403);
    // Half-filled or malformed fields are refused before anything is staged.
    expect((await post(handIn({ commitSha: '' }))).body.error).toBe('invalid_commit');
    expect((await post(handIn({ repositoryName: '' }))).body.error).toBe('invalid_repository');
    expect((await post(handIn({ commitSha: 'abc123' }))).body.error).toBe('invalid_commit');
    // Only the one successful version exists.
    const subs = (await student.json(`/api/assignments/${id}/submissions`)).body.submissions;
    expect(subs.map((x: any) => [x.active, x.repository.commitSha])).toEqual([[true, SHA]]);
  });

  it('records the commit with a warning when no connector can verify it, as v1 did', async () => {
    const { deps, student, id, handIn } = await released();
    const r = await student.json(`/api/assignments/${id}/submissions`, { method: 'POST', body: handIn() });
    expect(r.status).toBe(201);
    expect(r.body.submission.repository.commitSha).toBe(SHA);
    const row = deps.assignments.getSubmission(r.body.submission.id)!;
    const manifest = JSON.parse(fs.readFileSync(path.join(row.snapshot_dir, 'v2-manifest.json'), 'utf8'));
    expect(manifest.warnings.some((w: string) => /without verification/.test(w))).toBe(true);
  });

  it('requires exactly one report of any format within the size cap', async () => {
    const { student, id, handIn } = await released();
    const post = (body: FormData) => student.json(`/api/assignments/${id}/submissions`, { method: 'POST', body });
    expect((await student.json(`/api/assignments/${id}`)).body.assignment.uploadPolicy).toEqual({ maxFiles: 1, maxBytes: 20 * 1024 * 1024 });
    let r = await post(handIn({}, []));
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('report_required');
    r = await post(handIn({}, [['a.pdf', 'x'], ['b.pdf', 'y']]));
    expect(r.body.error).toBe('one_report');
    r = await post(handIn({}, [['empty.pdf', '']]));
    expect(r.body.error).toBe('report_empty');
    r = await post(handIn({}, [['big.pdf', Buffer.alloc(20 * 1024 * 1024 + 1)]]));
    expect(r.status).toBe(413);
    expect(r.body.error).toBe('file_too_large');
    r = await post(handIn({ note: 'x'.repeat(2001) }));
    expect(r.body.error).toBe('invalid_submission_note');
    expect((await student.json(`/api/assignments/${id}/submissions`)).body.submissions).toEqual([]);
    // Any format goes: the report is stored as it came and served as an attachment.
    r = await post(handIn({}, [['answers.tex', '\\documentclass{article}']]));
    expect(r.status).toBe(201);
    expect(r.body.submission.artifacts[0]).toMatchObject({ name: 'answers.tex', mime: 'application/octet-stream', size: 23 });
    const dl = await student.call(r.body.submission.artifacts[0].downloadUrl);
    expect(dl.headers.get('content-disposition')).toContain('attachment');
    expect(await dl.text()).toBe('\\documentclass{article}');
  });

  it('applies the resubmission, deadline, late and extension rules and archives the chat once closed and handed in', async () => {
    const { deps, student, admin, id, handIn } = await released({ allowResubmission: false });
    expect((await student.json(`/api/assignments/${id}/submissions`, { method: 'POST', body: handIn() })).status).toBe(201);
    let r = await student.json(`/api/assignments/${id}/submissions`, { method: 'POST', body: handIn() });
    expect(r.status).toBe(409);
    expect(r.body.error).toBe('resubmission_not_allowed');
    expect((await student.json(`/api/assignments/${id}`)).body.assignment).toMatchObject({ canSubmit: false, closed: false });
    // Allow resubmission, move the deadline into the past: closed for the student, and the chat archives itself.
    await admin.json(`/api/assignments/manage/${id}`, { method: 'PUT', body: JSON.stringify(draft({ allowResubmission: true })) });
    deps.db.prepare('UPDATE assignments SET due_at = ? WHERE id = ?').run(at(-hour), id);
    r = await student.json(`/api/assignments/${id}/submissions`, { method: 'POST', body: handIn() });
    expect(r.body.error).toBe('late_not_allowed');
    expect((await student.json('/api/threads')).body.threads[0]).toMatchObject({ archived: true, assignment: { closed: true, autoArchived: true, submissionStatus: 'submitted_on_time' } });
    // An extension reopens it; the next version is on time and supersedes the first.
    expect((await admin.json(`/api/assignments/manage/${id}/extensions/${student.id}`, { method: 'PUT', body: JSON.stringify({ extensionMillis: 3 * hour }) })).status).toBe(200);
    expect((await student.json('/api/threads')).body.threads[0]).toMatchObject({ archived: false, assignment: { closed: false, canSubmit: true } });
    r = await student.json(`/api/assignments/${id}/submissions`, { method: 'POST', body: handIn({ note: 'v2' }) });
    expect(r.status).toBe(201);
    expect(r.body.submission).toMatchObject({ version: 2, status: 'on_time' });
    const history = (await student.json(`/api/assignments/${id}/submissions`)).body.submissions;
    expect(history.map((s: any) => [s.version, s.active])).toEqual([[2, true], [1, false]]);
    expect(history[1].supersededAt).toBeTruthy();
    // Late work: allowed until the late cutoff, and labelled late.
    await admin.json(`/api/assignments/manage/${id}/extensions/${student.id}`, { method: 'DELETE' });
    await admin.json(`/api/assignments/manage/${id}`, { method: 'PUT', body: JSON.stringify(draft({ allowResubmission: true, allowLate: true, lateDueAt: at(48 * hour) })) });
    deps.db.prepare('UPDATE assignments SET due_at = ? WHERE id = ?').run(at(-hour), id);
    r = await student.json(`/api/assignments/${id}/submissions`, { method: 'POST', body: handIn() });
    expect(r.body.submission).toMatchObject({ version: 3, status: 'late' });
    expect((await student.json('/api/threads')).body.threads[0]).toMatchObject({ archived: false, assignment: { submissionStatus: 'submitted_late', closed: false } });
    deps.db.prepare('UPDATE assignments SET late_due_at = ? WHERE id = ?').run(at(-1000), id);
    r = await student.json(`/api/assignments/${id}/submissions`, { method: 'POST', body: handIn() });
    expect(r.body.error).toBe('late_cutoff_passed');
    expect((await student.json(`/api/assignments/${id}`)).body.assignment.closedReason).toBe('late_cutoff_passed');
    // A student who never submitted stays in the Assignments section after the deadline.
    const idle = user2(deps, 's2@example.edu');
    deliverDueAssignments(deps);
    expect((await idle.json('/api/threads')).body.threads[0]).toMatchObject({ archived: false, assignment: { closed: true, autoArchived: false, submissionStatus: 'not_submitted' } });
  });

  it('refuses while the chat is answering', async () => {
    const { deps, student, id, chatId, handIn } = await released();
    deps.broker.create('attempt-1', chatId, student.id, new AbortController());
    const r = await student.json(`/api/assignments/${id}/submissions`, { method: 'POST', body: handIn() });
    expect(r.status).toBe(409);
    expect(r.body.error).toBe('turn_in_progress');
    expect((await student.json(`/api/assignments/${id}`)).body.assignment).toMatchObject({ running: true, canSubmit: false });
    deps.broker.end('attempt-1');
  });
});

/** A second account on an app whose `user` helper is out of scope: same cookie mechanics. */
function user2(deps: AppDeps, email: string) {
  const id = deps.users.create({ email, passwordHash: bcrypt.hashSync('pass1234', 4), affiliation: 'demo' });
  const cookie = `tabot_token=${deps.tokens.issue(id)}`;
  const { app } = createApp(deps);
  return { id, json: async (url: string, init: RequestInit = {}) => { const r = await app.request(url, { ...init, headers: { cookie } }); return { status: r.status, body: await r.json().catch(() => ({})) as any }; } };
}

describe('v1 records', () => {
  it('accepts an assignment v1 released through an announcement, with its chat and its submission', async () => {
    const { deps, user } = makeApp();
    const admin = user('admin@example.com');
    const student = user('s@example.edu');
    const other = user('o@example.edu');
    // What v1 wrote: audience with a label, an announcement, a delivery, the seeded chat, a submission with snapshot rows and no v2 manifest.
    const aid = Number(deps.db.prepare(`INSERT INTO assignments (created_by, title, instructions, ai_instructions, state, release_at, due_at, allow_late, allow_resubmission, audience_json, max_points_milli, published_at)
      VALUES (?, 'Legacy PS0', 'Do the thing.', 'Be strict.', 'published', ?, ?, 0, 1, '{"type":"users","emails":["s@example.edu"],"label":"Individuals: s@example.edu"}', 10000, ?)`).run(admin.id, at(-48 * hour), at(24 * hour), at(-48 * hour)).lastInsertRowid);
    deps.db.prepare(`INSERT INTO assignment_questions (id, assignment_id, title, prompt, max_points_milli, sort_order) VALUES ('question_a', ?, 'Q1', 'Do it', 10000, 0)`).run(aid);
    deps.db.prepare(`INSERT INTO rubric_criteria (id, assignment_id, question_id, title, description, max_points_milli, sort_order) VALUES ('criterion_a', ?, 'question_a', 'Correct', 'It works', 10000, 0)`).run(aid);
    const annId = Number(deps.db.prepare(`INSERT INTO announcements (user_id, title, content, assignment_id) VALUES (?, 'Legacy PS0', 'Do the thing.', ?)`).run(admin.id, aid).lastInsertRowid);
    deps.db.prepare('UPDATE assignments SET announcement_id = ? WHERE id = ?').run(annId, aid);
    const chatId = Number(deps.db.prepare(`INSERT INTO chats (user_id, title, announcement_id, announcement_ai_enabled, assignment_id) VALUES (?, 'Legacy PS0', ?, 1, ?)`).run(student.id, annId, aid).lastInsertRowid);
    deps.db.prepare(`INSERT INTO messages (chat_id, role, content) VALUES (?, 'assistant', 'Do the thing.')`).run(chatId);
    deps.db.prepare(`INSERT INTO announcement_deliveries (announcement_id, user_id, chat_id, status, attempts, delivered_at) VALUES (?, ?, ?, 'delivered', 1, datetime('now'))`).run(annId, student.id, chatId);
    const sid = Number(deps.db.prepare(`INSERT INTO assignment_submissions (assignment_id, user_id, version, root_chat_id, status, submitted_at, snapshot_dir) VALUES (?, ?, 1, ?, 'on_time', ?, '/nonexistent/v1')`).run(aid, student.id, chatId, at(-hour)).lastInsertRowid);
    const scid = Number(deps.db.prepare(`INSERT INTO submission_snapshot_chats (submission_id, source_chat_id, title, sort_order) VALUES (?, ?, 'Legacy PS0', 0)`).run(sid, chatId).lastInsertRowid);
    deps.db.prepare(`INSERT INTO submission_snapshot_messages (id, submission_id, snapshot_chat_id, source_message_id, role, author_type, content, created_at, sort_order) VALUES ('message_1', ?, ?, 1, 'assistant', 'staff', 'Do the thing.', ?, 0)`).run(sid, scid, at(-2 * hour));
    deps.db.prepare(`INSERT INTO submission_artifacts (id, submission_id, source_attachment_id, kind, name, mime, size, stored_path, sha256, sort_order) VALUES ('artifact_1', ?, 'att_1', 'attachment', 'old.pdf', 'application/pdf', 3, '/nonexistent/v1/old.pdf', 'abc', 0)`).run(sid);

    const threads = (await student.json('/api/threads')).body.threads;
    expect(threads).toHaveLength(1);
    expect(threads[0]).toMatchObject({ id: chatId, title: 'Legacy PS0', archived: false, assignment: { id: aid, submissionStatus: 'submitted_on_time', canSubmit: true } });
    expect((await other.json('/api/threads')).body.threads).toEqual([]);
    const mine = (await student.json(`/api/assignments/${aid}`)).body.assignment;
    expect(mine).toMatchObject({ rootChatId: chatId, maxPoints: '10', latestSubmission: { version: 1, receipt: `A${aid}-S${sid}-V1` } });
    const history = (await student.json(`/api/assignments/${aid}/submissions`)).body.submissions;
    expect(history[0].artifacts[0]).toMatchObject({ name: 'old.pdf', source: 'assignment_chat', downloadUrl: expect.stringContaining('artifact_1') });
    expect((await student.call(history[0].artifacts[0].downloadUrl)).status).toBe(404); // the file is not on this disk
    const full = (await admin.json(`/api/assignments/${aid}/submissions/${sid}`)).body.submission;
    expect(full.transcript[0].messages[0]).toMatchObject({ authorType: 'staff', content: 'Do the thing.' });
    // Staff see it, with the legacy delivery marked; the sweep leaves v1's delivery alone but adds nobody outside the audience.
    const staff = (await admin.json('/api/assignments/manage')).body.assignments[0];
    expect(staff).toMatchObject({ id: aid, legacyAnnouncementId: annId, delivered: true, audience: { type: 'users', emails: ['s@example.edu'] }, counts: { recipients: 1, submitted: 1 } });
    deliverDueAssignments(deps);
    expect(deps.threads.assignmentChats(aid)).toHaveLength(1);
    // A new version through v2 supersedes the v1 one.
    deps.db.prepare(`INSERT INTO github_repositories (github_repo_id, owner, name, full_name, html_url, clone_url) VALUES (9, 'org', 'legacy-hw', 'org/legacy-hw', 'https://x', 'https://x.git')`).run();
    deps.db.prepare('INSERT INTO github_repository_users (repository_id, user_id, permission) VALUES (1, ?, ?)').run(student.id, 'maintain');
    const r = await student.json(`/api/assignments/${aid}/submissions`, { method: 'POST', body: form({ note: 'from v2', repositoryName: 'legacy-hw', commitSha: 'c'.repeat(40) }, [['report.pdf', '%PDF-1.4']]) });
    expect(r.status).toBe(201);
    expect(r.body.submission.version).toBe(2);
    expect(deps.assignments.getSubmission(sid)!.superseded_at).toBeTruthy();
  });
});

describe('model instructions', () => {
  it('give the model the brief and the confidential guidance', () => {
    const a = { id: 1, title: 'PS1', instructions: 'Fit a model.', ai_instructions: 'Never write the code.' } as any;
    const text = assignmentInstructions(a, [{ id: 'q', assignment_id: 1, title: 'Fit', prompt: 'Fit it.', max_points_milli: 2500, sort_order: 0, is_bonus: 0 }, { id: 'b', assignment_id: 1, title: 'Extra', prompt: '', max_points_milli: 1000, sort_order: 1, is_bonus: 1 }]);
    expect(text).toContain('"PS1"');
    expect(text).toContain('> Fit a model.');
    expect(text).toContain('### 1. Fit (2.5 points)');
    expect(text).toContain('### 2. Extra (1 bonus points)');
    expect(text).toContain('Never write the code.');
    expect(text).toContain('confidential');
    expect(text).toContain('committed and pushed');
    expect(assignmentInstructions({ ...a, ai_instructions: null }, [])).not.toContain('Guidance from the course staff');
  });
});
