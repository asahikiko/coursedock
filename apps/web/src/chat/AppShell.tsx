import { useEffect, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import { PanelLeft } from 'lucide-react';
import { Sidebar } from './Sidebar.tsx';

/**
 * The signed-in layout: collapsible sidebar, a slim top bar, the page, and an
 * optional right panel. Keyboard: Cmd/Ctrl+B toggles the sidebar.
 */
export function AppShell({ topbar, children, aside, asideOpen = false }: { topbar: ReactNode; children: ReactNode; aside?: ReactNode; asideOpen?: boolean }) {
  const [collapsed, setCollapsed] = useState<boolean>(() => { try { return localStorage.getItem('d8-sidebar') === 'collapsed'; } catch { return false; } });
  const [drawer, setDrawer] = useState(false);
  useEffect(() => { try { localStorage.setItem('d8-sidebar', collapsed ? 'collapsed' : 'open'); } catch { /* ignore */ } }, [collapsed]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'b') { e.preventDefault(); setCollapsed((c) => !c); } };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return (
    <div className="flex h-full overflow-hidden">
      {/* Desktop sidebar */}
      <aside className={clsx('hidden shrink-0 flex-col border-r border-[var(--border)] bg-[var(--sidebar)] transition-[width] duration-200 md:flex', collapsed ? 'w-0 overflow-hidden border-r-0' : 'w-[272px]')}>
        <Sidebar onCollapse={() => setCollapsed(true)} />
      </aside>
      {/* Mobile drawer */}
      {drawer && (
        <div className="fixed inset-0 z-40 md:hidden">
          <div className="absolute inset-0 bg-black/40" onClick={() => setDrawer(false)} />
          <aside className="fade-up absolute inset-y-0 left-0 flex w-[280px] flex-col bg-[var(--sidebar)] shadow-xl">
            <Sidebar onCollapse={() => setDrawer(false)} onNavigate={() => setDrawer(false)} />
          </aside>
        </div>
      )}
      <main className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-12 shrink-0 items-center gap-1.5 border-b border-[var(--border)] bg-[var(--bg)]/80 px-2.5 backdrop-blur">
          <button type="button" className="icon-btn md:hidden" onClick={() => setDrawer(true)} aria-label="Open chats"><PanelLeft size={18} /></button>
          {collapsed && <button type="button" className="icon-btn hidden md:inline-flex" onClick={() => setCollapsed(false)} aria-label="Show sidebar" title="Show sidebar (⌘B)"><PanelLeft size={18} /></button>}
          {topbar}
        </header>
        <div className="flex min-h-0 flex-1">
          <section className="flex min-w-0 flex-1 flex-col">{children}</section>
          {aside && (
            <aside className={clsx('shrink-0 flex-col border-l border-[var(--border)] bg-[var(--surface)]', asideOpen ? 'flex w-[300px] max-md:absolute max-md:inset-y-12 max-md:right-0 max-md:z-30 max-md:shadow-xl' : 'hidden')}>{aside}</aside>
          )}
        </div>
      </main>
    </div>
  );
}
