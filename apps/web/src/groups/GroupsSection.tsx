import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import { Check, Loader2, Plus, UsersRound, X } from 'lucide-react';
import { GROUP_NAME_MAX, type Group, type GroupInvitation } from '@coursedock/contracts';
import { api, ApiError } from '../api/client.ts';
import { useMe } from '../auth/RequireAuth.tsx';
import { useChat } from '../chat/context.tsx';
import { Avatar } from '../ui/Avatar.tsx';
import { useToast } from '../ui/Toast.tsx';

/** The viewer's project groups, invitations waiting for an answer, and the form that starts a group, as v1 showed them on the Classmates page. */
export function useGroups() {
  return useQuery({ queryKey: ['groups'], queryFn: api.groups, staleTime: 60_000 });
}

function InvitationRow({ inv }: { inv: GroupInvitation }) {
  const qc = useQueryClient();
  const store = useChat();
  const { notify } = useToast();
  const respond = useMutation({
    mutationFn: (accept: boolean) => api.respondToInvitation(inv.id, accept),
    onSuccess: async (r) => {
      await Promise.all([qc.invalidateQueries({ queryKey: ['groups'] }), qc.invalidateQueries({ queryKey: ['classmates'] })]);
      if (r.accepted) { await store.refreshThreads(); notify(`You joined ${inv.group.name}.`, 'success'); }
    },
    onError: (e) => notify(e instanceof ApiError ? e.message : 'Could not answer the invitation.', 'error'),
  });
  return (
    <li className="flex flex-wrap items-center gap-2 px-4 py-2.5 text-[13.5px]">
      <span className="min-w-0 flex-1"><b>{inv.group.name}</b> <span className="text-[var(--muted)]">· invited by {inv.from.displayName}</span></span>
      <button type="button" className="btn btn-primary btn-sm" disabled={respond.isPending} onClick={() => respond.mutate(true)}><Check size={14} /> Accept</button>
      <button type="button" className="btn btn-secondary btn-sm" disabled={respond.isPending} onClick={() => respond.mutate(false)}><X size={14} /> Decline</button>
    </li>
  );
}

function GroupRow({ g }: { g: Group }) {
  const navigate = useNavigate();
  return (
    <li className="flex items-start gap-3 px-4 py-3">
      <span className="mt-0.5 grid h-9 w-9 shrink-0 place-items-center rounded-full bg-[var(--accent-soft)] text-[var(--accent)]"><UsersRound size={17} /></span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-[14px] font-medium">{g.name}</span>
          {g.mine && <span className="badge badge-muted">You created it</span>}
          {g.instituteLabel && <span className="badge badge-muted">{g.instituteLabel}</span>}
          {g.mixed && <span className="badge badge-warn" title="Formed before groups were confined to one institute; it keeps working but cannot grow">Spans institutes</span>}
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[12.5px] text-[var(--muted)]">
          {g.members.map((m) => <span key={m.userId} className="inline-flex items-center gap-1"><Avatar name={m.displayName} src={m.avatarUrl} size={18} />{m.displayName}{m.me && ' (you)'}</span>)}
        </div>
      </div>
      <button type="button" className="btn btn-secondary btn-sm shrink-0" onClick={() => navigate('/')} title="Its shared chats are in the sidebar">Open chats</button>
    </li>
  );
}

export function GroupsSection() {
  const { me } = useMe();
  const q = useGroups();
  const qc = useQueryClient();
  const { notify } = useToast();
  const [name, setName] = useState('');
  const create = useMutation({
    mutationFn: (n: string) => api.createGroup(n),
    onSuccess: async (r) => { setName(''); await Promise.all([qc.invalidateQueries({ queryKey: ['groups'] }), qc.invalidateQueries({ queryKey: ['classmates'] })]); notify(`Started the group ${r.group.name}. Invite classmates from the roster below.`, 'success'); },
    onError: (e) => notify(e instanceof ApiError ? e.message : 'Could not create the group.', 'error'),
  });
  const submit = (e: FormEvent) => { e.preventDefault(); const n = name.trim(); if (n && !create.isPending) create.mutate(n); };
  const groups = q.data?.groups ?? [];
  const invitations = q.data?.invitations ?? [];
  const canCreate = me.role === 'admin' || me.institute !== null;
  return (
    <section className="card mb-5 overflow-hidden">
      <div className="flex flex-wrap items-start justify-between gap-3 px-4 pt-4">
        <div>
          <h2 className="text-[15px] font-semibold">Project groups</h2>
          <p className="mt-0.5 text-[13px] text-[var(--muted)]">A group shares chats with the AI TA: every member reads and continues them from the sidebar. Groups stay within one institute.</p>
        </div>
        <form onSubmit={submit} className="flex items-center gap-2">
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={GROUP_NAME_MAX} placeholder={canCreate ? 'New group name' : 'Choose your institute first'} disabled={!canCreate} className="input w-[200px]" aria-label="New group name" />
          <button type="submit" className="btn btn-primary btn-sm" disabled={!canCreate || !name.trim() || create.isPending}>{create.isPending ? <Loader2 size={14} className="spin" /> : <Plus size={14} />} Start a group</button>
        </form>
      </div>
      {q.isPending && <div className="px-4 py-3 text-[13px] text-[var(--muted)]"><Loader2 size={14} className="spin mr-1 inline" /> Loading…</div>}
      {invitations.length > 0 && (
        <div className="mt-3 border-t border-[var(--border)]">
          <div className="menu-label px-4 pt-3">Invitations</div>
          <ul className="divide-y divide-[var(--border)]">{invitations.map((inv) => <InvitationRow key={inv.id} inv={inv} />)}</ul>
        </div>
      )}
      <div className="mt-3 border-t border-[var(--border)]">
        {q.data && groups.length === 0 && <div className="px-4 py-4 text-[13.5px] text-[var(--muted)]">You are not in a group yet. Start one, or wait for an invitation from a classmate.</div>}
        {groups.length > 0 && <ul className="divide-y divide-[var(--border)]">{groups.map((g) => <GroupRow key={g.id} g={g} />)}</ul>}
      </div>
    </section>
  );
}
