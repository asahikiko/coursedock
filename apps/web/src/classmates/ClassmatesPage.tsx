import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { Loader2, Search, UserPlus } from 'lucide-react';
import type { Classmate, Group } from '@coursedock/contracts';
import { api, ApiError } from '../api/client.ts';
import { useMe } from '../auth/RequireAuth.tsx';
import { GroupsSection, useGroups } from '../groups/GroupsSection.tsx';
import { Avatar } from '../ui/Avatar.tsx';
import { Page } from '../ui/Page.tsx';
import { useToast } from '../ui/Toast.tsx';

const ROLE_LABEL: Record<string, string> = { undergrad: 'Undergraduate', master: 'Master', phd: 'PhD', staff: 'Staff' };

/** "Invite to <group>" for each of the viewer's groups the classmate is not in; the server refuses the rest, this only keeps the offer honest. */
function InviteButton({ c, g }: { c: Classmate; g: Group }) {
  const qc = useQueryClient();
  const { notify } = useToast();
  const invite = useMutation({
    mutationFn: () => api.inviteToGroup(g.id, c.email),
    onSuccess: () => { notify(`Invited ${c.displayName} to ${g.name}.`, 'success'); void qc.invalidateQueries({ queryKey: ['groups'] }); },
    onError: (e) => notify(e instanceof ApiError ? e.message : 'Could not send the invitation.', 'error'),
  });
  return (
    <button type="button" className="btn btn-secondary btn-sm" disabled={invite.isPending || invite.isSuccess} onClick={() => invite.mutate()}>
      {invite.isSuccess ? 'Invited ✓' : <><UserPlus size={13} /> Invite to {g.name}</>}
    </button>
  );
}

function ClassmateRow({ c, groups }: { c: Classmate; groups: Group[] }) {
  const { me } = useMe();
  const meta = [c.email, c.instituteLabel, c.department, c.role ? ROLE_LABEL[c.role] ?? c.role : null, c.entranceYear].filter(Boolean).join(' · ');
  // Project groups stay inside one institute, so a classmate from another one is listed but carries no invite button.
  const sameInstitute = me.institute !== null && c.institute === me.institute;
  const invitable = !c.me && sameInstitute ? groups.filter((g) => g.member && !c.groups.includes(g.name)) : [];
  return (
    // content-visibility lets the browser skip laying out rows far below the fold on a long roster.
    <li className={clsx('flex items-start gap-3.5 px-4 py-3', c.isStaff && 'bg-[linear-gradient(105deg,color-mix(in_srgb,var(--alt)_7%,transparent),transparent_48%)]')} style={{ contentVisibility: 'auto', containIntrinsicSize: '0 68px' }}>
      <Avatar name={c.displayName || c.email} src={c.avatarUrl} size={44} className={clsx('mt-0.5 ring-1 ring-[var(--border)]', c.isStaff && 'ring-2 ring-[color-mix(in_srgb,var(--alt)_45%,var(--border))]')} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className={clsx('text-[14.5px] font-medium', c.isStaff && 'text-[var(--alt)]')}>{c.displayName}{c.me && <span className="font-normal text-[var(--muted)]"> (you)</span>}</span>
          {c.isStaff && <span className="badge" style={{ background: 'color-mix(in srgb, var(--alt) 14%, transparent)', color: 'var(--alt)' }}>Course staff</span>}
          {c.isAudit && <span className="badge badge-warn">Audit</span>}
        </div>
        <div className="truncate text-[12.5px] text-[var(--muted)]" title={meta}>{meta}</div>
        {c.groups.length > 0 && <div className="text-[12.5px] text-[var(--muted)]">Groups: {c.groups.join(', ')}</div>}
        {c.github && <a href={c.github} target="_blank" rel="noopener noreferrer" className="text-[12.5px]">{c.github.replace(/^https?:\/\//, '')}</a>}
      </div>
      {invitable.length > 0 && <div className="flex shrink-0 flex-col items-end gap-1">{invitable.map((g) => <InviteButton key={g.id} c={c} g={g} />)}</div>}
    </li>
  );
}

/**
 * The course-wide roster, grouped by institute in the server's order (course
 * staff first, then confirmed students, then audit students). Photos are small
 * cached variants loaded lazily, so a long roster paints immediately.
 */
export function ClassmatesPage() {
  const q = useQuery({ queryKey: ['classmates'], queryFn: api.classmates, staleTime: 60_000 });
  const myGroups = useGroups();
  const [query, setQuery] = useState('');
  const groups = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const list = (q.data?.classmates ?? []).filter((c) => !needle || [c.displayName, c.email, c.department, c.instituteLabel, ...c.groups].filter(Boolean).join(' ').toLowerCase().includes(needle));
    const out: Array<{ key: string; label: string; members: Classmate[] }> = [];
    for (const c of list) {
      const key = c.institute ?? '';
      let g = out[out.length - 1];
      if (!g || g.key !== key) { g = { key, label: c.instituteLabel ?? 'Affiliation not selected', members: [] }; out.push(g); }
      g.members.push(c);
    }
    return out;
  }, [q.data, query]);
  const total = q.data?.classmates.length ?? 0;

  return (
    <Page title="Classmates">
      <GroupsSection />
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <label className="flex min-w-[240px] flex-1 items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-[13.5px] focus-within:border-[var(--accent)]">
          <Search size={15} className="shrink-0 text-[var(--muted)]" />
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search by name, email, department or group" className="w-full bg-transparent outline-none placeholder:text-[var(--muted)]" />
        </label>
        {q.data && <span className="text-[12.5px] text-[var(--muted)]">{total} {total === 1 ? 'account' : 'accounts'}</span>}
      </div>
      {q.isPending && <div className="text-[13px] text-[var(--muted)]"><Loader2 size={14} className="spin mr-1 inline" /> Loading the roster…</div>}
      {q.isError && <div className="card p-5 text-[13.5px] text-[var(--danger)]">Could not load the roster.</div>}
      {q.data && groups.length === 0 && <div className="card p-8 text-center text-[14px] text-[var(--muted)]">{total === 0 ? 'No accounts yet.' : 'No one matches that search.'}</div>}
      {groups.map((g) => (
        <section key={g.key} className="mb-5">
          <h2 className="mb-2 flex items-baseline gap-2 px-1 text-[13px] font-semibold uppercase tracking-wide text-[var(--muted)]">{g.label} <span className="font-normal normal-case tracking-normal">· {g.members.length}</span></h2>
          <ul className="card divide-y divide-[var(--border)] overflow-hidden">
            {g.members.map((c) => <ClassmateRow key={c.userId} c={c} groups={myGroups.data?.groups ?? []} />)}
          </ul>
        </section>
      ))}
    </Page>
  );
}
