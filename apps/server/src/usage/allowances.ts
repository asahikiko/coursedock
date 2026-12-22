import type { AppDeps } from '../deps.ts';
import type { Actor } from '../auth/actor.ts';
import { ALL_TIME, budgetWindow } from '../db/usage.ts';

/** One personal limit on what a student may spend, with what they have spent against it. */
export type Allowance = {
  /** The provider whose credential it is for; null when it counts every provider. */
  provider: string | null;
  label: string;
  limitMicro: number;
  spentMicro: number;
  /** `never` is one allowance for the whole course. */
  renews: 'monthly' | 'never';
  /** Start of the counted window, in the ledger's SQLite UTC text. */
  since: string;
  /** When it refills, same format; null when it never does. */
  renewsAt: string | null;
  /** Where the limit is set: config/institutes.yaml, or v1's Admin → AI spending. */
  source: 'config' | 'v1';
};

const micro = (usd: number) => Math.round(usd * 1_000_000);

/**
 * Every personal limit that binds this actor, provider allowances first. Only
 * students have them; staff answer to their institute's budget alone. The same
 * list decides admission, the mid-turn check and what `/api/usage/me` shows, so
 * a student is never told they have money a turn would then refuse.
 */
export function studentAllowances(deps: AppDeps, actor: Actor, now = new Date()): Allowance[] {
  const inst = actor.institute ? deps.config.institutes[actor.institute] : null;
  if (!inst || actor.role !== 'student') return [];
  const month = budgetWindow(now);
  const out: Allowance[] = Object.entries(inst.budgets.perStudentProvider).map(([provider, q]) => {
    const since = q.renews === 'never' ? ALL_TIME : month.start;
    return {
      provider, label: deps.config.providers[provider]?.label ?? provider,
      limitMicro: micro(q.usd), spentMicro: deps.usage.userProviderMicro(actor.id, provider, since),
      renews: q.renews, since, renewsAt: q.renews === 'never' ? null : month.end, source: 'config',
    };
  });
  const cap = inst.budgets.perStudentMonthlyUsd;
  if (cap === 'v1') {
    const v1 = deps.usage.v1StudentBudget(actor.id, actor.institute!, now);
    if (v1.limitMicro !== null) {
      out.push({ provider: null, label: 'Monthly AI budget', limitMicro: v1.limitMicro, spentMicro: deps.usage.userMonthMicro(actor.id, v1.since), renews: 'monthly', since: v1.since, renewsAt: v1.renewsAt, source: 'v1' });
    }
  } else if (cap !== null) {
    out.push({ provider: null, label: 'Monthly AI budget', limitMicro: micro(cap), spentMicro: deps.usage.userMonthMicro(actor.id, month.start), renews: 'monthly', since: month.start, renewsAt: month.end, source: 'config' });
  }
  return out;
}

/** The allowances a turn on this provider draws from: its own, and any that counts every provider. */
export const allowancesFor = (all: Allowance[], provider: string) => all.filter((a) => a.provider === null || a.provider === provider);
