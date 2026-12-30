import { useCallback, useEffect, useRef, useState } from 'react';
import type { ConsoleMachine } from '../../server/console-state.ts';
import { onUnauthorized, request } from './api.ts';
import { PageHeading } from './components/PageHeading.tsx';
import { Sidebar } from './components/Sidebar.tsx';
import { Toast } from './components/Toast.tsx';
import type { ToastMessage, ToastTone } from './components/Toast.tsx';
import { Topbar } from './components/Topbar.tsx';
import { ClientTokenDialog } from './dialogs/ClientTokenDialog.tsx';
import type { SavedMachine } from './dialogs/ClientTokenDialog.tsx';
import { ConfirmDialog } from './dialogs/ConfirmDialog.tsx';
import type { ConfirmRequest } from './dialogs/ConfirmDialog.tsx';
import { RegistrationDialog } from './dialogs/RegistrationDialog.tsx';
import { assign, reload } from './location.ts';
import { AgentConfigsPage } from './pages/AgentConfigsPage.tsx';
import { ApiRunsPage } from './pages/ApiRunsPage.tsx';
import { BindingsPage } from './pages/BindingsPage.tsx';
import { KnowledgePage } from './pages/KnowledgePage.tsx';
import { LoginPage } from './pages/LoginPage.tsx';
import { LogsPage } from './pages/LogsPage.tsx';
import { MachinesPage } from './pages/MachinesPage.tsx';
import { pageInfo } from './pages/pageInfo.ts';
import type { MasterDetailPageProps, Page, PageProps } from './pages/pageInfo.ts';
import { PlatformsPage } from './pages/PlatformsPage.tsx';
import { ProjectsPage } from './pages/ProjectsPage.tsx';
import { SchedulesPage } from './pages/SchedulesPage.tsx';
import { SessionsPage } from './pages/SessionsPage.tsx';
import { SettingsPage } from './pages/SettingsPage.tsx';
import { SkillsPage } from './pages/SkillsPage.tsx';
import { useBridge } from './useBridge.ts';

// Only two categories of dialogs remain: confirmation (confirm) and one-time flows (client-token, registration).
type DialogKind = 'client-token' | 'registration' | 'confirm';
type DialogProps = {
  machine?: ConsoleMachine | SavedMachine;
  previousId?: string;
  confirm?: ConfirmRequest;
};

