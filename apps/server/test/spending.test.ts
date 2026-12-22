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
import { budgetWindow, periodStartUtc, toSqliteUtc, usageRepo } from '../src/db/usage.ts';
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
import { studentAllowances } from '../src/usage/allowances.ts';
import type { Actor } from '../src/auth/actor.ts';
import type { AppDeps } from '../src/deps.ts';

let dataDir: string;
beforeAll(() => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'd8spend-')); });
afterAll(() => { fs.rmSync(dataDir, { recursive: true, force: true }); });

function makeApp() {
  const env = loadEnv({ DATA_DIR: dataDir, CONFIG_DIR: path.join(import.meta.dirname, 'fixtures/config-fake'), SANDBOX_MODE: 'none', FAKE_API_KEY: 'k' });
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
  const user = (email: string, staffRole: 'student' | 'institute_ta' = 'student') => {
    const id = deps.users.create({ email, passwordHash: hash, affiliation: 'demo', staffRole, nickname: null });
    const cookie = `tabot_token=${deps.tokens.issue(id)}`;
    const me = async () => { const r = await app.request('/api/usage/me', { headers: { cookie } }); return { status: r.status, body: await r.json() as any }; };
    const actor: Actor = { id, email, displayName: email, role: staffRole, institute: 'demo', instituteLabel: 'DEMO', enrollmentStatus: 'confirmed', avatar: null };
    return { id, me, actor };
  };
  let n = 0;
  const spend = (userId: number, row: { usd: number; provider?: string | null; model?: string; chatId?: number | null; at?: Date | string }) => {
    const attempt = `a${++n}`;
    deps.db.prepare(
      `INSERT INTO usage_log (attempt_id, user_id, chat_id, affiliation, provider, canonical_model, cost_microusd, total_tokens, status, created_at, source)
       VALUES (?, ?, ?, 'demo', ?, ?, ?, 1000, 'completed', ?, 'chat')`,
    ).run(attempt, userId, row.chatId ?? null, row.provider === undefined ? 'fake' : row.provider, row.model ?? 'gpt-fake', Math.round(row.usd * 1e6), toSqliteUtc(row.at ?? new Date()));
    return attempt;
  };
  return { deps, user, spend };
}

describe('budgetWindow', () => {
  it('on the 1st it is the Hong Kong calendar month', () => {
    const now = new Date('2026-09-22T10:00:00Z');
    expect(budgetWindow(now)).toEqual({ start: '2026-08-31 16:00:00', end: '2026-09-30 16:00:00' });
    expect(budgetWindow(now).start).toBe(periodStartUtc(now));
  });
  it('honours a later renewal day on either side of it, and across the year end', () => {
    expect(budgetWindow(new Date('2026-09-10T00:00:00Z'), 'Asia/Hong_Kong', 15)).toEqual({ start: '2026-08-14 16:00:00', end: '2026-09-14 16:00:00' });
    expect(budgetWindow(new Date('2026-09-15T00:00:00Z'), 'Asia/Hong_Kong', 15)).toEqual({ start: '2026-09-14 16:00:00', end: '2026-10-14 16:00:00' });
    expect(budgetWindow(new Date('2026-01-05T00:00:00Z'), 'Asia/Hong_Kong', 15)).toEqual({ start: '2025-12-14 16:00:00', end: '2026-01-14 16:00:00' });
    expect(budgetWindow(new Date('2026-12-20T00:00:00Z'), 'Asia/Hong_Kong', 15)).toEqual({ start: '2026-12-14 16:00:00', end: '2027-01-14 16:00:00' });
  });
});

