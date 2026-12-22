import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentEvent } from '@coursedock/contracts';
import { loadEnv } from '../src/env.ts';
import { workspaceDirFor } from '../src/sandbox/workspace.ts';
import { loadCourseConfig, routesForActor } from '../src/config/load.ts';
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
import { announcementsRepo } from '../src/db/announcements.ts';
import { createAvatarStore } from '../src/profile/avatars.ts';
import { RelayGrants } from '../src/relay/grants.ts';
import { TurnBroker } from '../src/chat/broker.ts';
import { EventBus } from '../src/events/bus.ts';
import { ConnectorRegistry } from '../src/connectors/index.ts';
import { AttemptRegistry } from '../src/chat/attempts.ts';
import { HARNESSES } from '../src/harness/index.ts';
import type { AgentHarness, TurnContext } from '../src/harness/types.ts';
import { continuationPrompt, TurnRunner } from '../src/chat/turn-runner.ts';
import type { AppDeps } from '../src/deps.ts';
import { studentAllowances } from '../src/usage/allowances.ts';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'd8turn-'));
const realCodex = HARNESSES.codex;
afterAll(() => { HARNESSES.codex = realCodex; fs.rmSync(dataDir, { recursive: true, force: true }); });

const actor = { id: 1, email: 'u1@example.edu', displayName: 'u', role: 'student' as const, institute: 'demo', instituteLabel: 'DEMO', enrollmentStatus: 'confirmed' as const, avatar: null };

function makeDeps(extra: Record<string, string> = {}): AppDeps {
  const env = loadEnv({ SANDBOX_MODE: 'none', DATA_DIR: dataDir, CONFIG_DIR: path.join(import.meta.dirname, 'fixtures/config-fake'), RELAY_PORT: '3100', TURN_TIMEOUT_MS: '20000', ...extra });
  const config = loadCourseConfig(env.configDir, { FAKE_API_KEY: 'k' });
  const db = openMemoryDatabase();
  db.prepare("INSERT INTO users (email, password_hash, affiliation) VALUES ('u1@example.edu', 'x', 'demo')").run();
  return {
    env, config, db,
    users: usersRepo(db), tokens: tokensRepo(db), threads: threadsRepo(db), messages: messagesRepo(db), usage: usageRepo(db),
    courseInfo: courseInfoRepo(db), library: libraryRepo(db), announcements: announcementsRepo(db), assignments: assignmentsRepo(db), groups: groupsRepo(db), apiKeys: apiKeysRepo(db), scores: scoresRepo(db), avatars: createAvatarStore(dataDir),
    grants: new RelayGrants(), broker: new TurnBroker(), bus: new EventBus(), connectors: new ConnectorRegistry(), attempts: new AttemptRegistry(),
  };
}

const waitDone = (deps: AppDeps, attemptId: string) => new Promise<void>((resolve, reject) => {
  const started = Date.now();
  const t = setInterval(() => {
    if (deps.broker.isDone(attemptId)) { clearInterval(t); resolve(); }
    else if (Date.now() - started > 15_000) { clearInterval(t); reject(new Error('turn did not finish')); }
  }, 20);
});

