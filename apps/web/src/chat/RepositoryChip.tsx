import { useEffect } from 'react';
import { useNavigate } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, ExternalLink, GitBranch, Plus, Settings } from 'lucide-react';
import { api, ApiError } from '../api/client.ts';
import { Menu, type MenuItem } from '../ui/Menu.tsx';

/**
 * Composer chip: which GitHub repository this chat works in. Shown whenever the
 * server has GitHub enabled, so a student who has not linked an account is
 * pointed at Settings and a linked one can create a repository without leaving
 * the chat. The agent can do the same through its repository tools.
 */
export function RepositoryChip({ threadId, disabled, onNotice }: { threadId: number | null; disabled: boolean; onNotice: (m: string, level?: 'error' | 'success' | 'info') => void }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const binding = useQuery({ queryKey: ['thread-repo', threadId], queryFn: () => api.threadRepository(threadId!), enabled: threadId !== null });
  const available = binding.data?.available === true;
  const connectors = useQuery({ queryKey: ['connectors'], queryFn: api.connectors, enabled: available, staleTime: 60_000 });
  const github = connectors.data?.connectors.find((c) => c.id === 'github');
  const linked = github?.account?.state === 'active';
  const repos = useQuery({ queryKey: ['repositories'], queryFn: api.repositories, enabled: available && Boolean(github?.account), retry: false });
  useEffect(() => {
    const onChange = () => { void qc.invalidateQueries({ queryKey: ['thread-repo'] }); void qc.invalidateQueries({ queryKey: ['repositories'] }); void qc.invalidateQueries({ queryKey: ['connectors'] }); };
    window.addEventListener('d8:repositories', onChange);
    return () => window.removeEventListener('d8:repositories', onChange);
  }, [qc]);
  const invalidate = () => { void qc.invalidateQueries({ queryKey: ['thread-repo', threadId] }); void qc.invalidateQueries({ queryKey: ['repositories'] }); };
  const bind = useMutation({
    mutationFn: (repositoryId: number | null) => api.bindRepository(threadId!, repositoryId),
    onSuccess: invalidate,
    onError: (e) => onNotice(e instanceof ApiError ? e.message : 'Could not change the repository.', 'error'),
  });
  const create = useMutation({
    mutationFn: async (name: string) => {
      const r = await api.createRepository(name, 'project');
      await api.bindRepository(threadId!, r.repository.id);
      return r.repository;
    },
    onSuccess: (r) => { onNotice(`Created ${r.full_name} and selected it for this chat.`, 'success'); invalidate(); },
    onError: (e) => onNotice(e instanceof ApiError ? e.message : 'Could not create the repository.', 'error'),
  });
  if (threadId === null || !available || !github?.configured) return null;
  const current = binding.data?.repository ?? null;
  const list = repos.data?.repositories ?? [];
  const busy = disabled || bind.isPending || create.isPending;

  const items: MenuItem[] = [{ heading: 'GitHub repository' }];
  if (!github.account) {
    items.push({ label: 'Connect your GitHub account', icon: <Settings size={13} />, hint: 'Settings', onSelect: () => navigate('/settings') });
  } else if (!linked) {
    items.push({ label: 'Finish joining the course organisation', icon: <Settings size={13} />, hint: 'Settings', onSelect: () => navigate('/settings') });
  } else {
    items.push({ label: 'No repository', hint: !current ? '✓' : undefined, onSelect: () => bind.mutate(null) });
    for (const r of list) items.push({ label: r.full_name, hint: current?.id === r.id ? '✓' : r.kind, onSelect: () => bind.mutate(r.id) });
    items.push('divider');
    items.push({ label: 'Create repository…', icon: <Plus size={13} />, onSelect: () => { const name = prompt('Name for the new private repository (the course prefix and your GitHub login are added automatically):'); if (name?.trim()) create.mutate(name.trim()); } });
    if (current) items.push({ label: 'Open this branch on GitHub', icon: <ExternalLink size={13} />, onSelect: () => window.open(`${current.html_url}/tree/${encodeURIComponent(current.branch_name)}`, '_blank', 'noopener') });
  }
  return (
    <Menu align="left" placement="top"
      trigger={(open) => (
        <button type="button" className="chip" data-active={open || current ? 'true' : undefined} disabled={busy}
          title={current?.last_error ? `Last push failed: ${current.last_error}` : current ? `Branch ${current.branch_name}${current.last_commit_sha ? ` · last push ${current.last_commit_sha.slice(0, 7)}` : ''}` : linked ? 'Work in a GitHub repository' : 'Connect GitHub to work in a repository'}>
          <GitBranch size={13} />
          <span className="max-w-[160px] truncate">{current ? current.full_name.split('/')[1] : linked ? 'No repository' : 'GitHub'}</span>
          {current?.last_error && <span className="text-[var(--danger)]">!</span>}
          <ChevronDown size={12} className="text-[var(--muted)]" />
        </button>
      )}
      items={items} />
  );
}
