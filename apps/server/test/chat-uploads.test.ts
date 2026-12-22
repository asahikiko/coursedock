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
import { EventBus } from '../src/events/bus.ts';
import { ConnectorRegistry } from '../src/connectors/index.ts';
import { createApp } from '../src/app.ts';
import { HARNESSES } from '../src/harness/index.ts';
import type { AgentHarness, TurnContext } from '../src/harness/types.ts';
import { workspaceDirFor } from '../src/sandbox/workspace.ts';
import { attachmentsRepo } from '../src/db/attachments.ts';
import type { AppDeps } from '../src/deps.ts';

let dataDir: string;
const realCodex = HARNESSES.codex!;
beforeAll(() => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'd8upload-')); });
afterAll(() => { HARNESSES.codex = realCodex; fs.rmSync(dataDir, { recursive: true, force: true }); });

function makeApp(extra: Record<string, string> = {}) {
  const env = loadEnv({ DATA_DIR: dataDir, CONFIG_DIR: path.join(import.meta.dirname, 'fixtures/config-fake'), ADMIN_EMAILS: 'admin@example.com', SANDBOX_MODE: 'none', FAKE_API_KEY: 'k', RELAY_PORT: '3100', TURN_TIMEOUT_MS: '20000', ...extra });
  const config = loadCourseConfig(env.configDir, { FAKE_API_KEY: 'k' });
  const db = openMemoryDatabase();
  const deps: AppDeps = {
    env, config, db,
    users: usersRepo(db), tokens: tokensRepo(db), threads: threadsRepo(db), messages: messagesRepo(db), usage: usageRepo(db),
    courseInfo: courseInfoRepo(db), library: libraryRepo(db), announcements: announcementsRepo(db), assignments: assignmentsRepo(db), groups: groupsRepo(db), apiKeys: apiKeysRepo(db), scores: scoresRepo(db),
    avatars: createAvatarStore(dataDir),
    grants: new RelayGrants(), broker: new TurnBroker(), bus: new EventBus(), connectors: new ConnectorRegistry(), attempts: new AttemptRegistry(),
  };
  const { app } = createApp(deps);
  const hash = bcrypt.hashSync('pass1234', 4);
  const user = (email: string) => {
    const id = deps.users.create({ email, passwordHash: hash, affiliation: 'demo' });
    const cookie = `tabot_token=${deps.tokens.issue(id)}`;
    const raw = (url: string, init: RequestInit = {}) => app.request(url, { ...init, headers: { cookie, ...(typeof init.body === 'string' ? { 'content-type': 'application/json' } : {}), ...(init.headers ?? {}) } });
    const json = async (url: string, init: RequestInit = {}) => { const r = await raw(url, init); return { status: r.status, body: await r.json().catch(() => ({})) as any }; };
    return { id, raw, json, post: (url: string, body: unknown) => json(url, { method: 'POST', body: JSON.stringify(body) }) };
  };
  return { deps, user };
}

/** A multipart message: text fields plus `files`. */
function multipart(fields: Record<string, string>, files: Array<{ name: string; bytes: Buffer | string; type?: string }>): FormData {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  for (const f of files) form.append('files', new File([f.bytes], f.name, { type: f.type ?? 'application/octet-stream' }), f.name);
  return form;
}

const until = (check: () => boolean) => new Promise<void>((resolve, reject) => {
  const started = Date.now();
  const t = setInterval(() => {
    if (check()) { clearInterval(t); resolve(); }
    else if (Date.now() - started > 5_000) { clearInterval(t); reject(new Error('condition not met')); }
  }, 10);
});