describe('turn restarts', () => {
  it('a connector tool can restart the reply in a new workspace; the continuation carries a receipt and the reply so far', async () => {
    const deps = makeDeps();
    const chatId = deps.threads.create(1);
    const workspaces = [path.join(dataDir, 'ws-a'), path.join(dataDir, 'ws-b')];
    for (const w of workspaces) fs.mkdirSync(w, { recursive: true });
    let bound = 0;
    const prepared: string[] = [];
    const after: string[] = [];
    deps.connectors.register({
      id: 'fake', label: 'Fake',
      status: () => ({ id: 'fake', label: 'Fake', configured: true }),
      accountFor: () => null, connectUrl: () => '', handleCallback: async () => 'ok', refresh: async () => null, disconnect: () => {},
      prepareTurn: async ({ relay }) => {
        prepared.push(relay.token);
        const dir = workspaces[bound]!;
        return { workspaceDir: dir, mcpServers: { fake: { url: `${relay.baseUrl}/mcp/fake`, headers: { Authorization: `Bearer ${relay.token}` } } }, instructions: `## Fake\nworkspace ${bound}`, afterTurn: async (o) => { after.push(`${path.basename(dir)}:${o.status}`); } };
      },
    });
    const prompts: string[] = [];
    let segment = 0;
    const fake: AgentHarness = {
      id: 'codex',
      prepare(ctx: TurnContext) { prompts.push(ctx.prompt); return { argv: ['sleep', '30'], env: {}, homeFiles: [], workspaceFiles: [] }; },
      async *run(ctx: TurnContext): AsyncGenerator<AgentEvent> {
        yield { type: 'turn_started', harness: 'codex', model: ctx.model.canonical };
        if (segment++ === 0) {
          yield { type: 'text_delta', delta: `working in ${ctx.workspacePath} ` };
          yield { type: 'tool_started', toolCallId: 't1', kind: 'mcp', title: 'fake.bind', input: { server: 'fake', tool: 'bind' } };
          // What the MCP tool does server-side: switch the binding, then ask for a restart.
          bound = 1;
          expect(deps.attempts.get(ctx.attemptId)!.requestRestart('Bound the chat to workspace B')).toBe(true);
          expect(deps.attempts.get(ctx.attemptId)!.requestRestart('again')).toBe(false); // one restart at a time
          yield { type: 'tool_completed', toolCallId: 't1', status: 'completed', output: { text: '{"ok":true}' } };
          await new Promise<void>((r) => ctx.signal.addEventListener('abort', () => r(), { once: true }));
          yield { type: 'turn_completed', status: 'cancelled' };
          return;
        }
        yield { type: 'text_delta', delta: `continued in ${ctx.workspacePath}` };
        yield { type: 'turn_completed', status: 'completed' };
      },
    };
    HARNESSES.codex = fake;
    const runner = new TurnRunner(deps);
    const started = runner.start({ actor, thread: deps.threads.get(chatId)!, content: 'put this in a repo', route: routesForActor(deps.config, actor)[0]!, effort: 'low' });
    await waitDone(deps, started.attemptId);

    const reply = deps.messages.listForChat(chatId).find((m) => m.id === started.assistantMessageId)!;
    expect(reply.status).toBe('complete');
    // Both workspace roots are folded out of what the student sees (a bare root folds to '.').
    expect(reply.content).toBe('working in . continued in .');
    expect(prepared).toHaveLength(2);
    expect(after).toEqual(['ws-a:restarting', 'ws-b:completed']);
    expect(prompts[0]).toBe('put this in a repo');
    expect(prompts[1]).toContain('Bound the chat to workspace B');
    expect(prompts[1]).toContain('Your reply so far');
    expect(deps.attempts.get(started.attemptId)).toBeNull();
    const events = deps.broker.get(started.attemptId)!.events;
    expect(events.filter((e) => e.type === 'agent' && e.event.type === 'turn_completed')).toHaveLength(1);
    expect(events.at(-1)?.type).toBe('done');
  });

  it('continuation prompt lists receipts and the reply tail', () => {
    const p = continuationPrompt('do it', ['Created repo X', 'Bound it'], 'I will create the repository now.');
    expect(p).toContain('1. Created repo X');
    expect(p).toContain('2. Bound it');
    expect(p).toContain('I will create the repository now.');
    expect(p.startsWith('do it')).toBe(true);
  });
});

