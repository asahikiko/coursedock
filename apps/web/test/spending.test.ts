import { describe, it, expect } from 'vitest';
import type { MySpending, SpendingAllowance } from '@coursedock/contracts';
import { band, chatPath, hkDate, leftLabel, periodLabel, tightestAllowance, usdFine } from '../src/usage/format.ts';

const allowance = (over: Partial<SpendingAllowance>): SpendingAllowance => ({
  provider: 'primary', label: 'Primary', limitUsd: 100, spentUsd: 0, remainingUsd: 100, renews: 'monthly',
  since: '2026-08-31T16:00:00Z', renewsAt: '2026-09-30T16:00:00Z', source: 'config', ...over,
});
const spending = (allowances: SpendingAllowance[]): MySpending => ({
  periodStart: '2026-08-31T16:00:00Z', periodEnd: '2026-09-30T16:00:00Z', spentUsd: 0, runs: 0, allowances, byModel: [], recent: [],
});

describe('tightestAllowance', () => {
  const s = spending([
    allowance({ provider: 'primary', label: 'Primary', remainingUsd: 40 }),
    allowance({ provider: 'kimi', label: 'Kimi', remainingUsd: 3, renews: 'never', renewsAt: null }),
    allowance({ provider: null, label: 'Monthly AI budget', remainingUsd: 25 }),
  ]);
  it('counts only the route’s own provider and the all-provider budget', () => {
    expect(tightestAllowance(s, 'primary')?.label).toBe('Monthly AI budget');
    expect(tightestAllowance(s, 'kimi')?.label).toBe('Kimi');
    expect(tightestAllowance(s, 'secondary')?.label).toBe('Monthly AI budget');
  });
  it('is null when nothing personal limits the student', () => {
    expect(tightestAllowance(spending([]), 'primary')).toBeNull();
    expect(tightestAllowance(undefined, 'primary')).toBeNull();
  });
});

describe('leftLabel', () => {
  it('names the provider, and the period in a separate line', () => {
    expect(leftLabel(allowance({ remainingUsd: 87.4 }))).toBe('US$87.40 left on Primary');
    expect(leftLabel(allowance({ provider: null, label: 'Monthly AI budget', remainingUsd: 5 }))).toBe('US$5.00 left this month');
    expect(periodLabel(allowance({}))).toBe('Renews 1 Oct');
    expect(periodLabel(allowance({ renews: 'never', renewsAt: null }))).toBe('A one-off allowance for the whole course');
  });
  it('says when it is used up, including a live figure from a running reply', () => {
    expect(leftLabel(allowance({ remainingUsd: 0 }))).toBe('Primary allowance used up');
    expect(leftLabel(allowance({ remainingUsd: 10 }), 0)).toBe('Primary allowance used up');
  });
});

describe('band', () => {
  it('follows v1: low at 15% left, critical at 5%', () => {
    expect(band(100, 16)).toBe('ok');
    expect(band(100, 15)).toBe('low');
    expect(band(100, 5)).toBe('critical');
    expect(band(100, 0)).toBe('exhausted');
  });
});

describe('formatting', () => {
  it('keeps small reply costs visible', () => {
    expect(usdFine(0.0234)).toBe('US$0.023');
    expect(usdFine(0.0004)).toBe('<US$0.001');
    expect(usdFine(1.5)).toBe('US$1.50');
  });
  it('names renewal dates in Hong Kong time', () => {
    expect(hkDate('2026-09-30T16:00:00Z')).toBe('1 Oct');
  });
  it('links a reply to where its chat lives', () => {
    expect(chatPath({ id: 4, visibility: 'private' })).toBe('/chat/4');
    expect(chatPath({ id: 4, visibility: 'course' })).toBe('/posts/4');
    expect(chatPath({ id: 4, visibility: 'institute' })).toBe('/ask-ta/4');
  });
});
