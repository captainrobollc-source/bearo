import { useEffect } from 'react';
import type { Settings } from '@dot/shared';

function apply(theme: Settings['theme']) {
  const dark = theme === 'dark' || (theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.classList.toggle('dark', dark);
  document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
}

/** Applies Settings.theme instantly and follows the OS when set to "system". */
export function useTheme(theme: Settings['theme'] | undefined) {
  useEffect(() => {
    const t = theme ?? ((localStorage.getItem('dot.theme') as Settings['theme'] | null) ?? 'dark');
    try {
      localStorage.setItem('dot.theme', t);
    } catch {
      /* ignore */
    }
    apply(t);
    if (t !== 'system') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => apply('system');
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [theme]);
}
