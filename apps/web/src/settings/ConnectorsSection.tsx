import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ExternalLink, Loader2, RefreshCw, Trash2 } from 'lucide-react';
import { api, ApiError } from '../api/client.ts';
import { useMe } from '../auth/RequireAuth.tsx';
import { Section } from '../ui/Page.tsx';
import { useToast } from '../ui/Toast.tsx';

const Github = ({ size = 16 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden><path d="M12 .5C5.65.5.5 5.65.5 12c0 5.08 3.29 9.39 7.86 10.91.58.1.79-.25.79-.56v-2.17c-3.2.7-3.87-1.37-3.87-1.37-.52-1.33-1.28-1.68-1.28-1.68-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.55-.29-5.24-1.28-5.24-5.69 0-1.26.45-2.29 1.19-3.09-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.18 1.18a11 11 0 0 1 5.79 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.59.23 2.76.11 3.05.74.8 1.19 1.83 1.19 3.09 0 4.42-2.7 5.39-5.27 5.68.41.36.78 1.06.78 2.14v3.17c0 .31.21.67.8.56A11.5 11.5 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5Z"/></svg>
);

const RESULT_TEXT: Record<string, string> = {
  connected: 'GitHub connected and organisation membership active.',
  pending: 'GitHub connected. Accept the organisation invitation in your GitHub email, then press Check membership.',
  'linked-pending': 'GitHub connected, but the organisation enrolment failed. Press Check membership to retry.',
  'already-linked': 'That GitHub account is already linked to another course account.',
  expired: 'The connection attempt expired. Try again.',
  cancelled: 'GitHub connection cancelled.',
  error: 'GitHub connection failed. Try again later.',
};

/** Services the AI TA can work with. The GitHub callback lands here with `?connector=github&result=…`. */
export function ConnectorsSection() {
  const qc = useQueryClient();
  const { notify } = useToast();
  const { me } = useMe();
  const [params] = useSearchParams();
  const result = params.get('result');
  const connectors = useQuery({ queryKey: ['connectors'], queryFn: api.connectors });
  const github = connectors.data?.connectors.find((c) => c.id === 'github');
  const repos = useQuery({ queryKey: ['repositories'], queryFn: api.repositories, enabled: Boolean(github?.account) });
  const [name, setName] = useState('');
  const [kind, setKind] = useState<'project' | 'homework'>('project');
  const invalidate = () => { void qc.invalidateQueries({ queryKey: ['connectors'] }); void qc.invalidateQueries({ queryKey: ['repositories'] }); };
  const refresh = useMutation({ mutationFn: () => api.connectorRefresh('github'), onSuccess: invalidate });
  const disconnect = useMutation({ mutationFn: () => api.connectorDisconnect('github'), onSuccess: invalidate });
  const create = useMutation({
    mutationFn: () => api.createRepository(name, kind),
    onSuccess: (r) => { setName(''); notify(`Created ${r.repository.full_name}`, 'success'); invalidate(); },
    onError: (e) => notify(e instanceof ApiError ? e.message : 'Could not create the repository.', 'error'),
  });
  const remove = useMutation({
    mutationFn: (id: number) => api.deleteRepository(id),
    onSuccess: (r) => { notify(`Deleted ${r.full_name} from GitHub.`, 'success'); invalidate(); },
    onError: (e) => notify(e instanceof ApiError ? e.message : 'Could not delete the repository.', 'error'),
  });
  const confirmDelete = (r: { id: number; full_name: string; bindings: unknown[] }) => {
    const typed = prompt(`Permanently delete ${r.full_name} on GitHub? This removes all its branches${r.bindings.length ? ` and detaches ${r.bindings.length} chat${r.bindings.length === 1 ? '' : 's'}` : ''}. It cannot be undone.\n\nType the repository name to confirm:`);
    if (typed === null) return;
    if (typed.trim() !== r.full_name && typed.trim() !== r.full_name.split('/')[1]) return notify('The name did not match; nothing was deleted.', 'error');
    remove.mutate(r.id);
  };
  const state = github?.account?.state;
  const access = github?.account?.staffAccess ?? null;
  // Back from the GitHub redirect: bring the outcome into view below the profile form.
  useEffect(() => { if (params.get('connector')) document.getElementById('connectors')?.scrollIntoView({ block: 'start' }); }, [params]);

  return (
    <div id="connectors">
      <Section title="Connectors" description="Services the AI TA can work with on your behalf. Credentials stay on the server; the sandbox never sees them.">
        {result && <p className="mb-4 rounded-lg bg-[var(--accent-soft)] px-3 py-2 text-[13.5px]">{RESULT_TEXT[result] ?? result}</p>}
        {github && (
          <div className="rounded-xl border border-[var(--border)] p-4">
            <div className="flex flex-wrap items-center gap-3">
              <span className="grid h-9 w-9 place-items-center rounded-lg bg-[var(--hover)]"><Github size={18} /></span>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 font-medium">GitHub
                  {github.account && <span className={`badge ${state === 'active' ? 'badge-ok' : 'badge-warn'}`}>{state === 'active' ? 'active' : state}</span>}
                  {!github.configured && <span className="badge badge-muted">not configured</span>}
                </div>
                <div className="text-[13px] text-[var(--muted)]">
                  {!github.configured ? 'This server has no GitHub App configured.'
                    : github.account ? <>Linked as <span className="font-medium text-[var(--text)]">@{github.account.handle}</span>{github.account.lastError ? <span className="text-[var(--danger)]"> · {github.account.lastError}</span> : null}</>
                    : github.detail}
                </div>
              </div>
              {github.configured && !github.account && <a href="/api/connectors/github/connect" className="btn btn-primary"><Github size={15} /> Connect GitHub</a>}
              {github.account && (
                <>
                  <button type="button" onClick={() => refresh.mutate()} disabled={refresh.isPending} className="btn btn-secondary btn-sm"><RefreshCw size={13} className={refresh.isPending ? 'spin' : ''} /> Check membership</button>
                  <button type="button" onClick={() => { if (confirm('Disconnect GitHub from this account?')) disconnect.mutate(); }} className="btn btn-ghost btn-danger btn-sm">Disconnect</button>
                </>
              )}
            </div>
            {github.configured && !github.account && me.role !== 'student' && (
              <p className="mt-3 text-[13px] text-[var(--muted)]">Course staff: linking your GitHub account gives it read access to the student repositories you grade, so you can clone the commits named in grading bundles.</p>
            )}
            {github.account && access && (
              <div className="mt-5 rounded-lg bg-[var(--hover)] px-3 py-2.5 text-[13px]">
                <h3 className="font-semibold">Student repositories</h3>
                <p className="mt-1 text-[var(--muted)]">
                  {access.orgOwner ? 'Your account owns the course organisation on GitHub, so it can read every student repository.'
                    : state !== 'active' ? 'Once your organisation membership is active, your account is given read access to the student repositories you grade.'
                    : access.role === 'admin' ? <>As course staff your account reads every student repository: <span className="font-medium text-[var(--text)]">{access.repositories}</span> so far.</>
                    : <>As the institute TA for {me.instituteLabel ?? access.institute} your account reads your students' repositories: <span className="font-medium text-[var(--text)]">{access.repositories}</span> so far.</>}
                  {' '}Student repositories are not listed below; clone the commit named in a grading bundle with your own GitHub account. New repositories are added as students create them. Missing one? Press Check membership.
                </p>
              </div>
            )}
            {github.account && (
              <div className="mt-5">
                <h3 className="text-[13px] font-semibold">{access ? 'Your own repositories' : 'Your course repositories'}</h3>
                <ul className="mt-2 divide-y divide-[var(--border)] text-[13.5px]">
                  {(repos.data?.repositories ?? []).map((r) => (
                    <li key={r.id} className="flex items-center justify-between gap-3 py-2">
                      <a href={r.html_url} target="_blank" rel="noreferrer noopener" className="inline-flex min-w-0 items-center gap-1.5"><span className="truncate">{r.full_name}</span><ExternalLink size={12} /></a>
                      <span className="flex shrink-0 items-center gap-2 text-[12px] text-[var(--muted)]">
                        <span>{r.kind} · {r.mine ? 'yours' : 'assigned'} · {r.bindings.length} chat{r.bindings.length === 1 ? '' : 's'}</span>
                        {r.mine && (
                          <button type="button" onClick={() => confirmDelete(r)} disabled={remove.isPending} title="Delete this repository from GitHub" aria-label={`Delete ${r.full_name}`} className="btn btn-ghost btn-danger btn-sm px-1.5"><Trash2 size={13} /></button>
                        )}
                      </span>
                    </li>
                  ))}
                  {repos.data && repos.data.repositories.length === 0 && <li className="py-2 text-[var(--muted)]">No repositories yet.</li>}
                </ul>
                <p className="mt-2 text-[12px] text-[var(--muted)]">In any chat you can also ask the AI TA to create, select, push, open a pull request for, or delete one of your repositories; deletion always asks you to confirm first.</p>
                {state === 'active' && (
                  <form className="mt-3 flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); if (name.trim()) create.mutate(); }}>
                    <input value={name} onChange={(e) => setName(e.target.value)} placeholder="new-repository-name" className="input min-w-0 flex-1" />
                    <select value={kind} onChange={(e) => setKind(e.target.value as 'project' | 'homework')} className="input w-auto"><option value="project">project</option><option value="homework">homework</option></select>
                    <button type="submit" disabled={create.isPending} className="btn btn-primary">{create.isPending && <Loader2 size={14} className="spin" />} Create</button>
                  </form>
                )}
              </div>
            )}
          </div>
        )}
        {connectors.isPending && <div className="text-[13px] text-[var(--muted)]">Loading…</div>}
      </Section>
    </div>
  );
}
