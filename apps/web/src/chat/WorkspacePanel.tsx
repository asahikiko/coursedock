import { useMutation, useQuery } from '@tanstack/react-query';
import { Download, File, FileCode2, FileImage, FileText, Folder, FolderOpen, RefreshCw, Table2, Trash2 } from 'lucide-react';
import clsx from 'clsx';
import { api, ApiError } from '../api/client.ts';
import { useToast } from '../ui/Toast.tsx';

const fmt = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
function iconFor(path: string) {
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  if (['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp'].includes(ext)) return FileImage;
  if (['py', 'js', 'ts', 'r', 'sh', 'ipynb', 'sql', 'json', 'yaml', 'yml', 'toml'].includes(ext)) return FileCode2;
  if (['csv', 'tsv', 'xlsx', 'parquet'].includes(ext)) return Table2;
  if (['md', 'txt', 'pdf', 'html'].includes(ext)) return FileText;
  return File;
}

/** `sharedBy` is the size of the chat's branch family; the folder is one for all of them. `note` is an extra word about whose folder this is (a group chat). */
export function WorkspacePanel({ threadId, version, onClose, sharedBy = 1, note }: { threadId: number; version: number; onClose?: () => void; sharedBy?: number; note?: string }) {
  const q = useQuery({ queryKey: ['files', threadId, version], queryFn: () => api.files(threadId) });
  const { notify } = useToast();
  const files = q.data?.files ?? [];
  const bytes = q.data?.bytes ?? 0;
  const limit = q.data?.limitBytes ?? 0;
  const repository = q.data?.repository ?? false;
  const full = limit > 0 && bytes > limit;
  const nearlyFull = limit > 0 && !full && bytes > limit * 0.8;
  // Deleting is the student's way out of a full folder: the agent's turns are stopped as they start once it is over the limit.
  const remove = useMutation({
    mutationFn: (path: string | null) => (path === null ? api.clearFiles(threadId) : api.deleteFile(threadId, path)),
    onSuccess: (r, path) => { notify(path === null ? `Workspace cleared (${r.removed} item${r.removed === 1 ? '' : 's'}).` : 'Deleted.', 'success'); void q.refetch(); },
    onError: (e) => notify(e instanceof ApiError ? e.message : 'Could not delete.', 'error'),
  });
  const clearAll = () => {
    const what = sharedBy > 1 ? ` for this chat and its ${sharedBy - 1} branch${sharedBy === 2 ? '' : 'es'}` : '';
    const repo = repository ? ' This is the repository checkout: anything not pushed to GitHub is lost.' : '';
    if (confirm(`Delete every file in this workspace${what}? The AI TA's saved work here is removed; your chat messages stay.${repo}`)) remove.mutate(null);
  };
  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2 px-3 pt-2 text-[12.5px] text-[var(--muted)]">
        <span>{files.length} file{files.length === 1 ? '' : 's'}</span>
        {limit > 0 && <span className={clsx('truncate', full ? 'text-[var(--danger)]' : nearlyFull ? 'text-[var(--warn)]' : '')} title={full ? 'Over the size limit: the AI TA cannot answer until files are deleted.' : 'Space used by this workspace.'}>· {fmt(bytes)} of {fmt(limit)}</span>}
        {repository && <span className="truncate" title="This chat is bound to a repository: its checkout is the workspace, so these are the checkout's files and size.">· repository checkout</span>}
        {sharedBy > 1 && <span className="truncate" title="This chat and its branches work in one folder: files any of them creates show here.">· shared by {sharedBy} chats</span>}
        {note && <span className="truncate" title={note}>· {note}</span>}
        <span className="flex-1" />
        {files.length > 0 && <button type="button" className="icon-btn h-7 w-7" onClick={clearAll} disabled={remove.isPending} title="Delete every file" aria-label="Delete every file"><Trash2 size={13} /></button>}
        <button type="button" className="icon-btn h-7 w-7" onClick={() => q.refetch()} title="Refresh" aria-label="Refresh"><RefreshCw size={13} className={q.isFetching ? 'spin' : ''} /></button>
        {onClose && <button type="button" className="icon-btn h-7 w-7 md:hidden" onClick={onClose} aria-label="Close">✕</button>}
      </div>
      {full && (
        <div className="mx-2 mt-2 rounded-lg bg-[var(--danger-soft,rgba(220,38,38,0.12))] px-3 py-2 text-[12.5px] text-[var(--danger)]">
          This workspace is over its size limit, so the AI TA cannot answer in this chat or its branches. Delete large entries below (hover one), or delete everything with the bin icon above. Tool folders such as .venv count too.
        </div>
      )}
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto p-2">
        {files.length === 0 ? (
          <div className="px-3 py-10 text-center">
            <FolderOpen size={28} className="mx-auto text-[var(--border-strong)]" />
            <p className="mt-3 text-[13px] text-[var(--muted)]">Files the AI TA creates in this chat will appear here, ready to download.</p>
          </div>
        ) : (
          <ul>
            {files.map((f) => {
              const Icon = f.kind === 'folder' ? Folder : iconFor(f.path);
              const label = (
                <>
                  <Icon size={16} className="shrink-0 text-[var(--muted)]" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-mono text-[12.5px]">{f.path}{f.kind === 'folder' ? '/' : ''}</span>
                    <span className="block text-[11px] text-[var(--muted)]">{f.kind === 'folder' ? `folder · ${fmt(f.size)}` : fmt(f.size)}</span>
                  </span>
                </>
              );
              return (
                <li key={f.path} className="group flex items-center gap-1 rounded-lg hover:bg-[var(--hover)]">
                  {f.kind === 'folder' ? (
                    <span className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] text-[var(--text)]" title="A folder a tool fills on its own (packages, caches, version control). It is not downloadable, but it counts toward the size limit and can be deleted.">{label}</span>
                  ) : (
                    <a href={`/api/threads/${threadId}/files/download?path=${encodeURIComponent(f.path)}`} download
                      className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] text-[var(--text)]">
                      {label}
                      <Download size={14} className="shrink-0 text-[var(--muted)] opacity-0 transition-opacity group-hover:opacity-100" />
                    </a>
                  )}
                  <button type="button" className="icon-btn mr-1 h-7 w-7 shrink-0 opacity-0 transition-opacity group-hover:opacity-100 focus:opacity-100" disabled={remove.isPending}
                    onClick={() => { if (confirm(`Delete ${f.path}?`)) remove.mutate(f.path); }} title={`Delete ${f.path}`} aria-label={`Delete ${f.path}`}><Trash2 size={13} /></button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
