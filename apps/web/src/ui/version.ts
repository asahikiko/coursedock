import { useEffect } from 'react';
import { useToast } from './Toast.tsx';

/** The bundle this tab loaded, from its own script tag; compared with /api/version after deploys. */
function loadedBuild(): string | null {
  const script = [...document.scripts].map((s) => s.src).find((src) => /\/assets\/index-[A-Za-z0-9_-]+\.js/.test(src));
  return script ? /\/assets\/index-([A-Za-z0-9_-]+)\.js/.exec(script)?.[1] ?? null : null;
}

/** Polls the server's build id and offers a reload when a deploy has replaced this tab's bundle. */
export function useVersionWatch() {
  const { notify } = useToast();
  useEffect(() => {
    const mine = loadedBuild();
    if (!mine) return; // dev server
    let stopped = false;
    const check = async () => {
      try {
        const r = await fetch('/api/version', { cache: 'no-store' });
        const { build } = (await r.json()) as { build: string };
        if (!stopped && build && build !== 'dev' && build !== mine) {
          notify('A new version of the site is available.', 'info', { label: 'Reload', onClick: () => window.location.reload() });
        }
      } catch { /* offline */ }
    };
    const t = setInterval(check, 60_000);
    const onFocus = () => void check();
    window.addEventListener('focus', onFocus);
    void check();
    return () => { stopped = true; clearInterval(t); window.removeEventListener('focus', onFocus); };
  }, [notify]);
}