describe('files sent with a chat message', () => {
  it('lands them in the workspace under uploads/, names them to the AI TA, and shows them on the message', async () => {
    const { deps, user } = makeApp();
    const alice = user('alice@example.edu');
    const thread = (await alice.post('/api/threads', { title: 'Data' })).body.thread;
    const seen: TurnContext[] = [];
    const fake: AgentHarness = {
      id: 'codex',
      prepare(ctx) { seen.push(ctx); return { argv: ['true'], env: {}, homeFiles: [], workspaceFiles: [] }; },
      async *run(ctx): AsyncGenerator<AgentEvent> {
        yield { type: 'turn_started', harness: 'codex', model: ctx.model.canonical };
        yield { type: 'text_delta', delta: 'looked' };
        yield { type: 'turn_completed', status: 'completed' };
      },
    };
    HARNESSES.codex = fake;

    const form = multipart({ content: 'Summarise the CSV and look at the plot' }, [
      { name: 'grades.csv', bytes: 'name,score\nann,9\n', type: 'text/csv' },
      { name: 'plot.png', bytes: Buffer.from('89504e470d0a1a0a', 'hex'), type: 'image/png' },
    ]);
    const res = await alice.raw(`/api/threads/${thread.id}/messages`, { method: 'POST', body: form });
    expect(res.status).toBe(200);
    await until(() => seen.length === 1);
    const dir = workspaceDirFor(dataDir, thread.id, alice.id);
    expect(fs.readFileSync(path.join(dir, 'uploads/grades.csv'), 'utf8')).toBe('name,score\nann,9\n');
    expect(fs.existsSync(path.join(dir, 'uploads/plot.png'))).toBe(true);
    // The prompt names the files where the harness can read them, and the image goes to the model as an image.
    expect(seen[0]!.prompt).toContain('Summarise the CSV');
    expect(seen[0]!.prompt).toContain('uploads/grades.csv (text/csv, 17 bytes)');
    expect(seen[0]!.imagePaths).toEqual([path.posix.join(dir, 'uploads/plot.png')]);
    await until(() => deps.messages.listForChat(thread.id).some((m) => m.role === 'assistant' && m.status === 'complete'));

    // The message carries its files: name, size, where they sit, and a download link that outlives the workspace copy.
    const detail = (await alice.json(`/api/threads/${thread.id}`)).body;
    const userMessage = detail.messages.find((m: any) => m.role === 'user');
    expect(userMessage.attachments.map((a: any) => [a.name, a.size, a.path])).toEqual([['grades.csv', 17, 'uploads/grades.csv'], ['plot.png', 8, 'uploads/plot.png']]);
    fs.rmSync(path.join(dir, 'uploads/grades.csv'));
    const download = await alice.raw(userMessage.attachments[0].url);
    expect(download.status).toBe(200);
    expect(await download.text()).toBe('name,score\nann,9\n');
    // Someone else's link to it is not found.
    const bob = user('bob@example.edu');
    expect((await bob.raw(userMessage.attachments[0].url)).status).toBe(404);

    // A later turn still hears about the earlier upload, and the workspace listing shows the folder's files.
    const again = await alice.raw(`/api/threads/${thread.id}/messages`, { method: 'POST', body: multipart({ content: 'and the plot?' }, []) });
    expect(again.status).toBe(200);
    await until(() => seen.length === 2);
    expect(seen[1]!.transcript[0]!.content).toContain('uploads/plot.png');
    expect(seen[1]!.imagePaths).toEqual([]);
    const listing = (await alice.json(`/api/threads/${thread.id}/files`)).body;
    expect(listing.files.map((f: any) => f.path)).toContain('uploads/plot.png');
  });

  it('refuses too many files, an oversized batch for the workspace, and leaves nothing behind when refused', async () => {
    const { deps, user } = makeApp({ SANDBOX_WORKSPACE_MAX_BYTES: '1000' });
    const alice = user('alice@example.edu');
    const thread = (await alice.post('/api/threads', { title: 'Limits' })).body.thread;
    const dir = workspaceDirFor(dataDir, thread.id, alice.id);
    fs.rmSync(path.join(dir, 'uploads'), { recursive: true, force: true }); // ids repeat across tests; the folder does not
    const durable = () => fs.readdirSync(path.join(dataDir, 'uploads')).length;
    const before = durable();
    const six = Array.from({ length: 6 }, (_, i) => ({ name: `f${i}.txt`, bytes: 'x' }));
    const many = await alice.json(`/api/threads/${thread.id}/messages`, { method: 'POST', body: multipart({ content: 'six' }, six) });
    expect(many.status).toBe(400);
    expect(many.body.error).toBe('too_many_files');
    const big = await alice.json(`/api/threads/${thread.id}/messages`, { method: 'POST', body: multipart({ content: 'big' }, [{ name: 'big.bin', bytes: Buffer.alloc(900) }, { name: 'more.bin', bytes: Buffer.alloc(200) }]) });
    expect(big.status).toBe(413);
    expect(big.body.error).toBe('workspace_full');
    expect(big.body.message).toContain('Workspace panel');
    expect(fs.existsSync(path.join(dir, 'uploads'))).toBe(false);
    expect(durable()).toBe(before);
    expect(deps.messages.listForChat(thread.id)).toHaveLength(0);
  });

  it('keeps the files with a post to people, and with the copies a branch inherits', async () => {
    const { deps, user } = makeApp();
    const alice = user('alice@example.edu');
    const post = (await alice.post('/api/threads', { visibility: 'course', content: 'Opening post' })).body.thread;
    const res = await alice.json(`/api/threads/${post.id}/messages`, { method: 'POST', body: multipart({ content: 'Does this look right?' }, [{ name: 'notes.md', bytes: '# hi', type: 'text/markdown' }, { name: 'notes.md', bytes: '# again', type: 'text/markdown' }]) });
    expect(res.status).toBe(201);
    // Two files of one name: the second is numbered in the workspace, both keep their own name for download.
    expect(res.body.message.attachments.map((a: any) => a.path)).toEqual(['uploads/notes.md', 'uploads/notes-2.md']);
    expect(fs.readFileSync(path.join(workspaceDirFor(dataDir, post.id, alice.id), 'uploads/notes-2.md'), 'utf8')).toBe('# again');

    const chat = (await alice.post('/api/threads', { title: 'Branchy' })).body.thread;
    const sent = await alice.json(`/api/threads/${chat.id}/messages`, { method: 'POST', body: multipart({ content: 'q1' }, [{ name: 'a.txt', bytes: 'a' }]) });
    // No harness answer is needed to branch: the note stands in for the reply.
    const a1 = deps.messages.insertNote(chat.id, 'a1');
    expect(sent.status).toBe(200);
    const branch = (await alice.post(`/api/threads/${chat.id}/branches`, { messageId: a1 })).body.thread;
    const inherited = (await alice.json(`/api/threads/${branch.id}`)).body.messages.find((m: any) => m.role === 'user');
    expect(inherited.inherited).toBe(true);
    expect(inherited.attachments.map((a: any) => a.name)).toEqual(['a.txt']);
    expect(attachmentsRepo(deps.db).ofMessage(inherited.id)[0]!.id).not.toBe(sent.body?.message?.attachments?.[0]?.id);
    const copy = await alice.raw(inherited.attachments[0].url);
    expect(copy.status).toBe(200);
    expect(await copy.text()).toBe('a');
  });
});
