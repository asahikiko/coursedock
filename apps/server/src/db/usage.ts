import type { Pricing, TokenUsage } from '@coursedock/contracts';
import type { Db } from './index.ts';

export type PricingSnapshot = {
  uncachedInputMicroPerM: number;
  cachedInputMicroPerM: number;
  outputMicroPerM: number;
  multiplierPpm: number;
  profileId: string;
};

/** Lower bound for a spend window that never resets; `created_at` is an ISO string, so this sorts before every row. */
export const ALL_TIME = '1970-01-01T00:00:00.000Z';

export function snapshotPricing(p: Pricing, profileId: string): PricingSnapshot {
  return {
    uncachedInputMicroPerM: Math.round(p.input * 1_000_000),
    cachedInputMicroPerM: Math.round(p.cachedInput * 1_000_000),
    outputMicroPerM: Math.round(p.output * 1_000_000),
    multiplierPpm: Math.round(p.multiplier * 1_000_000),
    profileId,
  };
}

/** Exact fixed-point cost in micro-USD, same formula as v1: rates are per million tokens. */
export function costMicroUsd(u: TokenUsage, p: PricingSnapshot): number {
  const uncached = BigInt(Math.max(0, u.inputTokens - u.cachedInputTokens));
  const cached = BigInt(u.cachedInputTokens);
  const output = BigInt(u.outputTokens);
  const raw =
    uncached * BigInt(p.uncachedInputMicroPerM) +
    cached * BigInt(p.cachedInputMicroPerM) +
    output * BigInt(p.outputMicroPerM);
  // raw is micro-USD * 1e6 tokens; apply multiplier (ppm) and divide by 1e12, rounding half up.
  const scaled = raw * BigInt(p.multiplierPpm);
  const denom = 1_000_000_000_000n;
  return Number((scaled + denom / 2n) / denom);
}

export function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    reasoningOutputTokens: (a.reasoningOutputTokens ?? 0) + (b.reasoningOutputTokens ?? 0),
    cacheWriteInputTokens: (a.cacheWriteInputTokens ?? 0) + (b.cacheWriteInputTokens ?? 0),
    totalTokens: (a.totalTokens ?? a.inputTokens + a.outputTokens) + (b.totalTokens ?? b.inputTokens + b.outputTokens),
  };
}

export const ZERO_USAGE: TokenUsage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, cacheWriteInputTokens: 0, totalTokens: 0 };

export type AttemptStart = {
  attemptId: string;
  userId: number;
  chatId: number;
  canonicalModel: string;
  providerModel: string;
  provider: string;
  harness: string;
  routeId: string;
  effort: string;
  institute: string | null;
  pricing: PricingSnapshot;
  source?: string;
};

/** First moment of the current billing month in Hong Kong, in SQLite's UTC text format. */
export function periodStartUtc(now = new Date(), timeZone = 'Asia/Hong_Kong'): string {
  return budgetWindow(now, timeZone).start;
}

/**
 * The billing period containing `now`: from local midnight on `renewalDay` to the
 * same moment a month later, both in SQLite's UTC text format. v2's own budgets
 * renew on the 1st; v1's renewal day is configurable (1-28).
 */
export function budgetWindow(now = new Date(), timeZone = 'Asia/Hong_Kong', renewalDay = 1): { start: string; end: string } {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now).map((p) => [p.type, p.value]));
  const [y, m, d] = [Number(parts.year), Number(parts.month), Number(parts.day)];
  // Months are counted from year 0 so stepping back from January or forward from December needs no special case.
  const month = y * 12 + (m - 1) - (d >= renewalDay ? 0 : 1);
  return { start: localMidnightUtc(month, renewalDay, timeZone), end: localMidnightUtc(month + 1, renewalDay, timeZone) };
}

