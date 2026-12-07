import { useCallback, useEffect, useRef, useState } from 'react';
import type { ConsoleMachine, ConsoleProject, ConsoleSchedule, ConsoleTopic } from '../../console-state.ts';
import type { AgentConfig, Binding } from '../../state.ts';
import { onUnauthorized, request } from './api.ts';
import { PageHeading } from './components/PageHeading.tsx';
import { Sidebar } from './components/Sidebar.tsx';
import { Toast } from './components/Toast.tsx';
import type { ToastMessage, ToastTone } from './components/Toast.tsx';
import { Topbar } from './components/Topbar.tsx';
import { AppDialog } from './dialogs/AppDialog.tsx';
import { AgentConfigDialog } from './dialogs/AgentConfigDialog.tsx';
import { BindingDialog } from './dialogs/BindingDialog.tsx';
import { ClientTokenDialog } from './dialogs/ClientTokenDialog.tsx';
import { ConfirmDialog } from './dialogs/ConfirmDialog.tsx';
import type { ConfirmRequest } from './dialogs/ConfirmDialog.tsx';
import { MachineDialog } from './dialogs/MachineDialog.tsx';
import type { SavedMachine } from './dialogs/MachineDialog.tsx';
import { ProjectDialog } from './dialogs/ProjectDialog.tsx';
import { RegistrationDialog } from './dialogs/RegistrationDialog.tsx';
import { ScheduleDetailDialog } from './dialogs/ScheduleDetailDialog.tsx';
import { ScheduleDialog } from './dialogs/ScheduleDialog.tsx';
import { SessionDetailDialog } from './dialogs/SessionDetailDialog.tsx';
import { SkillDialog } from './dialogs/SkillDialog.tsx';
import { assign, reload } from './location.ts';
import type { ConsoleApp, SkillWithFiles } from './model.ts';
import { AgentConfigsPage } from './pages/AgentConfigsPage.tsx';
import { BindingsPage } from './pages/BindingsPage.tsx';
import { LoginPage } from './pages/LoginPage.tsx';
import { LogsPage } from './pages/LogsPage.tsx';
import { MachinesPage } from './pages/MachinesPage.tsx';
import { pageInfo } from './pages/pageInfo.ts';
import type { MasterDetailPageProps, Page, PageProps } from './pages/pageInfo.ts';
import { PlatformsPage } from './pages/PlatformsPage.tsx';
import { ProjectsPage } from './pages/ProjectsPage.tsx';
import { SchedulesPage } from './pages/SchedulesPage.tsx';
import { SessionsPage } from './pages/SessionsPage.tsx';
import { SkillsPage } from './pages/SkillsPage.tsx';
import { useBridge } from './useBridge.ts';

// The dialogs, and the props they open with (see openDialog): the machine, app, skill, project, agent configuration or binding a dialog is
// about, or for registration the id of the registration before it. A project and an agent configuration are also created in their dialogs.
type DialogKind =
  | 'machine'
  | 'client-token'
  | 'app'
  | 'skill'
  | 'project'
  | 'agent-config'
  | 'binding'
  | 'registration'
  | 'session'
  | 'schedule'
  | 'schedule-detail'
  | 'confirm';
type DialogProps = {
  machine?: ConsoleMachine | SavedMachine;
  app?: ConsoleApp;
  skill?: SkillWithFiles;
  project?: ConsoleProject;
  agentConfig?: AgentConfig;
  binding?: Binding;
  topic?: ConsoleTopic;
  schedule?: ConsoleSchedule;
  scheduleId?: string;
  previousId?: string;
  confirm?: ConfirmRequest;
};

