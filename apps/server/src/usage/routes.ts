import { Hono } from 'hono';
import type { MySpending } from '@coursedock/contracts';
import type { AppDeps } from '../deps.ts';
import { requireAuth, type AuthEnv } from '../auth/middleware.ts';
import { authorize } from '../policy/authorize.ts';
import { ALL_TIME, budgetWindow, periodStartUtc } from '../db/usage.ts';
import { resolveRoute, routesForActor } from '../config/load.ts';
import { studentAllowances } from './allowances.ts';

/** The ledger's SQLite UTC text (or an ISO string) as ISO, for the browser. */
const iso = (t: string) => (t.includes('T') ? t : `${t.replace(' ', 'T')}Z`);

/** Spend visibility: students see their own, institute TAs their institute, admins everything. */
export function usageRoutes(deps: AppDeps) {
  const app = new Hono<AuthEnv>();
  app.use('*', requireAuth(deps));
  /** For an institute that defers to v1: the per-student default v1 holds (null = unlimited); undefined otherwise. */
  const v1Default = (code: string, cap: number | 'v1' | null) => {
    if (cap !== 'v1') return undefined;
    const micro = deps.usage.v1InstituteDefaultMicro(code);
    return micro === null ? null : micro / 1e6;
  };

  // Everyone's own spending, derived from the session alone: no user id is accepted, so nobody can read a classmate's.
  app.get('/me', (c) => {
    const actor = c.get('actor');
    const month = budgetWindow();
    const providerLabel = (id: string | null) => (id ? deps.config.providers[id]?.label ?? id : null);
    const modelLabel = (id: string | null) => (id ? deps.config.models[id]?.label ?? id : 'Unknown model');
    const byModel = deps.usage.userByModel(actor.id, month.start);
    const body: MySpending = {
      periodStart: iso(month.start),
      periodEnd: iso(month.end),
      spentUsd: byModel.reduce((sum, r) => sum + r.c, 0) / 1e6,
      runs: byModel.reduce((sum, r) => sum + r.n, 0),
      allowances: studentAllowances(deps, actor).map((a) => ({
        provider: a.provider, label: a.label, limitUsd: a.limitMicro / 1e6, spentUsd: a.spentMicro / 1e6,
        remainingUsd: Math.max(0, a.limitMicro - a.spentMicro) / 1e6, renews: a.renews,
        since: a.since === ALL_TIME ? null : iso(a.since), renewsAt: a.renewsAt && iso(a.renewsAt), source: a.source,
      })),
      byModel: byModel.map((r) => ({ provider: providerLabel(r.provider), model: modelLabel(r.model), usd: r.c / 1e6, runs: r.n, totalTokens: r.t })),
      recent: deps.usage.userRecent(actor.id, 30).map((r) => {
        // A reply is billed to whoever asked for it, which can be in a discussion they do not own; name it only while they can still read it.
        const readable = r.chat_id !== null && r.chat_visibility !== null && authorize(actor, 'thread.read', {
          kind: 'thread', ownerId: r.chat_owner!, visibility: r.chat_visibility, institute: r.chat_institute,
          groupId: r.chat_group, member: r.chat_group !== null && deps.groups.isMember(r.chat_group, actor.id),
          locked: false, adminTouched: false, adminReplied: false,
        }) === 'allow';
        return {
          attemptId: r.attempt_id, at: iso(r.created_at), model: modelLabel(r.model), provider: providerLabel(r.provider), harness: r.harness,
          status: r.quota_interrupted ? 'quota_interrupted' : r.status, costUsd: r.cost_microusd === null ? null : r.cost_microusd / 1e6,
          totalTokens: r.total_tokens, durationMs: r.duration_ms,
          chat: readable ? { id: r.chat_id!, title: r.chat_title ?? 'Untitled chat', visibility: r.chat_visibility! } : null,
        };
      }),
    };
    return c.json(body);
  });

  app.get('/institute/:code', (c) => {
    const actor = c.get('actor');
    const code = c.req.param('code');
    const inst = deps.config.institutes[code];
    if (!inst) return c.json({ error: 'not_found', message: 'Unknown institute' }, 404);
    if (authorize(actor, 'usage.read', { kind: 'institute', institute: code }) !== 'allow') return c.json({ error: 'forbidden', message: 'Not allowed' }, 403);
    const since = periodStartUtc();
    return c.json({
      institute: { code, label: inst.label, budgets: inst.budgets, v1PerStudentUsd: v1Default(code, inst.budgets.perStudentMonthlyUsd) },
      periodStart: since,
      totalUsd: deps.usage.instituteMonthMicro(code, since) / 1e6,
      byProvider: deps.usage.instituteByProvider(code, since).map((r) => ({ provider: r.provider, label: deps.config.providers[r.provider]?.label ?? r.provider, usd: r.c / 1e6, attempts: r.n })),
      byStudent: deps.usage.instituteByUser(code, since).map((r) => ({ userId: r.user_id, email: r.email, name: r.nickname, usd: r.c / 1e6, attempts: r.n })),
      routes: (inst.routes).map((r) => { const x = resolveRoute(deps.config, r); return { id: x.id, model: x.modelLabel, provider: x.providerLabel, harness: x.harness, configured: Boolean(deps.config.providers[x.provider]?.apiKey) }; }),
      recent: deps.usage.recent(code, 50),
    });
  });

  app.get('/overview', (c) => {
    const actor = c.get('actor');
    if (authorize(actor, 'usage.read_all') !== 'allow') return c.json({ error: 'forbidden', message: 'Not allowed' }, 403);
    const since = periodStartUtc();
    return c.json({
      periodStart: since,
      institutes: Object.values(deps.config.institutes).map((i) => ({ code: i.id, label: i.label, budgets: i.budgets, v1PerStudentUsd: v1Default(i.id, i.budgets.perStudentMonthlyUsd), usd: deps.usage.instituteMonthMicro(i.id, since) / 1e6 })),
      unaffiliated: deps.usage.allByInstitute(since).filter((r) => !r.affiliation).reduce((s, r) => s + r.c, 0) / 1e6,
      providers: Object.values(deps.config.providers).map((p) => ({ id: p.id, label: p.label, configured: Boolean(p.apiKey), endpoints: Object.keys(p.endpoints).filter((k) => (p.endpoints as any)[k]), models: Object.entries(p.models).filter(([, v]) => v).map(([k]) => k) })),
      harnesses: deps.config.harnesses,
      adminRoutes: routesForActor(deps.config, actor).map((r) => resolveRoute(deps.config, r).id),
      recent: deps.usage.recent(null, 100),
    });
  });

  return app;
}