describe('GET /api/usage/me', () => {
  it('shows a student their own month, allowances and replies, and nothing of a classmate', async () => {
    const { deps, user, spend } = makeApp();
    deps.config.institutes.demo!.budgets = { monthlyUsd: null, perStudentMonthlyUsd: 5, perStudentProvider: { fake: { usd: 2, renews: 'monthly' } } };
    const a = user('a@example.edu');
    const b = user('b@example.edu');
    const mine = deps.threads.create(a.id, 'Gradient descent');
    const post = deps.threads.create(b.id, 'Week 3 question', { visibility: 'course', institute: null });
    const theirs = deps.threads.create(b.id, 'B private');
    spend(a.id, { usd: 1.25, chatId: mine });
    spend(a.id, { usd: 0.5, model: 'claude-fake', chatId: post }); // A summoned the AI in B's public post
    spend(a.id, { usd: 1, provider: 'other', chatId: 999 }); // the chat has since been deleted
    spend(a.id, { usd: 10, at: new Date(Date.now() - 45 * 24 * 3600 * 1000) }); // last month
    const hidden = spend(b.id, { usd: 3, chatId: theirs });

    const { status, body } = await a.me();
    expect(status).toBe(200);
    expect(body.spentUsd).toBeCloseTo(2.75);
    expect(body.runs).toBe(3);
    expect(body.allowances).toEqual([
      expect.objectContaining({ provider: 'fake', label: 'Fake provider', limitUsd: 2, spentUsd: 1.75, remainingUsd: 0.25, renews: 'monthly', source: 'config' }),
      expect.objectContaining({ provider: null, label: 'Monthly AI budget', limitUsd: 5, spentUsd: 2.75, remainingUsd: 2.25, source: 'config' }),
    ]);
    expect(body.allowances[0].renewsAt).toBe(`${budgetWindow().end.replace(' ', 'T')}Z`);
    expect(body.byModel).toContainEqual({ provider: 'Fake provider', model: 'Fake GPT', usd: 1.25, runs: 1, totalTokens: 1000 });
    expect(body.recent).toHaveLength(4);
    expect(body.recent.map((r: any) => r.attemptId)).not.toContain(hidden);
    const [lastMonth, deleted, inPost, inMine] = body.recent;
    expect(inMine.chat).toEqual({ id: mine, title: 'Gradient descent', visibility: 'private' });
    expect(inPost.chat).toEqual({ id: post, title: 'Week 3 question', visibility: 'course' });
    expect(deleted.chat).toBeNull();
    expect(lastMonth.costUsd).toBe(10);
  });

  it('gives staff their own spend and no personal allowance', async () => {
    const { deps, user, spend } = makeApp();
    deps.config.institutes.demo!.budgets = { monthlyUsd: 100, perStudentMonthlyUsd: 5, perStudentProvider: { fake: { usd: 2, renews: 'monthly' } } };
    const ta = user('ta@example.edu', 'institute_ta');
    spend(ta.id, { usd: 4 });
    const { body } = await ta.me();
    expect(body.spentUsd).toBe(4);
    expect(body.allowances).toEqual([]);
  });

  it('shows the limit v1 holds: the institute default, a student override, or none when unlimited', async () => {
    const { deps, user, spend } = makeApp();
    deps.config.institutes.demo!.budgets = { monthlyUsd: null, perStudentMonthlyUsd: 'v1', perStudentProvider: {} };
    const a = user('a@example.edu');
    spend(a.id, { usd: 4 });
    expect((await a.me()).body.allowances).toEqual([]); // v1 has no row for the institute: unlimited

    deps.db.prepare(`INSERT INTO affiliation_cost_budgets (affiliation, monthly_limit_microusd) VALUES ('demo', 10000000)`).run();
    expect((await a.me()).body.allowances).toEqual([expect.objectContaining({ provider: null, limitUsd: 10, spentUsd: 4, remainingUsd: 6, source: 'v1' })]);

    deps.db.prepare(`INSERT INTO student_cost_budget_overrides (user_id, monthly_limit_microusd, unlimited) VALUES (?, 20000000, 0)`).run(a.id);
    expect((await a.me()).body.allowances).toEqual([expect.objectContaining({ limitUsd: 20, remainingUsd: 16 })]);

    deps.db.prepare(`UPDATE student_cost_budget_overrides SET monthly_limit_microusd = NULL, unlimited = 1 WHERE user_id = ?`).run(a.id);
    expect((await a.me()).body.allowances).toEqual([]);
  });

  it('counts a v1 limit from the later of v1\'s renewal day and its metering start', () => {
    const { deps, user, spend } = makeApp();
    deps.config.institutes.demo!.budgets = { monthlyUsd: null, perStudentMonthlyUsd: 'v1', perStudentProvider: {} };
    deps.db.prepare(`INSERT INTO affiliation_cost_budgets (affiliation, monthly_limit_microusd) VALUES ('demo', 10000000)`).run();
    deps.db.prepare(`INSERT INTO cost_budget_settings (id, timezone, renewal_day, metering_start_at) VALUES (1, 'Asia/Hong_Kong', 15, '2026-09-20T00:00:00.000Z')`).run();
    const a = user('a@example.edu');
    spend(a.id, { usd: 3, at: '2026-09-18T00:00:00Z' }); // in the period, but before metering started
    spend(a.id, { usd: 2, at: '2026-09-21T00:00:00Z' });
    const [cap] = studentAllowances(deps, a.actor, new Date('2026-09-25T00:00:00Z'));
    expect(cap).toMatchObject({ limitMicro: 10_000_000, spentMicro: 2_000_000, since: '2026-09-20 00:00:00', renewsAt: '2026-10-14 16:00:00', source: 'v1' });
  });
});
