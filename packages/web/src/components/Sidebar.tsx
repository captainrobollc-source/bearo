import { motion, AnimatePresence } from 'framer-motion';
import {
  Activity,
  Brain,
  FileText,
  Inbox,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Plug,
  Puzzle,
  Radar,
  Settings,
} from 'lucide-react';
import clsx from 'clsx';
import type { ReactNode } from 'react';
import type { RouteName } from '../lib/router';
import { navigate } from '../lib/router';
import { LIVE_TASK, useDot } from '../store';
import { ChatList } from './chats';
import { Orb } from './Orb';
import { CountPill, ProfileDot } from './pills';
import { spring } from './ui';
import { trackerAlerts } from '../lib/trackers';

interface NavItem {
  route: RouteName;
  label: string;
  icon: ReactNode;
}

const NAV: NavItem[] = [
  { route: 'chat', label: 'Chat', icon: <MessageSquare size={17} /> },
  { route: 'activity', label: 'Activity', icon: <Activity size={17} /> },
  { route: 'approvals', label: 'Approvals', icon: <Inbox size={17} /> },
  { route: 'documents', label: 'Documents', icon: <FileText size={17} /> },
  { route: 'tracking', label: 'Tracking', icon: <Radar size={17} /> },
  { route: 'connections', label: 'Connections', icon: <Plug size={17} /> },
  { route: 'plugins', label: 'Plugins & skills', icon: <Puzzle size={17} /> },
  { route: 'memory', label: 'Memory & Rules', icon: <Brain size={17} /> },
  { route: 'settings', label: 'Settings', icon: <Settings size={17} /> },
];

export function Sidebar({
  active,
  activeChatId,
  collapsed,
  onToggle,
}: {
  active: RouteName;
  /** The open chat, when the chat page is showing. */
  activeChatId: string | null;
  collapsed: boolean;
  onToggle: () => void;
}) {
  const pendingApprovals = useDot((s) => Object.values(s.approvals).filter((a) => a.status === 'pending').length);
  const activeTasks = useDot((s) => Object.values(s.tasks).filter((t) => LIVE_TASK.includes(t.status) && t.status !== 'sleeping').length);
  const profiles = useDot((s) => s.profiles);
  const status = useDot((s) => s.status);
  const trackingAlerts = useDot((s) => trackerAlerts(s.trackers).total);
  const connection = useDot((s) => s.connection);

  const counts: Partial<Record<RouteName, ReactNode>> = {
    approvals: <CountPill n={pendingApprovals} tone="warn" />,
    activity: <CountPill n={activeTasks} />,
    tracking: <CountPill n={trackingAlerts} />,
  };

  return (
    <motion.aside
      initial={false}
      animate={{ width: collapsed ? 60 : 260 }}
      transition={spring}
      className="relative z-20 flex h-full shrink-0 flex-col overflow-hidden border-r border-line bg-sidebar"
    >
      <div className="flex h-14 items-center gap-2 px-3">
        <AnimatePresence initial={false}>
          {!collapsed && (
            <motion.button
              type="button"
              onClick={() => navigate('chat')}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.15 }}
              className="flex items-center gap-1 rounded-lg px-1.5 py-1 hover:bg-hover"
            >
              <Orb state={status?.orb ?? 'idle'} paused={status?.paused} offline={connection !== 'open'} size={11} />
              <span className="text-[15px] font-semibold tracking-[-0.01em]">Bearo</span>
            </motion.button>
          )}
        </AnimatePresence>
        <button
          type="button"
          onClick={onToggle}
          aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          className={clsx(
            'inline-flex size-9 items-center justify-center rounded-lg text-muted transition-colors hover:bg-hover hover:text-fg',
            collapsed ? 'mx-auto' : 'ml-auto',
          )}
        >
          {collapsed ? <PanelLeftOpen size={18} /> : <PanelLeftClose size={18} />}
        </button>
      </div>

      <nav className={clsx('flex flex-col gap-0.5 px-2 pt-1 pb-2', collapsed && 'flex-1')} aria-label="Main">
        {NAV.map((item) => {
          const isActive = item.route === active;
          return (
            <button
              key={item.route}
              type="button"
              onClick={() => navigate(item.route)}
              aria-current={isActive ? 'page' : undefined}
              title={collapsed ? item.label : undefined}
              className={clsx(
                'relative flex h-9 items-center gap-3 rounded-lg px-2.5 text-[14px] transition-colors duration-150',
                isActive ? 'bg-active text-fg' : 'text-fg/80 hover:bg-hover hover:text-fg',
              )}
            >
              <span className={clsx('flex size-5 shrink-0 items-center justify-center', !isActive && 'text-muted')}>
                {item.icon}
              </span>
              {!collapsed && <span className="truncate">{item.label}</span>}
              {!collapsed && <span className="ml-auto">{counts[item.route]}</span>}
              {collapsed && counts[item.route] && (
                <span className="absolute top-1 right-1 scale-[0.8]">{counts[item.route]}</span>
              )}
            </button>
          );
        })}
      </nav>

      {!collapsed && <ChatList activeChatId={activeChatId} />}

      {!collapsed && profiles.length > 0 && (
        <div className="border-t border-line px-4 py-3">
          <div className="mb-1.5 text-[11.5px] font-medium tracking-wide text-muted uppercase">Profiles</div>
          <div className="flex flex-col gap-1">
            {profiles.map((p) => (
              <div key={p.id} className="flex items-center gap-2 text-[13px] text-fg/80">
                <ProfileDot color={p.color} />
                <span className="truncate">{p.name}</span>
                {p.isDefault && <span className="text-[11.5px] text-muted">default</span>}
              </div>
            ))}
          </div>
        </div>
      )}
    </motion.aside>
  );
}
