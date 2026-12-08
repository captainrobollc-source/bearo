import type { ReactNode } from 'react';
import { AtSign, Calendar, Cloud, GraduationCap, Mail, Router, Server } from 'lucide-react';
import type { AccountInfo, AccountType, ServerEndpoint } from '@dot/shared';
import clsx from 'clsx';

export type ProviderId = 'google' | 'microsoft' | 'icloud' | 'canvas' | 'unifi' | 'yahoo' | 'fastmail' | 'email' | 'caldav' | 'ebay';
export type Service = 'mail' | 'calendar' | 'drive';

export interface Provider {
  id: ProviderId;
  name: string;
  tagline: string;
  /** Services this provider can add; more than one shows checkboxes. */
  services: Service[];
  /** Password-based providers. */
  secretLabel?: string;
  secretHelp?: ReactNode;
  imap?: ServerEndpoint;
  smtp?: ServerEndpoint;
  caldav?: string;
  minutes: number;
}

const ext = (href: string, text: string) => (
  <a href={href} target="_blank" rel="noreferrer noopener" className="text-fg underline underline-offset-2 hover:opacity-80">
    {text}
  </a>
);

export const PROVIDERS: Provider[] = [
  {
    id: 'google',
    name: 'Google',
    tagline: 'Gmail, Calendar & Drive',
    services: ['mail', 'calendar', 'drive'],
    minutes: 1,
  },
  {
    id: 'microsoft',
    name: 'Outlook',
    tagline: 'Outlook.com, Hotmail & Microsoft 365 mail and calendar',
    services: ['mail', 'calendar'],
    minutes: 1,
  },
  {
    id: 'canvas',
    name: 'Canvas',
    tagline: 'Courses, assignments & grades',
    services: [],
    secretLabel: 'Access token',
    minutes: 1,
  },
  {
    id: 'unifi',
    name: 'UniFi',
    tagline: 'Network devices, who’s connected & guest Wi-Fi',
    services: [],
    secretLabel: 'API key',
    minutes: 2,
  },
  {
    id: 'icloud',
    name: 'iCloud',
    tagline: 'Mail & Calendar',
    services: ['mail', 'calendar'],
    secretLabel: 'App-specific password',
    secretHelp: (
      <>
        Make one at {ext('https://account.apple.com/account/manage', 'account.apple.com')} → Sign-In and Security → App-Specific Passwords. Your normal
        Apple password won’t work.
      </>
    ),
    imap: { host: 'imap.mail.me.com', port: 993, secure: true },
    smtp: { host: 'smtp.mail.me.com', port: 587, secure: false },
    caldav: 'https://caldav.icloud.com',
    minutes: 2,
  },
  {
    id: 'yahoo',
    name: 'Yahoo Mail',
    tagline: 'Mail',
    services: ['mail'],
    secretLabel: 'App password',
    secretHelp: <>Yahoo → Account security → {ext('https://login.yahoo.com/myaccount/security/', 'Generate app password')}.</>,
    imap: { host: 'imap.mail.yahoo.com', port: 993, secure: true },
    smtp: { host: 'smtp.mail.yahoo.com', port: 465, secure: true },
    minutes: 2,
  },
  {
    id: 'fastmail',
    name: 'Fastmail',
    tagline: 'Mail & Calendar',
    services: ['mail', 'calendar'],
    secretLabel: 'App password',
    secretHelp: <>Fastmail → Settings → Privacy & Security → Manage app passwords. Give it mail and calendar access.</>,
    imap: { host: 'imap.fastmail.com', port: 993, secure: true },
    smtp: { host: 'smtp.fastmail.com', port: 465, secure: true },
    caldav: 'https://caldav.fastmail.com/',
    minutes: 2,
  },
  {
    id: 'email',
    name: 'Other email',
    tagline: 'Any IMAP / SMTP inbox',
    services: ['mail'],
    secretLabel: 'Password',
    secretHelp: 'If your provider uses two-step sign-in, create an app password and use that.',
    minutes: 2,
  },
  {
    id: 'caldav',
    name: 'Other calendar',
    tagline: 'Any CalDAV calendar',
    services: ['calendar'],
    secretLabel: 'Password',
    secretHelp: 'Often an app-specific password.',
    minutes: 2,
  },
  {
    id: 'ebay',
    name: 'eBay',
    tagline: 'Search listings & prices',
    services: [],
    minutes: 5,
  },
];

export const providerById = (id: ProviderId) => PROVIDERS.find((p) => p.id === id)!;