describe('workspace size limit', () => {
  it('refuses to start a turn in a folder already over the limit, and names the size and the way out instead of the exit code', async () => {
    const deps = makeDeps({ SANDBOX_WORKSPACE_MAX_BYTES: '1024' });
    const chatId = deps.threads.create(1);
    const ws = workspaceDirFor(dataDir, chatId, 1);
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, 'huge.bin'), Buffer.alloc(4096));
    let ran = false;
    const fake: AgentHarness = {
      id: 'codex',
      prepare() { return { argv: ['sleep', '30'], env: {}, homeFiles: [], workspaceFiles: [] }; },
      async *run(ctx: TurnContext): AsyncGenerator<AgentEvent> {
        ran = true;
        yield { type: 'turn_started', harness: 'codex', model: ctx.model.canonical };
        if (!ctx.signal.aborted) await new Promise<void>((r) => ctx.signal.addEventListener('abort', () => r(), { once: true }));
        // What the real harness reports once the sandbox is killed: a bare exit code.
        yield { type: 'turn_completed', status: 'failed', error: 'codex exited (137)' };
      },
    };
    HARNESSES.codex = fake;
    const runner = new TurnRunner(deps);
    const started = runner.start({ actor, thread: deps.threads.get(chatId)!, content: 'please clean up', route: routesForActor(deps.config, actor)[0]!, effort: 'low' });
    await waitDone(deps, started.attemptId);
    const reply = deps.messages.listForChat(chatId).find((m) => m.id === started.assistantMessageId)!;
    expect(reply.status).toBe('error');
    expect(reply.content).toContain('over its size limit');
    expect(reply.content).toMatch(/[\d.]+ MB of [\d.]+ MB/);
    expect(reply.content).toContain('Workspace panel');
    expect(reply.content).not.toContain('137');
    const events = deps.broker.get(started.attemptId)!.events;
    const err = events.find((e) => e.type === 'error') as { message: string } | undefined;
    expect(err?.message).toContain('over its size limit');
    expect(ran).toBe(true); // the harness was started and then stopped, as before; what changed is what the student reads
    expect(fs.existsSync(path.join(ws, 'huge.bin'))).toBe(true); // nothing is deleted on the student's behalf
  });
});

