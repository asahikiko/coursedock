import { useCallback, useEffect, useState } from 'react';

export type Theme = 'system' | 'light' | 'dark';
const KEY = 'd8-theme';

/** What a visitor who has never picked a theme gets. Mirrored by the boot
 *  script in index.html, which applies it before the first paint. */
export const DEFAULT_THEME: Theme = 'dark';

function stored(): Theme | null {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'system' || v === 'light' || v === 'dark' ? v : null;
  } catch { return null; }
}

function apply(theme: Theme) {
  const root = document.documentElement;
  if (theme === 'system') delete root.dataset.theme; else root.dataset.theme = theme;
}

export function useTheme() {
  const [theme, setThemeState] = useState<Theme>(() => stored() ?? DEFAULT_THEME);
  useEffect(() => { apply(theme); }, [theme]);
  const setTheme = useCallback((t: Theme) => {
    setThemeState(t);
    try { localStorage.setItem(KEY, t); } catch { /* private mode */ }
  }, []);
  return { theme, setTheme };
}
