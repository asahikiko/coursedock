import type { MySpending, SpendingAllowance, ThreadVisibility } from '@coursedock/contracts';

export const usd = (n: number) => `US$${n.toFixed(2)}`;

/** One reply usually costs cents, so small amounts keep a third decimal instead of rounding to nothing. */
export function usdFine(n: number): string {
  if (n >= 1 || n === 0) return usd(n);
  return n >= 0.001 ? `US$${n.toFixed(3)}` : '<US$0.001';
}

export function tokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

/**
 * The allowance a turn on this provider runs out of first, or null when nothing
 * personal limits it. The server enforces every allowance that applies; the
 * tightest is the one worth showing.
 */
export function tightestAllowance(spending: MySpending | undefined, provider: string): SpendingAllowance | null {
  const binding = (spending?.allowances ?? []).filter((a) => a.provider === null || a.provider === provider);
  return binding.reduce<SpendingAllowance | null>((min, a) => (min === null || a.remainingUsd < min.remainingUsd ? a : min), null);
}

export type Band = 'ok' | 'low' | 'critical' | 'exhausted';

/** v1's warning bands, so both apps colour a budget alike: low at 15% left, critical at 5%. */
export function band(limitUsd: number, remainingUsd: number): Band {
  if (remainingUsd <= 0) return 'exhausted';
  const left = limitUsd > 0 ? remainingUsd / limitUsd : 0;
  return left <= 0.05 ? 'critical' : left <= 0.15 ? 'low' : 'ok';
}

export const BAND_COLOR: Record<Band, string> = { ok: 'var(--accent)', low: 'var(--warn)', critical: 'var(--danger)', exhausted: 'var(--danger)' };

/** What the composer says is left for the selected model, naming the allowance; `periodLabel` says over what. */
export function leftLabel(a: SpendingAllowance, remainingUsd = a.remainingUsd): string {
  if (remainingUsd <= 0) return a.provider ? `${a.label} allowance used up` : 'Monthly AI budget used up';
  return `${usd(remainingUsd)} left${a.provider ? ` on ${a.label}` : ' this month'}`;
}

export function periodLabel(a: SpendingAllowance): string {
  return a.renews === 'never' ? 'A one-off allowance for the whole course' : `Renews ${hkDate(a.renewsAt!)}`;
}

// Budget boundaries are Hong Kong midnights; naming them in the viewer's zone would put a renewal on the wrong day.
const hkDay = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'Asia/Hong_Kong' });
const hkMonth = new Intl.DateTimeFormat('en-GB', { month: 'long', year: 'numeric', timeZone: 'Asia/Hong_Kong' });
export const hkDate = (iso: string) => hkDay.format(new Date(iso));
export const hkMonthName = (iso: string) => hkMonth.format(new Date(iso));

/** Where a reply's chat opens: a private chat, a public post, or an institute TA queue. */
export const chatPath = (chat: { id: number; visibility: ThreadVisibility }) =>
  chat.visibility === 'private' ? `/chat/${chat.id}` : chat.visibility === 'course' ? `/posts/${chat.id}` : `/ask-ta/${chat.id}`;
