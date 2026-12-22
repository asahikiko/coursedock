import { useEffect, useRef, useState, type ReactNode } from 'react';
import clsx from 'clsx';

export type MenuItem = { label: string; icon?: ReactNode; onSelect: () => void; danger?: boolean; disabled?: boolean; hint?: string } | 'divider' | { heading: string };

/**
 * A small popover menu anchored to its trigger. Closes on outside click, Escape, or selection.
 * The popover is sized against its trigger, so under a short trigger long labels are cut to
 * fit; `fitLabels` sizes it to its widest row instead, up to the viewport.
 */
export function Menu({ trigger, items, align = 'left', placement = 'bottom', className, fitLabels = false }: { trigger: (open: boolean) => ReactNode; items: MenuItem[]; align?: 'left' | 'right'; placement?: 'top' | 'bottom'; className?: string; fitLabels?: boolean }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);
  return (
    <div ref={ref} className={clsx('relative inline-flex', className)}>
      <div onClick={(e) => { e.stopPropagation(); setOpen((o) => !o); }} className="inline-flex">{trigger(open)}</div>
      {open && (
        <div className={clsx('menu fade-up max-h-[60vh] overflow-y-auto', fitLabels && 'w-max max-w-[calc(100vw_-_2rem)]', placement === 'top' ? 'bottom-full mb-1' : 'top-full mt-1', align === 'right' ? 'right-0' : 'left-0')} role="menu">
          {items.map((item, i) => {
            if (item === 'divider') return <div key={i} className="divider my-1" />;
            if ('heading' in item) return <div key={i} className="menu-label">{item.heading}</div>;
            return (
              <button key={i} type="button" role="menuitem" disabled={item.disabled} data-danger={item.danger ? 'true' : undefined}
                className="menu-item disabled:opacity-50"
                onClick={(e) => { e.stopPropagation(); setOpen(false); item.onSelect(); }}>
                {item.icon && <span className="flex w-4 shrink-0 justify-center opacity-80">{item.icon}</span>}
                <span className="min-w-0 flex-1 truncate">{item.label}</span>
                {item.hint && <span className="ml-3 text-[11px] text-[var(--muted)]">{item.hint}</span>}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