describe('per-provider student allowances', () => {
  const spend = (deps: AppDeps, provider: string, microUsd: number, createdAt: string) =>
    deps.db.prepare(
      `INSERT INTO usage_log (user_id, affiliation, provider, cost_microusd, created_at, source) VALUES (1, 'demo', ?, ?, ?, 'chat')`,
    ).run(provider, microUsd, createdAt);
  const startTurn = (deps: AppDeps) => {
    const chatId = deps.threads.create(1);
    return () => new TurnRunner(deps).start({ actor, thread: deps.threads.get(chatId)!, content: 'hi', route: routesForActor(deps.config, actor)[0]!, effort: 'low' });
  };

  it('refuses the provider whose allowance is spent, and says the others still work', () => {
    const deps = makeDeps();
    deps.config.institutes.demo!.budgets = { monthlyUsd: null, perStudentMonthlyUsd: null, perStudentProvider: { fake: { usd: 100, renews: 'monthly' } } };
    spend(deps, 'fake', 100_000_000, new Date().toISOString()); // exactly $100: the allowance is spent, not merely dented
    expect(startTurn(deps)).toThrowError(/US\$100 Fake provider allowance is used up.*renews next month.*Other providers.*unaffected/s);
  });

  it('leaves a student under the allowance alone', () => {
    const deps = makeDeps();
    deps.config.institutes.demo!.budgets = { monthlyUsd: null, perStudentMonthlyUsd: null, perStudentProvider: { fake: { usd: 100, renews: 'monthly' } } };
    spend(deps, 'fake', 99_999_999, new Date().toISOString());
    expect(startTurn(deps)()).toMatchObject({ attemptId: expect.any(String) });
  });

  it('a monthly allowance forgets last month; a never-renewing one does not', () => {
    const lastMonth = new Date(Date.now() - 45 * 24 * 3600 * 1000).toISOString();

    const monthly = makeDeps();
    monthly.config.institutes.demo!.budgets = { monthlyUsd: null, perStudentMonthlyUsd: null, perStudentProvider: { fake: { usd: 100, renews: 'monthly' } } };
    spend(monthly, 'fake', 100_000_000, lastMonth);
    expect(startTurn(monthly)()).toMatchObject({ attemptId: expect.any(String) });

    const never = makeDeps();
    never.config.institutes.demo!.budgets = { monthlyUsd: null, perStudentMonthlyUsd: null, perStudentProvider: { fake: { usd: 100, renews: 'never' } } };
    spend(never, 'fake', 100_000_000, lastMonth);
    expect(startTurn(never)).toThrowError(/one-off allowance for the course/);
  });

  it('enforces the checked-in EAST course allowance across months without charging DEMO spending to it', () => {
    const deps = makeDeps();
    deps.config = loadCourseConfig(path.resolve(import.meta.dirname, 'fixtures/catalog'), {
      EAST_KIMI_API_KEY: 'fake-east-key', EAST_KIMI_BASE_URL: 'https://east.invalid/v1',
    });
    const eastActor = { ...actor, institute: 'east', instituteLabel: 'EAST' };
    deps.db.prepare("UPDATE users SET affiliation = 'east' WHERE id = 1").run();
    const chatId = deps.threads.create(1);
    const spendEast = deps.db.prepare(`INSERT INTO usage_log
      (user_id, affiliation, provider, cost_microusd, created_at, source)
      VALUES (1, 'east', ?, ?, '2026-01-01 00:00:00', 'chat')`);
    spendEast.run('primary', 100_000_000);
    spendEast.run('east-kimi', 12_000_000);
    try {
      expect(studentAllowances(deps, eastActor, new Date('2026-12-01T00:00:00Z'))).toMatchObject([{
        provider: 'east-kimi', limitMicro: 12_000_000, spentMicro: 12_000_000,
        renews: 'never', renewsAt: null,
      }]);
      expect(studentAllowances(deps, { ...eastActor, id: 2 })).toMatchObject([{
        provider: 'east-kimi', limitMicro: 12_000_000, spentMicro: 0,
      }]);
      expect(() => new TurnRunner(deps).start({
        actor: eastActor, thread: deps.threads.get(chatId)!, content: 'hi',
        route: routesForActor(deps.config, eastActor)[0]!, effort: 'high',
      })).toThrowError(/east-kimi allowance is used up.*one-off allowance for the course/s);
    } finally { deps.db.close(); }
  });

  it('a limit v1 holds refuses a student who has spent it, and an unlimited override lifts it', () => {
    const deps = makeDeps();
    deps.config.institutes.demo!.budgets = { monthlyUsd: null, perStudentMonthlyUsd: 'v1', perStudentProvider: {} };
    deps.db.prepare(`INSERT INTO affiliation_cost_budgets (affiliation, monthly_limit_microusd) VALUES ('demo', 5000000)`).run();
    spend(deps, 'fake', 5_000_000, new Date().toISOString());
    expect(startTurn(deps)).toThrowError(/monthly AI budget \(US\$5\) is used up/);
    deps.db.prepare(`INSERT INTO student_cost_budget_overrides (user_id, monthly_limit_microusd, unlimited) VALUES (1, NULL, 1)`).run();
    expect(startTurn(deps)()).toMatchObject({ attemptId: expect.any(String) });
  });

  it('spend on another provider does not touch this one', () => {
    const deps = makeDeps();
    deps.config.institutes.demo!.budgets = { monthlyUsd: null, perStudentMonthlyUsd: null, perStudentProvider: { fake: { usd: 100, renews: 'monthly' } } };
    spend(deps, 'someone-else', 500_000_000, new Date().toISOString());
    expect(startTurn(deps)()).toMatchObject({ attemptId: expect.any(String) });
  });
});
