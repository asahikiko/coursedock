import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { openMemoryDatabase } from '../src/db/index.ts';
import { createGithubConnector } from '../src/connectors/github/connector.ts';
import { startFakeGithub } from './fake-github.ts';
import { prepareCheckout, syncCheckout } from '../src/connectors/github/git.ts';

const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
let fake: Awaited<ReturnType<typeof startFakeGithub>>;
let dataDir: string;
const actor = (id: number) => ({ id, email: `u${id}@example.edu`, displayName: 'u', role: 'student' as const, institute: 'demo', instituteLabel: 'DEMO', enrollmentStatus: 'confirmed' as const, avatar: null });

function makeConnector(db: ReturnType<typeof openMemoryDatabase>, over: { adminEmails?: Set<string> } = {}) {
  const changes: Array<[number, number | undefined]> = [];
  const connector = createGithubConnector({
    db, dataDir, adminEmails: over.adminEmails ?? new Set(),
    env: { GITHUB_ORG: 'test-org', GITHUB_APP_ID: '1', GITHUB_APP_PRIVATE_KEY: privateKey, GITHUB_CLIENT_ID: 'cid', GITHUB_CLIENT_SECRET: 'sec', GITHUB_API_ROOT: `http://127.0.0.1:${fake.port}`, GITHUB_OAUTH_ROOT: `http://127.0.0.1:${fake.port}` },
    changed: (u, c) => changes.push([u, c]),
  });
  return { connector, changes };
}

beforeAll(async () => { fake = await startFakeGithub(); dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'd8gh-')); });
afterAll(async () => { await fake.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });

describe('GitHub connector', () => {
  it('links an identity through OAuth, enrols in the org, and never stores the user token', async () => {
    const db = openMemoryDatabase();
    db.prepare("INSERT INTO users (email, password_hash, affiliation) VALUES ('u1@example.edu', 'x', 'demo')").run();
    const { connector } = makeConnector(db);
    const url = new URL(connector.connectUrl(actor(1), 'http://app/cb'));
    expect(url.searchParams.get('client_id')).toBe('cid');
    const state = url.searchParams.get('state')!;
    expect(await connector.handleCallback({ state: 'wrong', code: 'good' }, 'http://app/cb')).toBe('expired');
    expect(await connector.handleCallback({ state, code: 'good' }, 'http://app/cb')).toBe('connected');
    expect(await connector.handleCallback({ state, code: 'good' }, 'http://app/cb')).toBe('expired'); // consumed, no replay
    const account = connector.accountFor(1)!;
    expect(account).toMatchObject({ handle: 'octo', state: 'active', externalId: '4242' });
    const cols = (db.prepare('PRAGMA table_info(github_accounts)').all() as Array<{ name: string }>).map((r) => r.name);
    expect(cols.some((c) => /token/i.test(c))).toBe(false);
    expect(fake.calls.some((c) => c.path === '/user' && c.auth === 'Bearer user-token')).toBe(true);
    expect(fake.calls.filter((c) => c.path.includes('/app/installations/')).every((c) => c.auth?.startsWith('Bearer ey'))).toBe(true);
  });

  it('verifies a named commit against GitHub and tells a missing one from an unreachable service', async () => {
    const db = openMemoryDatabase();
    const { connector } = makeConnector(db);
    db.prepare(`INSERT INTO github_repositories (github_repo_id, owner, name, full_name, html_url, clone_url) VALUES (5, 'test-org', 'coursedock-octo-hw2', 'test-org/coursedock-octo-hw2', 'https://x', 'https://x.git')`).run();
    await expect(connector.verifyCommit!({ fullName: 'TEST-ORG/coursedock-octo-hw2', commitSha: 'a'.repeat(40) })).resolves.toBe('found');
    await expect(connector.verifyCommit!({ fullName: 'test-org/coursedock-octo-hw2', commitSha: 'f'.repeat(40) })).resolves.toBe('missing');
    await expect(connector.verifyCommit!({ fullName: 'test-org/not-a-repo', commitSha: 'a'.repeat(40) })).resolves.toBe('missing');
  });

  it('creates a student repository with the prefixed name and refuses cross-owner bindings', async () => {
    const db = openMemoryDatabase();
    db.prepare("INSERT INTO users (email, password_hash, affiliation) VALUES ('u1@example.edu', 'x', 'demo')").run();
    db.prepare("INSERT INTO users (email, password_hash, affiliation) VALUES ('u2@example.edu', 'x', 'demo')").run();
    db.prepare("INSERT INTO github_accounts (user_id, github_user_id, github_login, org_membership_state) VALUES (1, 4242, 'octo', 'active')").run();
    const { connector } = makeConnector(db);
    const repo = await connector.repos.create(1, { name: 'My Project!' }) as any;
    expect(repo.full_name).toBe('test-org/coursedock-octo-my-project');
    await expect(connector.repos.create(1, { name: 'taken' })).rejects.toMatchObject({ status: 409 });
    const chat = Number(db.prepare("INSERT INTO chats (user_id, title) VALUES (1, 'c')").run().lastInsertRowid);
    const other = Number(db.prepare("INSERT INTO chats (user_id, title) VALUES (2, 'c')").run().lastInsertRowid);
    expect(connector.repos.bind(1, chat, repo.id)).toMatchObject({ full_name: repo.full_name, branch_name: `codex/user-1/chat-${chat}` });
    expect(() => connector.repos.bind(2, other, repo.id)).toThrow(/not assigned/);
    expect(() => connector.repos.bind(1, other, repo.id)).toThrow(/private chat/);
    expect(connector.repos.bind(1, chat, null)).toBeNull();
  });
});