// Resolves a console page and optional selected item ID from a URL hash (for example "#automations/abc" or "#machines/m-1").
// The legacy "#schedules" hash is still accepted and opens the automation tasks page.
function routeFromHash(hash: string): { page: Page; itemId: string } {
  const raw = hash.replace(/^#/, '');
  const slash = raw.indexOf('/');
  const slug = slash >= 0 ? raw.slice(0, slash) : raw;
  const itemId = slash >= 0 ? decodeURIComponent(raw.slice(slash + 1)) : '';
  if (slug === 'automations') return { page: 'schedules', itemId };
  return Object.hasOwn(pageInfo, slug) ? { page: slug as Page, itemId } : { page: 'platforms', itemId: '' };
}

const hashOfRoute = (page: Page, itemId = '') => {
  const slug = page === 'schedules' ? 'automations' : page;
  return itemId ? `#${slug}/${encodeURIComponent(itemId)}` : `#${slug}`;
};

// Login vs. console, the current page, the selected item, the one open dialog and the toast.
// dialog: null or { kind, key, ...props }; dialogs are mounted only while open, so each open starts fresh.
export function App() {
  const initialRoute = routeFromHash(window.location.hash);
  const [page, setPage] = useState<Page>(initialRoute.page);
  const [selectedId, setSelectedId] = useState(initialRoute.itemId);
  const [creating, setCreating] = useState(false);
  const [sessionBindingFilter, setSessionBindingFilter] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);
  const [dialog, setDialog] = useState<({ kind: DialogKind; key: number } & DialogProps) | null>(null);
  const [toast, setToast] = useState<ToastMessage | null>(null);
  const sequence = useRef(0);
  const dirtyKeys = useRef(new Set<string>());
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
  const saved = () => {
    setDialog(null);
    refresh();
  };

  // A new machine cannot connect before its client has a token, so adding goes straight on to generating one.
  function machineSaved(machine: SavedMachine) {
    if (dialog!.machine)
      saved(); // !: only the open machine dialog calls this.
    else {
      openDialog('client-token', { machine });
      refresh();
    }
  }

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
      dirtyKeys.current.clear();
      setPage(next.page);
      setSelectedId(next.itemId);
      setCreating(false);
    }
    window.addEventListener('hashchange', syncFromHash);
    window.addEventListener('popstate', syncFromHash);
    return () => {
      window.removeEventListener('hashchange', syncFromHash);
      window.removeEventListener('popstate', syncFromHash);
    };
  }, []);

  function pushRouteHash(nextPage: Page, nextId = '') {
    const target = hashOfRoute(nextPage, nextId);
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
      setCreating(false);
      pushRouteHash(next);
      setMenuOpen(false);
    });
  }

  function selectItem(id: string) {
    if (id === selectedId && !creating) return;
    guardDirty(() => {
      dirtyKeys.current.clear();
      setCreating(false);
      setSelectedId(id);
      pushRouteHash(page, id);
    });
  }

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

  function createdItem(id: string) {
    dirtyKeys.current.clear();
    setCreating(false);
    setSelectedId(id);
    pushRouteHash(page, id);
    refresh();
  }

  function openSessionsForBinding(bindingId: string) {
    guardDirty(() => {
      dirtyKeys.current.clear();
      setSessionBindingFilter(bindingId);
      setPage('sessions');
      setSelectedId('');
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
    if (app && !app.enabled) openDialog('app', { app });
    else {
      setDialog(null);
      navigate('platforms');
    }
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
  const pageActions: { [P in Page]?: () => void } = {
    platforms: openRegistration,
    machines: () => openDialog('machine'),
    projects: () => openDialog('project'),
    agentConfigs: () => openDialog('agent-config'),
    skills: () => openDialog('skill'),
    schedules: () => openDialog('schedule'),
  };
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
    onDirtyChange,
  };
  void masterDetailProps;
  return (
    <>
      <div className="shell">
        <Sidebar state={state} page={page} online={online} open={menuOpen} onNavigate={navigate} onLogout={logout} />
        <main>
          <Topbar page={page} onMenu={() => setMenuOpen((open) => !open)} />
          <div className="page-scroll">
            <div className="content">
              <PageHeading info={info} onAction={pageActions[page]} />
              {page === 'platforms' && <PlatformsPage {...pageProps} openApp={(app) => openDialog('app', { app })} />}
              {page === 'machines' && (
                <MachinesPage
                  {...pageProps}
                  openMachine={(machine) => openDialog('machine', { machine })}
                  openToken={(machine) => openDialog('client-token', { machine })}
                />
              )}
              {page === 'bindings' && (
                <BindingsPage
                  {...pageProps}
                  openBinding={(binding) => openDialog('binding', { binding })}
                  openSessions={openSessionsForBinding}
                />
              )}
              {page === 'projects' && (
                <ProjectsPage {...pageProps} openProject={(project) => openDialog('project', { project })} />
              )}
              {page === 'agentConfigs' && (
                <AgentConfigsPage
                  {...pageProps}
                  openConfig={(agentConfig) => openDialog('agent-config', { agentConfig })}
                />
              )}
              {page === 'skills' && <SkillsPage {...pageProps} openSkill={(skill) => openDialog('skill', { skill })} />}
              {page === 'sessions' && (
                <SessionsPage
                  state={state}
                  bindingId={sessionBindingFilter}
                  onBindingChange={setSessionBindingFilter}
                  openSession={(topic) => openDialog('session', { topic })}
                />
              )}
              {page === 'schedules' && (
                <SchedulesPage
                  {...pageProps}
                  openSchedule={(schedule) => openDialog('schedule', { schedule })}
                  openDetail={(schedule) => openDialog('schedule-detail', { scheduleId: schedule.id })}
                />
              )}
              {page === 'logs' && <LogsPage state={state} />}
            </div>
          </div>
        </main>
      </div>
      {/* !: client-token always opens with a machine. */}
      {dialog?.kind === 'machine' && (
        <MachineDialog key={dialog.key} machine={dialog.machine} onClose={closeDialog} onSaved={machineSaved} />
      )}
      {dialog?.kind === 'client-token' && (
        <ClientTokenDialog key={dialog.key} machine={dialog.machine!} onClose={closeDialog} onIssued={refresh} />
      )}
      {dialog?.kind === 'app' && <AppDialog key={dialog.key} app={dialog.app} onClose={closeDialog} onSaved={saved} />}
      {dialog?.kind === 'skill' && (
        <SkillDialog key={dialog.key} skill={dialog.skill} onClose={closeDialog} onSaved={saved} />
      )}
      {dialog?.kind === 'project' && (
        <ProjectDialog
          key={dialog.key}
          project={dialog.project}
          skills={state.skills}
          onClose={closeDialog}
          onSaved={saved}
        />
      )}
      {dialog?.kind === 'agent-config' && (
        <AgentConfigDialog
          key={dialog.key}
          config={dialog.agentConfig}
          machines={state.machines}
          onClose={closeDialog}
          onSaved={saved}
        />
      )}
      {/* !: binding always opens with a binding. */}
      {dialog?.kind === 'binding' && (
        <BindingDialog
          key={dialog.key}
          binding={dialog.binding!}
          projects={state.projects}
          agentConfigs={state.agentConfigs}
          onClose={closeDialog}
          onSaved={saved}
        />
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
          onManual={() => openDialog('app')}
          onClose={closeDialog}
        />
      )}
      {dialog?.kind === 'session' && (
        <SessionDetailDialog key={dialog.key} topic={dialog.topic!} onClose={closeDialog} />
      )}
      {dialog?.kind === 'schedule' && (
        <ScheduleDialog
          key={dialog.key}
          schedule={dialog.schedule}
          bindings={state.bindings}
          onClose={closeDialog}
          onSaved={saved}
        />
      )}
      {dialog?.kind === 'schedule-detail' &&
        (() => {
          const schedule = state.schedules.find((s) => s.id === dialog.scheduleId);
          if (!schedule) return null;
          const bindingName = state.bindings.find((b) => b.id === schedule.bindingId)?.name ?? '已删除的绑定';
          return (
            <ScheduleDetailDialog
              key={dialog.key}
              schedule={schedule}
              bindingName={bindingName}
              onClose={closeDialog}
            />
          );
        })()}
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