/** Best guess at which provider an existing account came from (for its logo). */
export function providerOf(a: Pick<AccountInfo, 'type' | 'imap' | 'serverUrl'>): ProviderId {
  if (a.type === 'gmail' || a.type === 'gcal' || a.type === 'gdrive') return 'google';
  if (a.type === 'outlook' || a.type === 'outlookcal') return 'microsoft';
  if (a.type === 'canvas') return 'canvas';
  if (a.type === 'unifi') return 'unifi';
  const host = (a.type === 'imap' ? a.imap?.host : a.serverUrl) ?? '';
  if (/(^|\.)(me|icloud)\.com/.test(host)) return 'icloud';
  if (/yahoo\.com/.test(host)) return 'yahoo';
  if (/fastmail\.com/.test(host)) return 'fastmail';
  return a.type === 'imap' ? 'email' : 'caldav';
}

export const TYPE_LABEL: Record<AccountType, string> = {
  gmail: 'Gmail',
  gcal: 'Google Calendar',
  gdrive: 'Google Drive',
  outlook: 'Outlook',
  outlookcal: 'Outlook Calendar',
  imap: 'Email',
  caldav: 'Calendar',
  canvas: 'Canvas',
  unifi: 'UniFi',
};

function GoogleG({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden>
      <path
        fill="#FFC107"
        d="M43.611 20.083H42V20H24v8h11.303c-1.649 4.657-6.08 8-11.303 8-6.627 0-12-5.373-12-12s5.373-12 12-12c3.059 0 5.842 1.154 7.961 3.039l5.657-5.657C34.046 6.053 29.268 4 24 4 12.955 4 4 12.955 4 24s8.955 20 20 20 20-8.955 20-20c0-1.341-.138-2.65-.389-3.917z"
      />
      <path fill="#FF3D00" d="m6.306 14.691 6.571 4.819C14.655 15.108 18.961 12 24 12c3.059 0 5.842 1.154 7.961 3.039l5.657-5.657C34.046 6.053 29.268 4 24 4 16.318 4 9.656 8.337 6.306 14.691z" />
      <path fill="#4CAF50" d="M24 44c5.166 0 9.86-1.977 13.409-5.192l-6.19-5.238A11.91 11.91 0 0 1 24 36c-5.202 0-9.619-3.317-11.283-7.946l-6.522 5.025C9.505 39.556 16.227 44 24 44z" />
      <path fill="#1976D2" d="M43.611 20.083H42V20H24v8h11.303a12.04 12.04 0 0 1-4.087 5.571l.003-.002 6.19 5.238C36.971 39.205 44 34 44 24c0-1.341-.138-2.65-.389-3.917z" />
    </svg>
  );
}

const TILE: Record<ProviderId | 'mcp', { bg: string; fg?: string; icon: (s: number) => ReactNode }> = {
  google: { bg: '#ffffff', icon: (s) => <GoogleG size={s * 0.62} /> },
  microsoft: { bg: '#0F6CBD', icon: (s) => <Mail size={s * 0.52} strokeWidth={2} /> },
  canvas: { bg: '#E4402C', icon: (s) => <GraduationCap size={s * 0.55} strokeWidth={2} /> },
  unifi: { bg: '#006FFF', icon: (s) => <Router size={s * 0.52} strokeWidth={2} /> },
  icloud: { bg: 'linear-gradient(160deg,#5AB4FF,#2F7BF5)', icon: (s) => <Cloud size={s * 0.55} strokeWidth={2} fill="currentColor" /> },
  yahoo: {
    bg: '#6001D2',
    icon: (s) => (
      <span className="font-bold tracking-tight" style={{ fontSize: s * 0.42 }}>
        Y!
      </span>
    ),
  },
  fastmail: { bg: '#0F5FC2', icon: (s) => <Mail size={s * 0.52} strokeWidth={2} /> },
  email: { bg: 'var(--dot-elevated)', fg: 'var(--dot-text)', icon: (s) => <AtSign size={s * 0.5} /> },
  caldav: { bg: 'var(--dot-elevated)', fg: 'var(--dot-text)', icon: (s) => <Calendar size={s * 0.5} /> },
  mcp: { bg: 'var(--dot-elevated)', fg: 'var(--dot-text)', icon: (s) => <Server size={s * 0.5} /> },
  ebay: {
    bg: '#ffffff',
    icon: (s) => (
      <span className="font-bold tracking-[-0.06em]" style={{ fontSize: s * 0.36 }}>
        <span style={{ color: '#E53238' }}>e</span>
        <span style={{ color: '#0064D2' }}>b</span>
        <span style={{ color: '#F5AF02' }}>a</span>
        <span style={{ color: '#86B817' }}>y</span>
      </span>
    ),
  },
};

export function ProviderMark({ id, size = 36, className }: { id: ProviderId | 'mcp'; size?: number; className?: string }) {
  const t = TILE[id];
  return (
    <span
      aria-hidden
      className={clsx('inline-flex shrink-0 items-center justify-center rounded-[28%] border border-line text-white', className)}
      style={{ width: size, height: size, background: t.bg, color: t.fg }}
    >
      {t.icon(size)}
    </span>
  );
}