describe('staff read access to student repositories', () => {
  type Db = ReturnType<typeof openMemoryDatabase>;
  const seedUser = (db: Db, email: string, over: { affiliation?: string | null; staff_role?: string } = {}) =>
    Number(db.prepare("INSERT INTO users (email, password_hash, affiliation, staff_role) VALUES (?, 'x', ?, ?)").run(email, ('affiliation' in over ? over.affiliation : 'demo') ?? null, over.staff_role ?? 'student').lastInsertRowid);
  const link = (db: Db, userId: number, login: string, over: { state?: string; orgRole?: string | null } = {}) =>
    db.prepare('INSERT INTO github_accounts (user_id, github_user_id, github_login, org_membership_state, org_role) VALUES (?, ?, ?, ?, ?)').run(userId, 1000 + userId, login, over.state ?? 'active', over.orgRole ?? null);
  const readers = (db: Db) => db.prepare('SELECT user_id, github_login, permission FROM github_repository_readers ORDER BY user_id').all();
  /** Collaborator calls since `from`, as "METHOD login permission". */
  const collaboratorCalls = (from: number) => fake.calls.slice(from).filter((c) => c.path.includes('/collaborators/')).map((c) => `${c.method} ${c.path.split('/collaborators/')[1]}${c.body?.permission ? ` ${c.body.permission}` : ''}`);

  it('grants pull on a new repository to its institute\'s TAs and the admins, never to other institutes, owners or the student', async () => {
    const db = openMemoryDatabase();
    const student = seedUser(db, 'u1@example.edu'); link(db, student, 'octo');
    const taDemo = seedUser(db, 'ta@example.edu', { staff_role: 'institute_ta' }); link(db, taDemo, 'ta-demo');
    const taNorth = seedUser(db, 'ta@north.example.edu', { affiliation: 'north', staff_role: 'institute_ta' }); link(db, taNorth, 'ta-north');
    const admin = seedUser(db, 'boss@example.edu'); link(db, admin, 'boss');
    const owner = seedUser(db, 'owner@example.edu'); link(db, owner, 'owner', { orgRole: 'admin' });
    seedUser(db, 'ta2@example.edu', { staff_role: 'institute_ta' }); // never linked
    const pending = seedUser(db, 'ta3@example.edu', { staff_role: 'institute_ta' }); link(db, pending, 'ta-pending', { state: 'pending' });
    const { connector } = makeConnector(db, { adminEmails: new Set(['boss@example.edu', 'owner@example.edu']) });
    const from = fake.calls.length;
    const repo = await connector.repos.create(student, { name: 'graded' }) as any;
    expect(readers(db)).toEqual([{ user_id: taDemo, github_login: 'ta-demo', permission: 'pull' }, { user_id: admin, github_login: 'boss', permission: 'pull' }]);
    expect(collaboratorCalls(from).sort()).toEqual(['PUT boss pull', 'PUT octo maintain', 'PUT ta-demo pull']);
    // Read access is not an entitlement: the TA's own list stays empty and a chat of theirs cannot bind to the repository.
    expect(connector.repos.list(taDemo)).toEqual([]);
    const chat = Number(db.prepare("INSERT INTO chats (user_id, title) VALUES (?, 'c')").run(taDemo).lastInsertRowid);
    expect(() => connector.repos.bind(taDemo, chat, repo.id)).toThrow(/not assigned/);
    expect(connector.accountFor(taDemo)?.staffAccess).toEqual({ role: 'institute_ta', institute: 'demo', repositories: 1, orgOwner: false });
    expect(connector.accountFor(owner)?.staffAccess).toEqual({ role: 'admin', institute: 'demo', repositories: 0, orgOwner: true });
    expect(connector.accountFor(student)?.staffAccess).toBeNull();
    // The student promoted to TA of their own institute is not doubled up on their own repository.
    db.prepare("UPDATE users SET staff_role = 'institute_ta' WHERE id = ?").run(student);
    const again = fake.calls.length;
    await connector.staffAccess.reconcile();
    expect(collaboratorCalls(again)).toEqual([]);
  });

  it('follows demotion, a move between institutes, a re-linked login, Check membership and unlinking', async () => {
    const db = openMemoryDatabase();
    const student = seedUser(db, 'u1@example.edu'); link(db, student, 'octo');
    const taDemo = seedUser(db, 'ta@example.edu', { staff_role: 'institute_ta' }); link(db, taDemo, 'ta-demo');
    const taNorth = seedUser(db, 'ta@north.example.edu', { affiliation: 'north', staff_role: 'institute_ta' }); link(db, taNorth, 'ta-north');
    const { connector } = makeConnector(db);
    const repo = await connector.repos.create(student, { name: 'graded' }) as any;
    expect(readers(db)).toEqual([{ user_id: taDemo, github_login: 'ta-demo', permission: 'pull' }]);

    // Demoted (tools/set-staff-role.ts): the next reconcile takes the grant back.
    db.prepare("UPDATE users SET staff_role = 'student' WHERE id = ?").run(taDemo);
    let from = fake.calls.length;
    expect(await connector.staffAccess.reconcile()).toMatchObject({ granted: [], revoked: [{ user_id: taDemo, github_login: 'ta-demo', full_name: repo.full_name }], failed: [] });
    expect(collaboratorCalls(from)).toEqual(['DELETE ta-demo']);
    expect(readers(db)).toEqual([]);

    // Moved to DEMO: the grant follows the institute.
    db.prepare("UPDATE users SET affiliation = 'demo' WHERE id = ?").run(taNorth);
    from = fake.calls.length;
    await connector.staffAccess.reconcile({ userId: taNorth });
    expect(collaboratorCalls(from)).toEqual(['PUT ta-north pull']);

    // Re-linked under another login: the old login is removed before the new one is added.
    db.prepare("UPDATE github_accounts SET github_login = 'ta-north-2' WHERE user_id = ?").run(taNorth);
    from = fake.calls.length;
    await connector.staffAccess.reconcile();
    expect(collaboratorCalls(from)).toEqual(['DELETE ta-north', 'PUT ta-north-2 pull']);
    expect(readers(db)).toEqual([{ user_id: taNorth, github_login: 'ta-north-2', permission: 'pull' }]);

    // Nothing changed: no GitHub call.
    from = fake.calls.length;
    await connector.staffAccess.reconcile();
    expect(collaboratorCalls(from)).toEqual([]);

    // Check membership on a TA whose membership just became active grants their repositories.
    const late = seedUser(db, 'late@example.edu', { staff_role: 'institute_ta' }); link(db, late, 'late', { state: 'pending' });
    fake.members.set('late', { state: 'active', role: 'member' });
    from = fake.calls.length;
    expect((await connector.refresh(late))?.staffAccess).toEqual({ role: 'institute_ta', institute: 'demo', repositories: 1, orgOwner: false });
    expect(collaboratorCalls(from)).toEqual(['PUT late pull']);

    // Unlinking takes every grant back under the login it was made for.
    from = fake.calls.length;
    await connector.disconnect(taNorth);
    expect(collaboratorCalls(from)).toEqual(['DELETE ta-north-2']);
    expect(readers(db)).toEqual([{ user_id: late, github_login: 'late', permission: 'pull' }]);
    expect(connector.accountFor(taNorth)).toBeNull();
  });
});

