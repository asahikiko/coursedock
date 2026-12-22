import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, FileDiff } from 'lucide-react';
import type { FileChange, MessagePart } from '@coursedock/contracts';
import { DiffLines } from './Timeline.tsx';
import type { UiMessage } from './store.ts';

/** Files the most recent turns changed, with +/− counts and unified diffs, like the Codex app's Review tab. */
export function collectChanges(messages: UiMessage[]): Array<FileChange & { added: number; removed: number; messageId: number }> {
  const byPath = new Map<string, FileChange & { added: number; removed: number; messageId: number }>();
  for (const m of messages) {
    if (m.role !== 'assistant' || !m.parts) continue;
    for (const p of m.parts as MessagePart[]) {
      if (p.type !== 'tool' || p.kind !== 'file_change') continue;
      const changes = p.output?.changes?.length ? p.output.changes : p.input.changes ?? [];
      for (const c of changes) {
        const added = c.diff.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++')).length;
        const removed = c.diff.split('\n').filter((l) => l.startsWith('-') && !l.startsWith('---')).length;
        byPath.set(c.path, { ...c, added, removed, messageId: m.id });
      }
    }
  }
  return [...byPath.values()];
}

export function ChangesPanel({ messages }: { messages: UiMessage[] }) {
  const changes = useMemo(() => collectChanges(messages), [messages]);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const totals = changes.reduce((t, c) => ({ added: t.added + c.added, removed: t.removed + c.removed }), { added: 0, removed: 0 });
  if (changes.length === 0) {
    return (
      <div className="px-3 py-10 text-center">
        <FileDiff size={28} className="mx-auto text-[var(--border-strong)]" />
        <p className="mt-3 text-[13px] text-[var(--muted)]">Edits the AI TA makes in this chat show up here as diffs.</p>
      </div>
    );
  }
  return (
    <div>
      <div className="flex items-center gap-2 px-3 py-2 text-[12.5px] text-[var(--muted)]">
        <span>{changes.length} changed file{changes.length === 1 ? '' : 's'}</span><span className="flex-1" />
        <span className="review-stat-add">+{totals.added}</span><span className="review-stat-del">−{totals.removed}</span>
      </div>
      {changes.map((c) => {
        const isOpen = open[c.path] ?? true;
        return (
          <div key={c.path} className="review-file">
            <button type="button" className="review-file-head" onClick={() => setOpen((o) => ({ ...o, [c.path]: !isOpen }))}>
              {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <span className="min-w-0 flex-1 truncate">{c.path}</span>
              <span className="review-stat-add">+{c.added}</span><span className="review-stat-del">−{c.removed}</span>
            </button>
            {isOpen && (c.diff ? <DiffLines diff={c.diff} /> : <div className="px-3 pb-2 text-[12px] text-[var(--muted)]">{c.kind}, no diff recorded</div>)}
          </div>
        );
      })}
    </div>
  );
}
