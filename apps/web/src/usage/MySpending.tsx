import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { Loader2 } from 'lucide-react';
import type { SpendingAllowance, SpendingRun } from '@coursedock/contracts';
import { api } from '../api/client.ts';
import { Section } from '../ui/Page.tsx';
import { timeAgo } from '../ui/time.ts';
import { BAND_COLOR, band, chatPath, hkDate, hkMonthName, tokens, usd, usdFine } from './format.ts';

const STATUS_NOTE: Record<string, string> = {
  running: 'answering now', cancelled: 'stopped', failed: 'failed', timed_out: 'timed out', quota_interrupted: 'stopped at the budget',
};

function AllowanceCard({ a }: { a: SpendingAllowance }) {
  const b = band(a.limitUsd, a.remainingUsd);
  const spentPct = a.limitUsd > 0 ? Math.min(100, (a.spentUsd / a.limitUsd) * 100) : 100;
  const period = a.renews === 'never' ? 'One-off, for the course' : `Renews ${hkDate(a.renewsAt!)}`;
  return (
    <div className="rounded-xl border border-[var(--border)] p-3.5">
      <div className="flex items-baseline justify-between gap-2">
        <span className="font-medium">{a.provider ? `${a.label} allowance` : a.label}</span>
        <span className="shrink-0 whitespace-nowrap text-[12px] text-[var(--muted)]">{period}</span>
      </div>
      <div className="mt-1 flex flex-wrap items-baseline gap-x-1.5">
        <span className="text-2xl font-semibold tracking-tight" style={b === 'ok' ? undefined : { color: BAND_COLOR[b] }}>{b === 'exhausted' ? 'Used up' : usd(a.remainingUsd)}</span>
        <span className="text-[13px] text-[var(--muted)]">{b === 'exhausted' ? `all ${usd(a.limitUsd)} spent` : `left of ${usd(a.limitUsd)}`}</span>
      </div>
      <div role="progressbar" aria-label={`${a.label}: ${usd(a.spentUsd)} of ${usd(a.limitUsd)} spent`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(spentPct)}
        className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[var(--hover)]">
        <div className="h-full rounded-full" style={{ width: `${spentPct}%`, background: BAND_COLOR[b] }} />
      </div>
      <div className="mt-1.5 text-[12px] text-[var(--muted)]">
        {usd(a.spentUsd)} spent {a.since ? `since ${hkDate(a.since)}` : 'so far'} · {a.provider ? `covers ${a.label}’s models only` : 'counts every model'}
      </div>
      {b === 'exhausted' && (
        <div className="mt-1.5 text-[12px]" style={{ color: 'var(--danger)' }}>
          {a.provider ? 'Pick a model from another provider in the model picker, or ask your institute TA for more.' : 'Ask your institute TA if you need more.'}
        </div>
      )}
    </div>
  );
}

function RunRow({ r }: { r: SpendingRun }) {
  const note = r.status ? STATUS_NOTE[r.status] : undefined;
  return (
    <li className="flex items-center justify-between gap-3 py-2">
      <div className="min-w-0">
        <div className="truncate">
          {r.chat ? <Link to={chatPath(r.chat)} className="hover:underline">{r.chat.title}</Link> : <span className="text-[var(--muted)]">Chat no longer available</span>}
        </div>
        <div className="truncate text-[12px] text-[var(--muted)]">
          {timeAgo(r.at)} · {r.model}{r.provider ? ` via ${r.provider}` : ''}{r.totalTokens ? ` · ${tokens(r.totalTokens)} tokens` : ''}
          {note && <> · <span style={r.status === 'quota_interrupted' ? { color: 'var(--danger)' } : undefined}>{note}</span></>}
        </div>
      </div>
      <span className="shrink-0 tabular-nums text-[var(--text-2)]" title={r.costUsd === null ? 'This reply could not be priced' : undefined}>{r.costUsd === null ? '—' : usdFine(r.costUsd)}</span>
    </li>
  );
}

/** The viewer's own spending: allowances left, this month by model, and the replies it went on. */
export function MySpending({ student }: { student: boolean }) {
  const q = useQuery({ queryKey: ['usage', 'me'], queryFn: api.usageMe });
  if (q.isPending) return <Section title="Your AI spending"><div className="text-[13px] text-[var(--muted)]"><Loader2 size={14} className="spin mr-1 inline" /> Loading…</div></Section>;
  if (q.isError) return <Section title="Your AI spending" description="Your spending could not be loaded. Try again in a moment." />;
  const s = q.data;
  return (
    <>
      <Section title="Your AI spending" description={`${hkMonthName(s.periodStart)}, Hong Kong time. The month's total starts again on ${hkDate(s.periodEnd)}.`}>
        <div className="flex flex-wrap items-baseline gap-x-2">
          <span className="text-3xl font-semibold tracking-tight">{usd(s.spentUsd)}</span>
          <span className="text-[13px] text-[var(--muted)]">spent this month on {s.runs} AI {s.runs === 1 ? 'reply' : 'replies'}</span>
        </div>
        {s.allowances.length > 0 && <div className="mt-4 grid gap-3 sm:grid-cols-2">{s.allowances.map((a) => <AllowanceCard key={a.provider ?? '*'} a={a} />)}</div>}
        {s.allowances.length === 0 && student && <p className="mt-3 text-[13px] text-[var(--muted)]">Your institute sets no personal limit on AI spending.</p>}
        <p className="mt-4 text-[12px] leading-relaxed text-[var(--muted)]">
          Each reply is priced from the tokens it used, at the course’s rates. The whole conversation goes to the model again with every
          message, so a reply late in a long chat costs more than the first one. Start a new chat when you change topic.
        </p>
      </Section>
      {s.byModel.length > 0 && (
        <Section title="This month by model">
          <ul className="divide-y divide-[var(--border)] text-[13.5px]">
            {s.byModel.map((m) => (
              <li key={`${m.provider}:${m.model}`} className="flex items-center justify-between gap-3 py-1.5">
                <span className="min-w-0 truncate">{m.model}{m.provider && <span className="text-[var(--muted)]"> via {m.provider}</span>}</span>
                <span className="shrink-0 tabular-nums text-[var(--text-2)]">{m.runs} {m.runs === 1 ? 'reply' : 'replies'} · {tokens(m.totalTokens)} tokens · {usd(m.usd)}</span>
              </li>
            ))}
          </ul>
        </Section>
      )}
      <Section title="Recent replies" description={s.recent.length > 1 ? `Your last ${s.recent.length} AI replies, newest first.` : undefined}>
        {s.recent.length === 0
          ? <p className="text-[13px] text-[var(--muted)]">No AI replies yet.</p>
          : <ul className="divide-y divide-[var(--border)] text-[13.5px]">{s.recent.map((r, i) => <RunRow key={r.attemptId ?? i} r={r} />)}</ul>}
      </Section>
    </>
  );
}
