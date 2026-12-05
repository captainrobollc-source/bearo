import { useEffect, useState } from 'react';

export type RouteName =
  | 'chat'
  | 'activity'
  | 'approvals'
  | 'documents'
  | 'connections'
  | 'tracking'
  | 'plugins'
  | 'memory'
  | 'settings'
  | 'orb';

const ROUTES: RouteName[] = ['chat', 'activity', 'approvals', 'documents', 'tracking', 'connections', 'plugins', 'memory', 'settings', 'orb'];
/** Old links keep working. */
const ALIASES: Record<string, RouteName> = { accounts: 'connections', watches: 'tracking', bills: 'tracking', packages: 'tracking', skills: 'plugins' };

export interface Route {
  name: RouteName;
  params: URLSearchParams;
}

export function parseHash(hash: string = window.location.hash): Route {
  const raw = hash.replace(/^#\/?/, '');
  const [path = '', query = ''] = raw.split('?');
  const name = (ROUTES as string[]).includes(path) ? (path as RouteName) : (ALIASES[path] ?? 'chat');
  const params = new URLSearchParams(query);
  // #/bills → the Bills tab of Tracking.
  if (name === 'tracking' && path !== 'tracking' && !params.has('tab')) params.set('tab', path);
  return { name, params };
}

export function navigate(name: RouteName, params?: Record<string, string | null | undefined>) {
  const qs = new URLSearchParams();
  if (params) for (const [k, v] of Object.entries(params)) if (v) qs.set(k, v);
  const q = qs.toString();
  const next = `#/${name}${q ? `?${q}` : ''}`;
  if (window.location.hash !== next) window.location.hash = next;
}

export function useRoute(): Route {
  const [route, setRoute] = useState<Route>(() => parseHash());
  useEffect(() => {
    const onChange = () => setRoute(parseHash());
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return route;
}
