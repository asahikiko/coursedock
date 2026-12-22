import type { ReactNode } from 'react';
import { AppShell } from '../chat/AppShell.tsx';

/** A content page inside the app shell: title bar plus a centred column of cards. */
export function Page({ title, children, width = 'max-w-4xl' }: { title: string; children: ReactNode; width?: string }) {
  return (
    <AppShell topbar={<div className="px-1 text-[13.5px] font-medium">{title}</div>}>
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
        <div className={`mx-auto ${width} px-4 py-6 sm:px-6`}>{children}</div>
      </div>
    </AppShell>
  );
}

export function Section({ title, description, children, actions }: { title: string; description?: string; children?: ReactNode; actions?: ReactNode }) {
  return (
    <section className="card mb-4 p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-[15px] font-semibold">{title}</h2>
          {description && <p className="mt-0.5 text-[13px] text-[var(--muted)]">{description}</p>}
        </div>
        {actions}
      </div>
      {children && <div className="mt-4">{children}</div>}
    </section>
  );
}