/** An absolute time (ISO or SQLite text) in the SQLite UTC format the ledger's `created_at` uses. */
export function toSqliteUtc(value: string | Date): string {
  const date = value instanceof Date ? value : new Date(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`);
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

/** Local midnight on `day` of an absolute month index (year * 12 + month0), converted to UTC by probing the zone offset at that instant. */
function localMidnightUtc(month: number, day: number, timeZone: string): string {
  const guess = new Date(Date.UTC(Math.floor(month / 12), month % 12, day, 0, 0, 0));
  return toSqliteUtc(new Date(guess.getTime() - tzOffsetMinutes(guess, timeZone) * 60_000));
}

function tzOffsetMinutes(date: Date, timeZone: string): number {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const p = Object.fromEntries(f.formatToParts(date).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
  return (asUtc - date.getTime()) / 60_000;
}

export function usageRepo(db: Db) {
  const insert = db.prepare(`
    INSERT INTO usage_log (
      attempt_id, user_id, chat_id, model, effort, backend, harness, route_id, source, status, started_at,
      affiliation, provider, canonical_model, provider_model,
      pricing_uncached_input_microusd_per_million, pricing_cached_input_microusd_per_million,
      pricing_output_microusd_per_million, pricing_multiplier_ppm, pricing_profile_id
    ) VALUES (?, ?, ?, ?, ?, 'v2', ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const update = db.prepare(`
    UPDATE usage_log SET input_tokens = ?, cached_input_tokens = ?, output_tokens = ?, reasoning_output_tokens = ?,
      cache_write_input_tokens = ?, total_tokens = ?, reported_total_tokens = ?, cost_microusd = ?
    WHERE attempt_id = ?`);
  const finalize = db.prepare(`
    UPDATE usage_log SET status = ?, completed_at = ?, duration_ms = ?, reply_chars = ?, quota_interrupted = ?,
      counts_as_reply = ? WHERE attempt_id = ?`);
  const userMonth = db.prepare(
    `SELECT COALESCE(SUM(cost_microusd), 0) AS c FROM usage_log WHERE user_id = ? AND created_at >= ?`,
  );
  const instituteMonth = db.prepare(
    `SELECT COALESCE(SUM(cost_microusd), 0) AS c FROM usage_log WHERE affiliation = ? AND created_at >= ?`,
  );
  const userProvider = db.prepare(
    `SELECT COALESCE(SUM(cost_microusd), 0) AS c FROM usage_log WHERE user_id = ? AND provider = ? AND created_at >= ?`,
  );
  const instituteByProvider = db.prepare(
    `SELECT provider, COALESCE(SUM(cost_microusd), 0) AS c, COUNT(*) AS n FROM usage_log
      WHERE affiliation = ? AND created_at >= ? GROUP BY provider ORDER BY c DESC`,
  );
  const instituteByUser = db.prepare(
    `SELECT u.id AS user_id, u.email, u.nickname, COALESCE(SUM(l.cost_microusd), 0) AS c, COUNT(l.id) AS n
       FROM usage_log l JOIN users u ON u.id = l.user_id
      WHERE l.affiliation = ? AND l.created_at >= ? GROUP BY u.id ORDER BY c DESC`,
  );
  const allByInstitute = db.prepare(
    `SELECT affiliation, COALESCE(SUM(cost_microusd), 0) AS c, COUNT(*) AS n FROM usage_log
      WHERE created_at >= ? GROUP BY affiliation ORDER BY c DESC`,
  );
  const recent = db.prepare(
    `SELECT attempt_id, user_id, chat_id, canonical_model, provider, harness, status, cost_microusd, total_tokens,
            duration_ms, created_at FROM usage_log WHERE (? IS NULL OR affiliation = ?) ORDER BY id DESC LIMIT ?`,
  );
  // v1 rows predate canonical_model and may lack a provider; they still count, under whatever v1 recorded.
  const userByModel = db.prepare(
    `SELECT provider, COALESCE(canonical_model, model) AS model, COALESCE(SUM(cost_microusd), 0) AS c, COUNT(*) AS n,
            COALESCE(SUM(total_tokens), 0) AS t
       FROM usage_log WHERE user_id = ? AND created_at >= ?
      GROUP BY provider, COALESCE(canonical_model, model) ORDER BY c DESC`,
  );
  const userRecent = db.prepare(
    `SELECT l.attempt_id, l.chat_id, COALESCE(l.canonical_model, l.model) AS model, l.provider, l.harness, l.status,
            l.quota_interrupted, l.cost_microusd, l.total_tokens, l.duration_ms, l.created_at,
            c.title AS chat_title, c.user_id AS chat_owner,
            CASE WHEN c.id IS NULL THEN NULL WHEN c.group_id IS NOT NULL THEN 'group' WHEN c.is_public = 0 THEN 'private' WHEN c.audience_affiliation IS NULL THEN 'course' ELSE 'institute' END AS chat_visibility,
            c.audience_affiliation AS chat_institute, c.group_id AS chat_group
       FROM usage_log l LEFT JOIN chats c ON c.id = l.chat_id
      WHERE l.user_id = ? ORDER BY l.id DESC LIMIT ?`,
  );
  const v1Settings = db.prepare(`SELECT timezone, renewal_day, metering_start_at FROM cost_budget_settings WHERE id = 1`);
  const v1Affiliation = db.prepare(`SELECT monthly_limit_microusd FROM affiliation_cost_budgets WHERE affiliation = ?`);
  const v1Override = db.prepare(`SELECT monthly_limit_microusd, unlimited FROM student_cost_budget_overrides WHERE user_id = ?`);
  return {
    start: (a: AttemptStart) =>
      insert.run(
        a.attemptId, a.userId, a.chatId, a.canonicalModel, a.effort, a.harness, a.routeId, a.source ?? 'chat',
        new Date().toISOString(), a.institute, a.provider, a.canonicalModel, a.providerModel,
        a.pricing.uncachedInputMicroPerM, a.pricing.cachedInputMicroPerM, a.pricing.outputMicroPerM,
        a.pricing.multiplierPpm, a.pricing.profileId,
      ),
    updateUsage: (attemptId: string, u: TokenUsage, cost: number) =>
      update.run(
        u.inputTokens, u.cachedInputTokens, u.outputTokens, u.reasoningOutputTokens ?? null,
        u.cacheWriteInputTokens ?? null, u.inputTokens + u.outputTokens, u.totalTokens ?? null, cost, attemptId,
      ),
    finalize: (attemptId: string, f: { status: string; durationMs: number; replyChars: number; quotaInterrupted: boolean; countsAsReply: boolean }) =>
      finalize.run(f.status, new Date().toISOString(), f.durationMs, f.replyChars, f.quotaInterrupted ? 1 : 0, f.countsAsReply ? 1 : 0, attemptId),
    userMonthMicro: (userId: number, since = periodStartUtc()) => Number((userMonth.get(userId, since) as { c: number }).c),
    /** What one student has spent on one provider. Pass ALL_TIME for an allowance that never renews. */
    userProviderMicro: (userId: number, provider: string, since = periodStartUtc()) =>
      Number((userProvider.get(userId, provider, since) as { c: number }).c),
    instituteMonthMicro: (inst: string, since = periodStartUtc()) => Number((instituteMonth.get(inst, since) as { c: number }).c),
    instituteByProvider: (inst: string, since = periodStartUtc()) =>
      instituteByProvider.all(inst, since) as Array<{ provider: string; c: number; n: number }>,
    instituteByUser: (inst: string, since = periodStartUtc()) =>
      instituteByUser.all(inst, since) as Array<{ user_id: number; email: string; nickname: string | null; c: number; n: number }>,
    allByInstitute: (since = periodStartUtc()) => allByInstitute.all(since) as Array<{ affiliation: string | null; c: number; n: number }>,
    recent: (inst: string | null, limit = 50) => recent.all(inst, inst, limit) as Array<Record<string, unknown>>,
    /** One person's spend since `since`, per provider and model. */
    userByModel: (userId: number, since = periodStartUtc()) =>
      userByModel.all(userId, since) as Array<{ provider: string | null; model: string | null; c: number; n: number; t: number }>,
    /** One person's latest attempts, with the chat each belongs to (null once the chat is deleted). */
    userRecent: (userId: number, limit = 30) => userRecent.all(userId, limit) as UserRun[],
    /**
     * A student's monthly limit as v1 enforces it: their own override (a limit, or
     * unlimited) over the institute's default, counted from the later of the
     * current renewal period and v1's metering start. `limitMicro` null = unlimited.
     */
    v1StudentBudget: (userId: number, affiliation: string, now = new Date()): V1StudentBudget => {
      const settings = v1Settings.get() as { timezone: string; renewal_day: number; metering_start_at: string } | undefined;
      const window = budgetWindow(now, settings?.timezone ?? 'Asia/Hong_Kong', settings?.renewal_day ?? 1);
      const meteringStart = settings && !Number.isNaN(Date.parse(settings.metering_start_at)) ? toSqliteUtc(settings.metering_start_at) : null;
      const override = v1Override.get(userId) as { monthly_limit_microusd: number | null; unlimited: number } | undefined;
      const inherited = (v1Affiliation.get(affiliation) as { monthly_limit_microusd: number | null } | undefined)?.monthly_limit_microusd ?? null;
      const limitMicro = override?.unlimited ? null : override?.monthly_limit_microusd ?? inherited;
      return { limitMicro, since: meteringStart && meteringStart > window.start ? meteringStart : window.start, renewsAt: window.end };
    },
    /** The per-student default v1 holds for an institute, before any student's override. Null = unlimited. */
    v1InstituteDefaultMicro: (affiliation: string) =>
      (v1Affiliation.get(affiliation) as { monthly_limit_microusd: number | null } | undefined)?.monthly_limit_microusd ?? null,
  };
}

export type V1StudentBudget = { limitMicro: number | null; since: string; renewsAt: string };

export type UserRun = {
  attempt_id: string | null; chat_id: number | null; model: string | null; provider: string | null; harness: string | null;
  status: string | null; quota_interrupted: number; cost_microusd: number | null; total_tokens: number | null;
  duration_ms: number | null; created_at: string;
  chat_title: string | null; chat_owner: number | null; chat_visibility: 'private' | 'group' | 'course' | 'institute' | null; chat_institute: string | null; chat_group: number | null;
};