describe('checkout and sync', () => {
  it('clones, branches, commits the turn and pushes back', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'd8git-'));
    const bare = path.join(root, 'origin.git');
    const seed = path.join(root, 'seed');
    execFileSync('git', ['init', '--bare', '-b', 'main', bare]);
    execFileSync('git', ['clone', bare, seed], { stdio: 'ignore' });
    fs.writeFileSync(path.join(seed, 'README.md'), 'hello\n');
    execFileSync('git', ['-C', seed, 'add', '.']);
    execFileSync('git', ['-C', seed, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init']);
    execFileSync('git', ['-C', seed, 'push', '-q', 'origin', 'HEAD:main']);
    const repo = { id: 5, githubRepoId: 9, cloneUrl: bare, defaultBranch: 'main', branchName: 'codex/user-1/chat-3' };
    const dir = await prepareCheckout(path.join(root, 'checkouts'), 3, repo, async () => undefined);
    expect(fs.readFileSync(path.join(dir, 'README.md'), 'utf8')).toBe('hello\n');
    expect(execFileSync('git', ['-C', dir, 'branch', '--show-current']).toString().trim()).toBe(repo.branchName);
    expect(await syncCheckout(dir, 3, repo.branchName, async () => undefined)).toBeNull();
    fs.writeFileSync(path.join(dir, 'analysis.py'), 'print(1)\n');
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), 'instructions');
    const sha = await syncCheckout(dir, 3, repo.branchName, async () => undefined);
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    const pushed = execFileSync('git', ['-C', bare, 'ls-tree', '--name-only', repo.branchName]).toString();
    expect(pushed).toContain('analysis.py');
    expect(pushed).not.toContain('AGENTS.md');
    // A second prepare on the same checkout just fetches and stays on the branch.
    const again = await prepareCheckout(path.join(root, 'checkouts'), 3, repo, async () => undefined);
    expect(again).toBe(dir);
    fs.rmSync(root, { recursive: true, force: true });
  });
});
