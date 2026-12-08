import { useCallback, useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { LucideProvider, RefreshCw } from 'lucide-react';
import { useDot } from './store';
import { boot } from './lib/ws';
import { useRoute, type RouteName } from './lib/router';
import { useLocalStorage } from './lib/hooks';
import { useTheme } from './lib/theme';
import { Sidebar } from './components/Sidebar';
import { TopBar } from './components/TopBar';
import { Toasts } from './components/Toasts';
import { ChatActions, ChatDialogs, ChatTitle, useCurrentChatId } from './components/chats';
import { Orb } from './components/Orb';
import { Button, quick } from './components/ui';
import { ChatView } from './views/ChatView';
import { ActivityView } from './views/ActivityView';
import { ApprovalsView } from './views/ApprovalsView';
import { DocumentsView } from './views/DocumentsView';
import { ConnectionsView } from './views/ConnectionsView';
import { TrackingView } from './views/TrackingView';
import { MemoryView } from './views/MemoryView';
import { PluginsView } from './views/PluginsView';
import { SettingsView } from './views/SettingsView';
import { OrbView } from './views/OrbView';
import { Setup } from './components/Setup';

const TITLES: Record<RouteName, string> = {
  chat: 'Clara',
  activity: 'Activity · Clara',
  approvals: 'Approvals · Clara',
  documents: 'Documents · Clara',
  tracking: 'Tracking · Clara',
  connections: 'Connections · Clara',
  plugins: 'Plugins & skills · Clara',
  memory: 'Memory & Rules · Clara',
  settings: 'Settings · Clara',
  orb: 'Clara',
};

function Offline({ error, onRetry }: { error: string; onRetry: () => void }) {
  const [retrying, setRetrying] = useState(false);
  return (
    <div className="flex h-full flex-col items-center justify-center px-6 text-center">
      <Orb state="idle" offline size={20} />
      <h1 className="mt-6 text-[22px] font-semibold tracking-[-0.01em]">Can't reach the Clara daemon</h1>
      <p className="mt-2 max-w-md text-[14.5px] text-muted">
        The control center talks to a local daemon on <span className="font-mono text-[13px]">127.0.0.1</span>. Start it with{' '}
        <span className="font-mono text-[13px]">npm run dev</span> (or <span className="font-mono text-[13px]">npm start</span>), then retry.
      </p>
      <p className="mt-1 font-mono text-[12px] text-muted/80">{error}</p>
      <Button
        className="mt-6"
        variant="primary"
        disabled={retrying}
        icon={<RefreshCw size={14} className={retrying ? 'animate-spin' : undefined} />}
        onClick={async () => {
          setRetrying(true);
          try {
            await onRetry();
          } finally {
            setRetrying(false);
          }
        }}
      >
        Retry
      </Button>
    </div>
  );
}

export function App() {
  const route = useRoute();
  const ready = useDot((s) => s.ready);
  const bootError = useDot((s) => s.bootError);
  const theme = useDot((s) => s.settings?.theme);
  const setupDone = useDot((s) => s.setupDone);
  const [collapsed, setCollapsed] = useLocalStorage('dot.sidebarCollapsed', false);
  const chatId = useCurrentChatId(route.name === 'chat' ? route.params.get('id') : null);
  useTheme(theme);

  const start = useCallback(async () => {
    try {
      await boot();
    } catch {
      /* bootError is set in the store */
    }
  }, []);

  useEffect(() => {
    void start();
  }, [start]);

  // Retry quietly in the background while offline at boot.
  useEffect(() => {
    if (!bootError || ready) return;
    const t = window.setInterval(() => void start(), 5000);
    return () => window.clearInterval(t);
  }, [bootError, ready, start]);

  useEffect(() => {
    document.title = TITLES[route.name];
  }, [route.name]);

  if (route.name === 'orb') return <OrbView />;

  if (bootError && !ready)
    return (
      <LucideProvider strokeWidth={1.5} size={16}>
        <Offline error={bootError} onRetry={start} />
      </LucideProvider>
    );

  let view;
  switch (route.name) {
    case 'activity':
      view = <ActivityView route={route} />;
      break;
    case 'approvals':
      view = <ApprovalsView route={route} />;
      break;
    case 'documents':
      view = <DocumentsView route={route} />;
      break;
    case 'tracking':
      view = <TrackingView route={route} />;
      break;
    case 'connections':
      view = <ConnectionsView />;
      break;
    case 'plugins':
      view = <PluginsView />;
      break;
    case 'memory':
      view = <MemoryView />;
      break;
    case 'settings':
      view = <SettingsView />;
      break;
    default:
      view = <ChatView chatId={chatId} />;
  }

  return (
    <LucideProvider strokeWidth={1.5} size={16}>
      <div className="flex h-full w-full overflow-hidden bg-canvas text-fg">
        <Sidebar
          active={route.name}
          activeChatId={route.name === 'chat' ? chatId : null}
          collapsed={collapsed}
          onToggle={() => setCollapsed(!collapsed)}
        />
        <main className="flex min-w-0 flex-1 flex-col">
          {route.name === 'chat' ? (
            <TopBar title={<ChatTitle chatId={chatId} />} right={<ChatActions chatId={chatId} />} />
          ) : (
            <TopBar />
          )}
          <div className="relative min-h-0 flex-1">
            <AnimatePresence mode="wait" initial={false}>
              <motion.div
                key={route.name}
                className="absolute inset-0"
                initial={{ opacity: 0, y: 4 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0 }}
                transition={quick}
              >
                {view}
              </motion.div>
            </AnimatePresence>
          </div>
        </main>
        {ready && !setupDone && <Setup />}
        <Toasts />
        <ChatDialogs />
      </div>
    </LucideProvider>
  );
}