// Resolves a console page and optional selected item ID from a URL hash (for example "#automations/abc" or "#sessions/root/node").
// The legacy "#schedules" hash is still accepted and opens the automation tasks page.
function routeFromHash(hash: string): { page: Page; itemId: string; subId: string } {
  const raw = hash.replace(/^#/, '');
  const slash = raw.indexOf('/');
  const slug = slash >= 0 ? raw.slice(0, slash) : raw;
  const rest = slash >= 0 ? raw.slice(slash + 1) : '';
  if (slug === 'automations') return { page: 'schedules', itemId: rest ? decodeURIComponent(rest) : '', subId: '' };
  if (slug === 'sessions') {
    const second = rest.indexOf('/');
    if (second >= 0) {
      return {
        page: 'sessions',
        itemId: decodeURIComponent(rest.slice(0, second)),
        subId: decodeURIComponent(rest.slice(second + 1)),
      };
    }
    return { page: 'sessions', itemId: rest ? decodeURIComponent(rest) : '', subId: '' };
  }
  const itemId = rest ? decodeURIComponent(rest) : '';
  return Object.hasOwn(pageInfo, slug)
    ? { page: slug as Page, itemId, subId: '' }
    : { page: 'platforms', itemId: '', subId: '' };
}

const hashOfRoute = (page: Page, itemId = '', subId = '') => {
  const slug = page === 'schedules' ? 'automations' : page;
  if (page === 'sessions' && itemId && subId) {
    return `#sessions/${encodeURIComponent(itemId)}/${encodeURIComponent(subId)}`;
  }
  return itemId ? `#${slug}/${encodeURIComponent(itemId)}` : `#${slug}`;
};

// Login vs. console, the current page, the selected item, the one open dialog and the toast.
// dialog: null or { kind, key, ...props }; dialogs are mounted only while open, so each open starts fresh.
export function App() {
  const initialRoute = routeFromHash(window.location.hash);
  const [page, setPage] = useState<Page>(initialRoute.page);
  const [selectedId, setSelectedId] = useState(initialRoute.itemId);
  const [selectedSubId, setSelectedSubId] = useState(initialRoute.subId);
  const [creating, setCreating] = useState(false);
  const [sessionBindingFilter, setSessionBindingFilter] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);
  const [dialog, setDialog] = useState<({ kind: DialogKind; key: number } & DialogProps) | null>(null);
  const [toast, setToast] = useState<ToastMessage | null>(null);
  const sequence = useRef(0);
  const dirtyKeys = useRef(new Set<string>());
  const currentRoute = useRef({ page, selectedId, selectedSubId });
  currentRoute.current = { page, selectedId, selectedSubId };
  const { state, online, authed, refresh } = useBridge({ fastPoll: dialog?.kind === 'registration' });

  const showToast = useCallback(
    (text: string, tone: ToastTone = 'info') => setToast({ text, tone, id: (sequence.current += 1) }),
    [],
  );
  const hideToast = useCallback(() => setToast(null), []);
  const openDialog = useCallback(
    (kind: DialogKind, props: DialogProps = {}) => setDialog({ kind, key: (sequence.current += 1), ...props }),
    [],
  );
  const closeDialog = useCallback(() => setDialog(null), []);

  const onDirtyChange = useCallback((key: string, dirty: boolean) => {
    if (dirty) dirtyKeys.current.add(key);
    else dirtyKeys.current.delete(key);
  }, []);

  const guardDirty = useCallback(
    (proceed: () => void) => {
      if (dirtyKeys.current.size === 0) {
        proceed();
        return;
      }
      openDialog('confirm', {
        confirm: {
          title: '放弃尚未保存的修改？',
          body: '当前有正在编辑且尚未保存的字段，切换后修改会丢失。',
          confirmLabel: '放弃修改',
          onConfirm: async () => {
            dirtyKeys.current.clear();
            proceed();
          },
        },
      });
    },
    [openDialog],
  );

  useEffect(() => onUnauthorized(() => setDialog(null)), []);

  useEffect(() => {
    function syncFromHash() {
      const next = routeFromHash(window.location.hash);
      const cur = currentRoute.current;
      if (dirtyKeys.current.size > 0) {
        const curHash = hashOfRoute(cur.page, cur.selectedId, cur.selectedSubId);
        if (window.location.hash !== curHash) window.history.pushState(null, '', curHash);
        guardDirty(() => {
          setPage(next.page);
          setSelectedId(next.itemId);
          setSelectedSubId(next.subId);
          setCreating(false);
          const target = hashOfRoute(next.page, next.itemId, next.subId);
          if (window.location.hash !== target) window.history.replaceState(null, '', target);
        });
        return;
      }
      setPage(next.page);
      setSelectedId(next.itemId);
      setSelectedSubId(next.subId);
      setCreating(false);
    }
    window.addEventListener('hashchange', syncFromHash);
    window.addEventListener('popstate', syncFromHash);
    return () => {
      window.removeEventListener('hashchange', syncFromHash);
      window.removeEventListener('popstate', syncFromHash);
    };
  }, [guardDirty]);

  function pushRouteHash(nextPage: Page, nextId = '', nextSubId = '') {
    const target = hashOfRoute(nextPage, nextId, nextSubId);
    if (window.location.hash !== target) window.history.pushState(null, '', target);
  }

  function navigate(next: Page) {
    if (next === page && !creating) {
      setMenuOpen(false);
      return;
    }
    guardDirty(() => {
      if (next === 'sessions') setSessionBindingFilter('');
      dirtyKeys.current.clear();
      setPage(next);
      setSelectedId('');
      setSelectedSubId('');
      setCreating(false);
      pushRouteHash(next);
      setMenuOpen(false);
    });
  }

  function selectItem(id: string) {
    if (id === selectedId && !selectedSubId && !creating) return;
    guardDirty(() => {
      dirtyKeys.current.clear();
      setCreating(false);
      setSelectedId(id);
      setSelectedSubId('');
      pushRouteHash(page, id);
    });
  }

  const selectSession = useCallback((rootId: string, nodeId = '', opts?: { replace?: boolean }) => {
    dirtyKeys.current.clear();
    setCreating(false);
    setSelectedId(rootId);
    setSelectedSubId(nodeId);
    const target = hashOfRoute('sessions', rootId, nodeId);
    if (window.location.hash !== target) {
      if (opts?.replace) window.history.replaceState(null, '', target);
      else window.history.pushState(null, '', target);
    }
  }, []);

  function startCreate() {
    if (creating) return;
    guardDirty(() => {
      dirtyKeys.current.clear();
      setCreating(true);
    });
  }

  function cancelCreate() {
    dirtyKeys.current.clear();
    setCreating(false);
  }

  async function createdItem(id: string) {
    dirtyKeys.current.clear();
    await refresh();
    setCreating(false);
    setSelectedId(id);
    pushRouteHash(page, id);
  }

  function deletedItem(nextId: string) {
    dirtyKeys.current.clear();
    setSelectedId(nextId);
    const target = hashOfRoute(page, nextId);
    if (window.location.hash !== target) window.history.replaceState(null, '', target);
  }

  function openSessionsForBinding(bindingId: string) {
    guardDirty(() => {
      dirtyKeys.current.clear();
      setSessionBindingFilter(bindingId);
      setPage('sessions');
      setSelectedId('');
      setSelectedSubId('');
      setCreating(false);
      pushRouteHash('sessions');
      setMenuOpen(false);
    });
  }

  // Runs inside the click handler: browsers block window.open after an await or from an effect.
  function openRegistration() {
    if (!window.open('/connect', '_blank')) assign('/connect');
    openDialog('registration', { previousId: state.registration?.id });
  }

  function configureRegistered() {
    const app = state.apps.find((a) => a.id === state.registration?.appId);
    setDialog(null);
    dirtyKeys.current.clear();
    setPage('platforms');
    setCreating(false);
    setSelectedId(app?.id ?? '');
    pushRouteHash('platforms', app?.id ?? '');
  }

  function logout() {
    request('/logout', {}).then(reload, (e) => showToast(e.message, 'error'));
  }

  if (authed === null) {
    return (
      <div className="startup-state">
        <div className="startup-card">
          {online === false ? (
            <>
              <h1>无法连接 Bridge</h1>
              <p>请确认控制面服务正在运行，然后重试。</p>
              <button type="button" className="primary" onClick={refresh}>
                重试
              </button>
            </>
          ) : (
            <>
              <span className="spinner" aria-hidden="true" />
              <p>正在连接 Bridge…</p>
            </>
          )}
        </div>
      </div>
    );
  }
  if (!authed) return <LoginPage onLogin={refresh} />;

  const info = pageInfo[page];
  const isSplit = page !== 'logs' && page !== 'settings';
  const pageProps: PageProps = {
    state,
    refresh,
    toast: showToast,
    confirm: (confirm) => openDialog('confirm', { confirm }),
  };
  const masterDetailProps: MasterDetailPageProps = {
    ...pageProps,
    selectedId,
    onSelect: selectItem,
    creating,
    onStartCreate: startCreate,
    onCancelCreate: cancelCreate,
    onCreated: createdItem,
    onDeleted: deletedItem,
    onDirtyChange,
  };
  return (
    <>
      <div className="shell">
        <Sidebar state={state} page={page} online={online} open={menuOpen} onNavigate={navigate} onLogout={logout} />
        <main>
          <Topbar page={page} onMenu={() => setMenuOpen((open) => !open)} />
          {isSplit ? (
            <div className="page-split">
              {page === 'schedules' && <SchedulesPage {...masterDetailProps} />}
              {page === 'agentConfigs' && <AgentConfigsPage {...masterDetailProps} />}
              {page === 'projects' && <ProjectsPage {...masterDetailProps} />}
              {page === 'bindings' && <BindingsPage {...masterDetailProps} openSessions={openSessionsForBinding} />}
              {page === 'machines' && (
                <MachinesPage {...masterDetailProps} openToken={(machine) => openDialog('client-token', { machine })} />
              )}
              {page === 'platforms' && <PlatformsPage {...masterDetailProps} openRegistration={openRegistration} />}
              {page === 'skills' && <SkillsPage {...masterDetailProps} />}
              {page === 'knowledge' && <KnowledgePage {...masterDetailProps} />}
              {page === 'sessions' && (
                <SessionsPage
                  state={state}
                  selectedId={selectedId}
                  selectedNodeId={selectedSubId}
                  onSelect={selectItem}
                  onSelectSession={selectSession}
                  bindingId={sessionBindingFilter}
                  onBindingChange={setSessionBindingFilter}
                />
              )}
              {page === 'runs' && <ApiRunsPage state={state} selectedId={selectedId} onSelect={selectItem} />}
            </div>
          ) : (
            <div className="page-scroll">
              <div className="content">
                <PageHeading info={info} />
                {page === 'logs' && <LogsPage state={state} />}
                {page === 'settings' && <SettingsPage toast={showToast} />}
              </div>
            </div>
          )}
        </main>
      </div>
      {/* !: client-token always opens with a machine. */}
      {dialog?.kind === 'client-token' && (
        <ClientTokenDialog key={dialog.key} machine={dialog.machine!} onClose={closeDialog} onIssued={refresh} />
      )}
      {dialog?.kind === 'registration' && (
        <RegistrationDialog
          key={dialog.key}
          registration={state.registration}
          apps={state.apps}
          previousId={dialog.previousId}
          onRetry={openRegistration}
          onDone={() => {
            setDialog(null);
            navigate('platforms');
          }}
          onConfigure={configureRegistered}
          onManual={() => {
            setDialog(null);
            dirtyKeys.current.clear();
            setPage('platforms');
            setCreating(true);
          }}
          onClose={closeDialog}
        />
      )}
      {dialog?.kind === 'confirm' && (
        <ConfirmDialog
          key={dialog.key}
          request={dialog.confirm!}
          onClose={closeDialog}
          onError={(message) => showToast(message, 'error')}
        />
      )}
      <Toast toast={toast} onExpire={hideToast} />
    </>
  );
}
