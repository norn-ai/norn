import { vi } from 'vitest';
import type { ConsoleState } from '../../../server/console-state.ts';
import type { GraphRoot, GraphRootsResponse } from '../../../tasks/graph-types.ts';
import type { ConsoleApp } from '../model.ts';
import themeScript from '../../public/theme.js?raw';

// Builds a /api/graph/roots response from a ConsoleState where every topic and ask is a standalone root.
export function rootsFromState(state: Pick<ConsoleState, 'topics' | 'asks'>): GraphRootsResponse {
  const roots: GraphRoot[] = [
    ...state.topics.map((t): GraphRoot => ({
      node: {
        key: `topic:${t.id}`,
        kind: 'topic',
        id: t.id,
        title: t.title,
        bindingId: t.bindingId,
        state: t.state,
        status: t.status,
        createdAt: t.createdAt,
        activeAt: t.createdAt,
        ...(t.state !== 'closed' ? { live: true as const } : {}),
        ...(t.resident ? { resident: true as const } : {}),
      },
      descendants: 0,
      unfinishedDescendants: 0,
      workingDescendants: 0,
      lastActiveAt: t.createdAt,
      bindingIds: t.bindingId ? [t.bindingId] : [],
    })),
    ...state.asks.map((a): GraphRoot => ({
      node: {
        key: `ask:${a.id}`,
        kind: 'ask',
        id: a.id,
        title: a.title,
        bindingId: a.bindingId,
        state: a.state,
        status: a.status,
        createdAt: a.createdAt,
        activeAt: a.lastActiveAt ?? a.createdAt,
        ...(a.state === 'starting' || a.state === 'open' ? { live: true as const } : {}),
      },
      descendants: 0,
      unfinishedDescendants: 0,
      workingDescendants: 0,
      lastActiveAt: a.lastActiveAt ?? a.createdAt,
      bindingIds: a.bindingId ? [a.bindingId] : [],
    })),
  ];
  return { roots };
}

// Runs public/theme.js the way the pages' <head> does: as a classic script, before the app renders.
export const runThemeScript = () => new Function(themeScript)();

// Like a real response, every json() call yields a freshly parsed object.
export function reply(body: unknown, status = 200) {
  return { status, ok: status >= 200 && status < 300, json: async () => structuredClone(body) };
}

// Replaces global fetch. Each route is a response body, a reply(), or a function of the parsed request body and url.
// Exact URL matches win; otherwise the path without query string is checked.
// callApi always passes an init, with the JSON body of a POST.
export function stubFetch(routes: { [url: string]: unknown }) {
  const fetch = vi.fn<(url: string, init: { method?: string; body?: string }) => Promise<unknown>>(
    async (url, init = {}) => {
      const route = routes[url] ?? routes[url.split('?')[0]];
      if (route === undefined) return reply({ error: '接口不存在' }, 404);
      const body: unknown = init.body === undefined ? undefined : JSON.parse(init.body);
      // as: each test writes what its routes read of the body and what they answer, a body or something with json() like a reply().
      const result = (typeof route === 'function' ? await route(body, url) : route) as
        { json?: unknown } | null | undefined;
      return typeof result?.json === 'function' ? result : reply(result);
    },
  );
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

export function deferred() {
  let resolve!: (value: unknown) => void; // !: the executor below runs before the promise is returned.
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

export function bodyOf(fetch: ReturnType<typeof stubFetch>, url: string): unknown {
  const call = fetch.mock.calls.findLast(([called]) => called === url);
  return call && JSON.parse(call[1].body!); // !: the url was posted, with a body.
}

export const callsTo = (fetch: ReturnType<typeof stubFetch>, url: string) =>
  fetch.mock.calls.filter(([called]) => called === url).length;

// Text as base64 of its UTF-8 bytes, like the files of a skill that /api/skills/read returns.
export const base64 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));

