import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2, Plus, Trash2, UserMinus, UsersRound } from 'lucide-react';
import { GROUP_NAME_MAX, type Group } from '@coursedock/contracts';
import { api, ApiError } from '../api/client.ts';
import { useMe } from '../auth/RequireAuth.tsx';
import { Avatar } from '../ui/Avatar.tsx';
import { Page, Section } from '../ui/Page.tsx';
import { useToast } from '../ui/Toast.tsx';

/** One group's card: its members, a paste box to add accounts by email, and a delete control (v1's admin Groups panel). */
function GroupCard({ g }: { g: Group }) {
  const qc = useQueryClient();
  const { notify } = useToast();
  const [emails, setEmails] = useState('');
  const refresh = () => Promise.all([qc.invalidateQueries({ queryKey: ['groups'] }), qc.invalidateQueries({ queryKey: ['groups', 'all'] }), qc.invalidateQueries({ queryKey: ['classmates'] })]);
  const add = useMutation({
    mutationFn: (list: string[]) => api.addGroupMembers(g.id, list),
    onSuccess: async (r) => {
      setEmails('');
      await refresh();
      const notes = [r.added.length ? `Added ${r.added.length}.` : null, r.unknown.length ? `No account: ${r.unknown.join(', ')}.` : null, ...r.rejected.map((x) => `${x.email}: ${x.message}`)].filter(Boolean);
      notify(notes.join(' ') || 'Nothing to add.', r.unknown.length || r.rejected.length ? 'error' : 'success');
    },
    onError: (e) => notify(e instanceof ApiError ? e.message : 'Could not add members.', 'error'),
  });
  const remove = useMutation({
    mutationFn: (userId: number) => api.removeGroupMember(g.id, userId),
    onSuccess: () => refresh(),
    onError: (e) => notify(e instanceof ApiError ? e.message : 'Could not remove the member.', 'error'),
  });
  const del = useMutation({
    mutationFn: () => api.deleteGroup(g.id),
    onSuccess: async (r) => { await refresh(); notify(`Deleted ${g.name}${r.deletedChats ? ` and ${r.deletedChats} shared chat${r.deletedChats === 1 ? '' : 's'}` : ''}.`, 'success'); },
    onError: (e) => notify(e instanceof ApiError ? e.message : 'Could not delete the group.', 'error'),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const list = emails.split(/[\s,;]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (list.length && !add.isPending) add.mutate(list);
  };
  return (
    <div className="card mb-3 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <UsersRound size={16} className="text-[var(--accent)]" />
        <span className="text-[14.5px] font-medium">{g.name}</span>
        {g.instituteLabel && <span className="badge badge-muted">{g.instituteLabel}</span>}
        {g.mixed && <span className="badge badge-warn" title="Formed before groups were confined to one institute: it cannot grow until it is split">Spans institutes</span>}
        {g.createdBy === null && <span className="badge badge-muted" title="No student creator: only course staff manage it">Staff-managed</span>}
        <span className="flex-1" />
        <button type="button" className="btn btn-ghost btn-sm btn-danger" disabled={del.isPending} onClick={() => { if (confirm(`Delete the group "${g.name}"?\n\nIts shared chats are deleted for all members.`)) del.mutate(); }}><Trash2 size={14} /> Delete group</button>
      </div>
      <ul className="mt-3 divide-y divide-[var(--border)] rounded-lg border border-[var(--border)]">
        {g.members.length === 0 && <li className="px-3 py-2 text-[13px] text-[var(--muted)]">No members yet.</li>}
        {g.members.map((m) => (
          <li key={m.userId} className="flex items-center gap-2.5 px-3 py-2 text-[13.5px]">
            <Avatar name={m.displayName} src={m.avatarUrl} size={24} />
            <span className="min-w-0 flex-1 truncate">{m.displayName} <span className="text-[var(--muted)]">· {m.email}</span></span>
            <button type="button" className="icon-btn h-7 w-7" title={`Remove ${m.displayName} from ${g.name}`} aria-label={`Remove ${m.displayName}`} disabled={remove.isPending} onClick={() => remove.mutate(m.userId)}><UserMinus size={14} /></button>
          </li>
        ))}
      </ul>
      <form onSubmit={submit} className="mt-3 flex items-start gap-2">
        <textarea value={emails} onChange={(e) => setEmails(e.target.value)} rows={1} placeholder="Add members by email, separated by commas or new lines" className="input min-h-[38px] flex-1 resize-y text-[13px]" aria-label={`Add members to ${g.name}`} />
        <button type="submit" className="btn btn-secondary btn-sm" disabled={!emails.trim() || add.isPending}>{add.isPending ? <Loader2 size={14} className="spin" /> : <Plus size={14} />} Add</button>
      </form>
    </div>
  );
}

/** Admin: every project group, with membership managed directly (the single-institute rule still applies per address). */
export function StaffGroupsPage() {
  const { me } = useMe();
  const qc = useQueryClient();
  const { notify } = useToast();
  const q = useQuery({ queryKey: ['groups', 'all'], queryFn: api.allGroups, enabled: me.role === 'admin' });
  const [name, setName] = useState('');
  const create = useMutation({
    // Admin-created groups start empty (v1's admin-managed groups); the admin adds members below.
    mutationFn: (n: string) => api.createGroup(n, false),
    onSuccess: async () => { setName(''); await qc.invalidateQueries({ queryKey: ['groups'] }); },
    onError: (e) => notify(e instanceof ApiError ? e.message : 'Could not create the group.', 'error'),
  });
  if (me.role !== 'admin') return <Page title="Project groups"><Section title="Course admins only" description="Your own groups are on the Classmates page." /></Page>;
  const groups = q.data?.groups ?? [];
  return (
    <Page title="Project groups">
      <Section title="Project groups" description="Students start groups and invite classmates from the Classmates page; here course staff create groups, add or remove members, and delete groups. A group's shared chats go with it. Groups stay within one institute."
        actions={
          <form onSubmit={(e) => { e.preventDefault(); const n = name.trim(); if (n && !create.isPending) create.mutate(n); }} className="flex items-center gap-2">
            <input value={name} onChange={(e) => setName(e.target.value)} maxLength={GROUP_NAME_MAX} placeholder="New group name" className="input w-[200px]" aria-label="New group name" />
            <button type="submit" className="btn btn-primary btn-sm" disabled={!name.trim() || create.isPending}>{create.isPending ? <Loader2 size={14} className="spin" /> : <Plus size={14} />} Create</button>
          </form>
        }>
        {q.isPending && <div className="text-[13px] text-[var(--muted)]"><Loader2 size={14} className="spin mr-1 inline" /> Loading…</div>}
        {q.isError && <div className="text-[13px] text-[var(--danger)]">Could not load the groups.</div>}
        {q.data && groups.length === 0 && <div className="py-6 text-center text-[13.5px] text-[var(--muted)]">No project groups yet.</div>}
        {groups.length > 0 && <div className="text-[12.5px] text-[var(--muted)]">{groups.length} {groups.length === 1 ? 'group' : 'groups'}</div>}
      </Section>
      {groups.map((g) => <GroupCard key={g.id} g={g} />)}
    </Page>
  );
}
