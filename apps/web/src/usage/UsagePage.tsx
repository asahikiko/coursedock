import { useQuery } from '@tanstack/react-query';
import { api } from '../api/client.ts';
import { useMe } from '../auth/RequireAuth.tsx';
import { Page, Section } from '../ui/Page.tsx';
import { MySpending } from './MySpending.tsx';
import { usd } from './format.ts';
const pct = (spent: number, limit: number | null) => (limit ? Math.min(100, Math.round((spent / limit) * 100)) : null);

function Bar({ spent, limit }: { spent: number; limit: number | null }) {
  const p = pct(spent, limit);
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--hover)]">
      <div className="h-full rounded-full" style={{ width: `${p ?? 5}%`, background: p !== null && p >= 90 ? 'var(--danger)' : 'var(--accent)' }} />
    </div>
  );
}

/** The per-student monthly cap as staff should read it; `v1` means v1's Admin → AI spending holds the figure. */
function perStudent(cap: number | 'v1' | null, v1Usd: number | null | undefined): string {
  if (cap === 'v1') return v1Usd == null ? 'no cap (set in v1)' : `${usd(v1Usd)} by default (set in v1)`;
  return cap === null ? 'no cap' : usd(cap);
}

export function UsagePage() {
  const { me } = useMe();
  const isAdmin = me.role === 'admin';
  const overview = useQuery({ queryKey: ['usage', 'overview'], queryFn: api.usageOverview, enabled: isAdmin });
  const institute = useQuery({ queryKey: ['usage', 'institute', me.institute], queryFn: () => api.usageInstitute(me.institute!), enabled: Boolean(me.institute) && me.role !== 'student' });

  return (
    <Page title="AI spending">
      <MySpending student={me.role === 'student'} />
      {isAdmin && overview.data && (
        <>
          <Section title="Institutes this month" description={`Billing period from ${overview.data.periodStart} UTC`}>
            <div className="grid gap-3 sm:grid-cols-2">
              {overview.data.institutes.map((i: any) => (
                <div key={i.code} className="rounded-xl border border-[var(--border)] p-3.5">
                  <div className="flex items-baseline justify-between"><span className="font-medium">{i.label}</span><span className="text-[13px] text-[var(--muted)]">{i.budgets.monthlyUsd === null ? 'no cap' : `of ${usd(i.budgets.monthlyUsd)}`}</span></div>
                  <div className="mt-1 text-2xl font-semibold tracking-tight">{usd(i.usd)}</div>
                  <div className="mt-2"><Bar spent={i.usd} limit={i.budgets.monthlyUsd} /></div>
                  <div className="mt-1.5 text-[12px] text-[var(--muted)]">per student: {perStudent(i.budgets.perStudentMonthlyUsd, i.v1PerStudentUsd)}</div>
                  {Object.entries(i.budgets.perStudentProvider ?? {}).length > 0 && (
                    <div className="mt-1 text-[12px] text-[var(--muted)]">
                      per student by provider: {Object.entries(i.budgets.perStudentProvider as Record<string, { usd: number; renews: string }>)
                        .map(([id, q]) => `${id} ${usd(q.usd)}${q.renews === 'never' ? ' (one-off)' : ''}`)
                        .join(' · ')}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </Section>
          <Section title="Providers" description="Configured in config/providers.yaml; keys live in .env. See skills/configure-institute-provider.">
            <div className="grid gap-3 sm:grid-cols-2">
              {overview.data.providers.map((p: any) => (
                <div key={p.id} className="rounded-xl border border-[var(--border)] p-3.5 text-[13px]">
                  <div className="flex items-center justify-between"><span className="font-medium">{p.label}</span><span className={`badge ${p.configured ? 'badge-ok' : 'badge-muted'}`}>{p.configured ? 'configured' : 'no key'}</span></div>
                  <div className="mt-1 text-[var(--muted)]">wires: {p.endpoints.join(', ') || 'none'}</div>
                  <div className="text-[var(--muted)]">models: {p.models.join(', ') || 'none'}</div>
                </div>
              ))}
            </div>
          </Section>
        </>
      )}

      {institute.data && (
        <Section title={`${institute.data.institute.label} this month`} description={`${usd(institute.data.totalUsd)}${institute.data.institute.budgets.monthlyUsd !== null ? ` of ${usd(institute.data.institute.budgets.monthlyUsd)}` : ''}`}>
          <Bar spent={institute.data.totalUsd} limit={institute.data.institute.budgets.monthlyUsd} />
          <div className="mt-5 grid gap-6 md:grid-cols-2">
            <div>
              <h3 className="text-[12px] font-semibold uppercase tracking-wide text-[var(--muted)]">By provider</h3>
              <ul className="mt-2 divide-y divide-[var(--border)] text-[13.5px]">{institute.data.byProvider.map((p: any) => <li key={p.provider} className="flex justify-between py-1.5"><span>{p.label}</span><span className="text-[var(--text-2)]">{usd(p.usd)} · {p.attempts} runs</span></li>)}</ul>
              <h3 className="mt-5 text-[12px] font-semibold uppercase tracking-wide text-[var(--muted)]">Routes</h3>
              <ul className="mt-2 divide-y divide-[var(--border)] text-[13.5px]">{institute.data.routes.map((r: any) => <li key={r.id} className="flex items-center justify-between py-1.5"><span>{r.model} <span className="text-[var(--muted)]">via {r.provider} on {r.harness}</span></span>{!r.configured && <span className="badge badge-danger">key missing</span>}</li>)}</ul>
            </div>
            <div>
              <h3 className="text-[12px] font-semibold uppercase tracking-wide text-[var(--muted)]">By student</h3>
              <ul className="scrollbar-thin mt-2 max-h-96 divide-y divide-[var(--border)] overflow-auto text-[13.5px]">{institute.data.byStudent.map((s: any) => <li key={s.userId} className="flex justify-between py-1.5"><span className="truncate">{s.name ?? s.email}</span><span className="shrink-0 text-[var(--text-2)]">{usd(s.usd)} · {s.attempts}</span></li>)}</ul>
            </div>
          </div>
        </Section>
      )}
    </Page>
  );
}