// as: partial where the console reads nothing. The apps have no hasSecret (nor the appSecret: undefined that JSON drops), and the agents
// no claim, request ids, counters or labels.
export function sampleState() {
  return {
    host: 'bridge-host',
    version: '0.1.0',
    registration: null,
    apps: [
      {
        id: 'app-1',
        name: '工作助手',
        appId: 'cli_work',
        domain: 'feishu',
        enabled: true,
        connection: 'connected',
        verifiedAt: 1,
        avatar: { type: 'image/png', updatedAt: 1700000000000 },
        allowedUsers: ['ou_1'],
        error: '',
      },
      {
        id: 'app-2',
        name: '备用应用',
        appId: 'cli_spare',
        domain: 'lark',
        enabled: false,
        connection: 'disabled',
        allowedUsers: [],
        error: '',
      },
    ],
    // As the server derives them: the agents of a machine are listed only through an online client, so any other machine is disabled or offline.
    machines: [
      {
        id: 'm-1',
        name: 'machine-b',
        runtime: 'herdr',
        enabled: true,
        hasToken: true,
        client: { state: 'online', host: 'machine-b-host', since: 1 },
        state: 'connected',
        checkedAt: 1,
        agents: [
          {
            title: 'reviewer',
            kind: 'claude',
            displayRef: 'w1:p2',
            ref: 'w1:p2',
            attached: false,
            hidden: false,
            labels: [],
            cwd: '/work',
            status: 'working',
            resume: 'session-claude',
          },
          {
            kind: 'codex',
            displayRef: 'w1:p3',
            ref: 'w1:p3',
            attached: false,
            hidden: false,
            labels: [],
            cwd: '/other',
            status: 'idle',
          },
          {
            kind: 'codex',
            displayRef: 'w1:p4',
            ref: 'w1:p4',
            attached: false,
            hidden: false,
            labels: [],
            cwd: '/srv',
            status: 'blocked',
            resume: 'session-codex',
          },
        ],
      },
      {
        id: 'm-2',
        name: 'machine-c',
        runtime: 'herdr',
        enabled: true,
        hasToken: true,
        client: { state: 'online', host: 'machine-c-host', since: 1 },
        state: 'connected',
        checkedAt: 1,
        agents: [],
      },
      {
        id: 'm-3',
        name: 'laptop',
        enabled: false,
        hasToken: false,
        client: { state: 'offline' },
        state: 'disabled',
        agents: [],
      },
      {
        id: 'm-4',
        name: 'cpu3',
        enabled: true,
        hasToken: true,
        client: { state: 'refused', error: '版本不一致：控制面协议 1，客户端协议 2' },
        state: 'offline',
        agents: [],
      },
      {
        id: 'm-5',
        name: 'machine-d',
        enabled: true,
        hasToken: true,
        client: { state: 'online', host: 'machine-d-host', since: 1 },
        state: 'error',
        checkedAt: 1,
        error: 'herdr: session default not found',
        agents: [],
      },
    ],
    projects: [
      {
        id: 'p-1',
        name: 'webapp',
        description: '示例服务',
        repos: ['git@github.com:example/webapp.git'],
        skills: [],
        workMode: 'isolated',
        adopted: false,
      },
      { id: 'p-2', name: 'test', description: '', repos: [], skills: [], workMode: 'shared', adopted: true },
    ] as ConsoleState['projects'],
    agentConfigs: [
      { id: 'c-1', name: 'machine-b · Claude', machineId: 'm-1', kind: 'claude', permissionMode: 'default' },
      { id: 'c-2', name: 'machine-b · Codex', machineId: 'm-1', kind: 'codex' },
    ] as ConsoleState['agentConfigs'],
    defaultAgentConfigId: 'c-1',
    bindings: [
      {
        id: 'b-1',
        name: '个人助手',
        appId: 'app-1',
        chatId: 'oc_1',
        chatType: 'group',
        requireMention: true,
        enabled: true,
        defaultProjectId: 'p-1',
      },
    ] as ConsoleState['bindings'],
    topics: [
      {
        id: 't-1',
        bindingId: 'b-1',
        appId: 'app-1',
        chatId: 'oc_1',
        rootId: 'om_1',
        machineId: 'm-1',
        agentName: 'feishu-t1',
        title: '修复登录页',
        state: 'ready',
        status: 'working',
        error: '',
        createdAt: Date.UTC(2026, 8, 28, 1, 2),
      },
      {
        id: 't-2',
        bindingId: 'b-1',
        appId: 'app-1',
        chatId: 'oc_1',
        rootId: 'om_2',
        machineId: 'm-1',
        agentName: 'feishu-t2',
        title: '升级依赖',
        state: 'failed',
        error: 'agent target pane w1:p6 is not an available shell',
        createdAt: Date.UTC(2026, 8, 29, 3, 4),
      },
    ],
    asks: [] as ConsoleState['asks'],
    // The index of the skills, without their files.
    skills: [
      {
        name: 'bridge-schedule',
        description: '在飞书话题里用定时任务做事时使用。',
        preload: true,
        digest: 'a'.repeat(64),
      },
      { name: 'deploy-notes', description: '部署前后要检查的事项。', preload: false, digest: 'b'.repeat(64) },
    ],
    schedules: [] as ConsoleState['schedules'],
    logs: [{ at: 1, kind: '机器连接', message: 'machine-b 已连接', level: 'info' }],
  } as unknown as Omit<ConsoleState, 'apps'> & { apps: ConsoleApp[] };
}
