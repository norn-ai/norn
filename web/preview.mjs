// Dev-only fake API middleware for previewing the console without running the real server or connecting to Feishu.
// Loaded only by Vite's dev server in `--mode preview`; never imported by web/src or included in `npm run build`.

const toBase64 = (text) => Buffer.from(text, 'utf8').toString('base64');

const avatarSvg = (label, bg) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="${bg}"/><text x="32" y="40" text-anchor="middle" font-family="sans-serif" font-size="24" font-weight="600" fill="#ffffff">${label}</text></svg>`;

const avatarMap = {
  'app-1': avatarSvg('研', '#3370ff'),
  'app-2': avatarSvg('值', '#0f766e'),
};

const skillFiles = {
  'bridge-schedule': {
    'SKILL.md': toBase64(
      '---\nname: bridge-schedule\ndescription: 在飞书话题里创建、查看和管理定时任务时使用。\n---\n\n# 定时任务\n\n使用 `bridge-schedule` 管理周期任务，支持 cron 表达式与时区设置。\n',
    ),
    'references/cron-examples.md': toBase64('# 常用 Cron 示例\n\n- 工作日 09:00：`0 9 * * 1-5`\n'),
  },
  'release-check': {
    'SKILL.md': toBase64(
      '---\nname: release-check\ndescription: 发版前后核对构建产物、回滚方案与灰度指标。\n---\n\n# 发布检查清单\n\n1. 确认构建通过且无未提交改动。\n2. 核对监控告警与回滚命令。\n',
    ),
    'scripts/verify-build.sh': toBase64('#!/usr/bin/env bash\nnpm test\n'),
  },
  'ui-review': {
    'SKILL.md': toBase64(
      '---\nname: ui-review\ndescription: 检查前端页面排版、对比度与暗色主题一致性。\n---\n\n# 界面走查\n\n同时检查亮色和暗色主题在 1440px 与移动端宽度下的对齐与可读性。\n',
    ),
  },
};

function createPreviewState() {
  const baseTime = Date.UTC(2026, 9, 12, 2, 15, 0);
  return {
    host: 'norn-demo-01',
    version: '0.1.0',
    registration: null,
    apps: [
      {
        id: 'app-1',
        name: '研发协作助手',
        appId: 'cli_a1b2c3d4e501',
        domain: 'feishu',
        enabled: true,
        connection: 'connected',
        verifiedAt: baseTime - 3_600_000,
        avatar: { type: 'image/svg+xml', updatedAt: 1760235300000 },
        allowedUsers: ['ou_demo_owner_01', 'ou_demo_owner_02', 'ou_demo_owner_03'],
        error: '',
      },
      {
        id: 'app-2',
        name: '国际区值班机器人',
        appId: 'cli_a1b2c3d4e502',
        domain: 'lark',
        enabled: true,
        connection: 'error',
        verifiedAt: baseTime - 7_200_000,
        avatar: { type: 'image/svg+xml', updatedAt: 1760235300000 },
        allowedUsers: ['ou_demo_owner_01'],
        error: 'websocket handshake timeout after 10s (open.larksuite.com)',
      },
      {
        id: 'app-3',
        name: '沙箱验证应用',
        appId: 'cli_a1b2c3d4e503',
        domain: 'feishu',
        enabled: false,
        connection: 'disabled',
        verifiedAt: null,
        allowedUsers: [],
        error: '',
      },
    ],
    machines: [
      {
        id: 'm-1',
        name: 'ws-north',
        session: 'default',
        enabled: true,
        hasToken: true,
        client: { state: 'online', host: 'ws-north.lab', since: baseTime - 86_400_000 },
        state: 'connected',
        checkedAt: baseTime,
        panes: [{}, {}, {}, {}, {}, {}],
        agents: [
          {
            name: 'reviewer',
            agent: 'claude',
            pane_id: 'w1:p2',
            cwd: '/srv/repos/aurora-web',
            agent_status: 'working',
            agent_session: { value: 'sess-demo-01' },
          },
          {
            agent: 'codex',
            pane_id: 'w1:p3',
            cwd: '/srv/repos/nebula-api',
            agent_status: 'idle',
          },
          {
            name: 'migrator',
            agent: 'claude',
            pane_id: 'w1:p4',
            cwd: '/srv/repos/nebula-api/migrations',
            agent_status: 'blocked',
            agent_session: { value: 'sess-demo-02' },
          },
          {
            name: 'triage',
            agent: 'agy',
            pane_id: 'w2:p1',
            cwd: '/srv/repos/aurora-ui',
            agent_status: 'done',
            agent_session: { value: 'sess-demo-03' },
          },
        ],
      },
      {
        id: 'm-2',
        name: 'ws-south',
        session: 'work',
        enabled: true,
        hasToken: true,
        client: { state: 'online', host: 'ws-south.lab', since: baseTime - 43_200_000 },
        state: 'connected',
        checkedAt: baseTime,
        panes: [{}, {}],
        agents: [
          {
            name: 'docs-bot',
            agent: 'claude',
            pane_id: 'w1:p1',
            cwd: '/srv/repos/ops-scripts',
            agent_status: 'idle',
            agent_session: { value: 'sess-demo-04' },
          },
        ],
      },
      {
        id: 'm-3',
        name: 'lab-arm64',
        session: 'default',
        enabled: true,
        hasToken: true,
        client: { state: 'online', host: 'lab-arm64.lab', since: baseTime - 10_800_000 },
        state: 'error',
        checkedAt: baseTime,
        error: 'herdr: session default not found',
        panes: [],
        agents: [],
      },
      {
        id: 'm-4',
        name: 'edge-box',
        session: 'default',
        enabled: true,
        hasToken: true,
        client: { state: 'refused', error: '版本不一致：控制面协议 2，客户端协议 1' },
        state: 'offline',
        panes: [],
        agents: [],
      },
      {
        id: 'm-5',
        name: 'spare-mini',
        session: 'default',
        enabled: false,
        hasToken: false,
        client: { state: 'offline' },
        state: 'disabled',
        panes: [],
        agents: [],
      },
    ],
    projects: [
      {
        id: 'p-1',
        name: 'aurora-web',
        description: '前端控制台与静态门户，负责界面构建和主题维护。',
        repos: ['git@git.example.test:acme/aurora-web.git', 'git@git.example.test:acme/aurora-ui.git'],
        skills: ['release-check', 'ui-review'],
        workMode: 'isolated',
        adopted: false,
      },
      {
        id: 'p-2',
        name: 'nebula-api',
        description: '核心网关与定时调度服务。',
        repos: ['git@git.example.test:acme/nebula-api.git'],
        skills: ['release-check'],
        workMode: 'isolated',
        adopted: false,
      },
      {
        id: 'p-3',
        name: 'ops-scripts',
        description: '日常巡检与环境迁移脚本集合。',
        repos: [],
        skills: [],
        workMode: 'shared',
        adopted: true,
      },
    ],
    agentConfigs: [
      {
        id: 'c-1',
        name: 'ws-north · Claude · claude-sonnet-4',
        machineId: 'm-1',
        kind: 'claude',
        model: 'claude-sonnet-4',
        permissionMode: 'default',
      },
      {
        id: 'c-2',
        name: '安全只读审查',
        machineId: 'm-1',
        kind: 'claude',
        model: 'claude-opus-4',
        permissionMode: 'auto',
        allowedCommands: ['git status', 'git diff', 'npm test'],
      },
      {
        id: 'c-3',
        name: 'ws-north · Codex · gpt-5-codex',
        machineId: 'm-1',
        kind: 'codex',
        model: 'gpt-5-codex',
      },
      {
        id: 'c-4',
        name: 'ws-south · Antigravity',
        machineId: 'm-2',
        kind: 'agy',
      },
    ],
    bindings: [
      {
        id: 'b-1',
        name: '核心研发协作群',
        appId: 'app-1',
        chatId: 'oc_demo_group_001',
        chatType: 'group',
        requireMention: true,
        enabled: true,
        access: 'members',
        defaultProjectId: 'p-1',
        defaultAgentConfigId: 'c-1',
      },
      {
        id: 'b-2',
        name: '林雾',
        appId: 'app-1',
        chatId: 'oc_demo_direct_002',
        chatType: 'p2p',
        requireMention: false,
        enabled: true,
        defaultAgentConfigId: 'c-2',
      },
      {
        id: 'b-3',
        name: '发布值班与定时巡检群',
        appId: 'app-1',
        chatId: 'oc_demo_group_003',
        chatType: 'group',
        requireMention: false,
        enabled: true,
        defaultProjectId: 'p-2',
        defaultAgentConfigId: 'c-3',
      },
      {
        id: 'b-4',
        name: '海外支持值班群',
        appId: 'app-2',
        chatId: 'oc_demo_group_004',
        chatType: 'group',
        requireMention: true,
        enabled: true,
        defaultProjectId: 'p-3',
        defaultAgentConfigId: 'c-4',
      },
    ],
    topics: [
      {
        id: 't-1',
        bindingId: 'b-1',
        appId: 'app-1',
        chatId: 'oc_demo_group_001',
        rootId: 'om_demo_01',
        machineId: 'm-1',
        workspaceId: 'w1',
        tabId: 'w1:t2',
        paneId: 'w1:p2',
        agentName: 'feishu-t1',
        title: '排查登录态刷新偶发 401 问题',
        state: 'ready',
        error: '',
        createdAt: baseTime - 900_000,
      },
      {
        id: 't-2',
        bindingId: 'b-1',
        appId: 'app-1',
        chatId: 'oc_demo_group_001',
        rootId: 'om_demo_02',
        machineId: 'm-1',
        workspaceId: 'w1',
        tabId: 'w1:t3',
        paneId: 'w1:p6',
        agentName: 'feishu-t2',
        title: '定时巡检：每日 09:00 构建健康检查',
        state: 'starting',
        error: '',
        scheduled: { id: 'sch-daily-build', n: 14 },
        createdAt: baseTime - 300_000,
      },
      {
        id: 't-3',
        bindingId: 'b-1',
        appId: 'app-1',
        chatId: 'oc_demo_group_001',
        rootId: 'om_demo_03',
        machineId: 'm-1',
        workspaceId: 'w1',
        tabId: '',
        paneId: '',
        agentName: 'feishu-t3',
        title: '升级 Vite 8 依赖并验证打包产物',
        state: 'failed',
        error: 'agent target pane w1:p7 is not an available shell',
        createdAt: baseTime - 7_200_000,
      },
      {
        id: 't-4',
        bindingId: 'b-2',
        appId: 'app-1',
        chatId: 'oc_demo_direct_002',
        rootId: 'om_demo_04',
        machineId: 'm-1',
        workspaceId: 'w1',
        tabId: '',
        paneId: '',
        agentName: 'feishu-t4',
        title: '接管本地调试终端会话',
        state: 'choosing',
        error: '',
        createdAt: baseTime - 1_800_000,
      },
      {
        id: 't-5',
        bindingId: 'b-2',
        appId: 'app-1',
        chatId: 'oc_demo_direct_002',
        rootId: 'om_demo_05',
        machineId: 'm-1',
        workspaceId: 'w1',
        tabId: 'w1:t4',
        paneId: 'w1:p3',
        agentName: 'feishu-t5',
        title: '整理本月接口变更与回归说明',
        state: 'closed',
        error: '',
        createdAt: baseTime - 86_400_000,
      },
      {
        id: 't-6',
        bindingId: 'b-3',
        appId: 'app-1',
        chatId: 'oc_demo_group_003',
        rootId: 'om_demo_06',
        machineId: 'm-1',
        workspaceId: 'w2',
        tabId: 'w2:t1',
        paneId: 'w2:p1',
        agentName: 'feishu-t6',
        title: '定时任务：每周五汇总发布变更清单',
        state: 'ready',
        error: '',
        scheduled: { id: 'sch-weekly-release', n: 6 },
        createdAt: baseTime - 3_600_000,
      },
    ],
    skills: [
      {
        name: 'bridge-schedule',
        description: '在飞书话题里创建、查看和管理定时任务时使用。',
        preload: true,
        digest: 'a'.repeat(64),
      },
      {
        name: 'release-check',
        description: '发版前后核对构建产物、回滚方案与灰度指标。',
        preload: false,
        digest: 'b'.repeat(64),
      },
      {
        name: 'ui-review',
        description: '检查前端页面排版、对比度与暗色主题一致性。',
        preload: false,
        digest: 'c'.repeat(64),
      },
    ],
    logs: [
      { at: baseTime - 3_600_000, kind: '平台连接', message: '研发协作助手 已连接飞书开放平台', level: 'info' },
      { at: baseTime - 3_420_000, kind: '机器连接', message: 'ws-north 客户端已上线（ws-north.lab）', level: 'info' },
      { at: baseTime - 3_180_000, kind: '机器连接', message: 'ws-south 客户端已上线（ws-south.lab）', level: 'info' },
      {
        at: baseTime - 2_700_000,
        kind: '机器连接',
        message: 'edge-box 握手被拒绝：版本不一致（控制面协议 2，客户端协议 1）',
        level: 'error',
      },
      {
        at: baseTime - 2_100_000,
        kind: '平台连接',
        message: '国际区值班机器人 连接失败：websocket handshake timeout after 10s',
        level: 'error',
      },
      {
        at: baseTime - 1_500_000,
        kind: '定时任务',
        message: 'sch-weekly-release 第 6 次触发：已在 发布值班与定时巡检群 打开新话题',
        level: 'info',
      },
      {
        at: baseTime - 1_140_000,
        kind: '机器连接',
        message: 'lab-arm64 轮询失败：herdr: session default not found',
        level: 'error',
      },
      {
        at: baseTime - 900_000,
        kind: '会话路由',
        message: '核心研发协作群 → aurora-web（ws-north · Claude · claude-sonnet-4）',
        level: 'info',
      },
      {
        at: baseTime - 300_000,
        kind: '定时任务',
        message: 'sch-daily-build 第 14 次触发：正在启动每日构建健康检查话题',
        level: 'info',
      },
    ],
  };
}

function readJson(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
  });
}

function sendJson(res, body, status = 200) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

export function previewApiPlugin() {
  let authed = true;
  const state = createPreviewState();

  return {
    name: 'norn-console-preview-api',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (!req.url || !req.url.startsWith('/api/')) return next();
        const url = new URL(req.url, 'http://localhost');
        const path = url.pathname;

        if (path === '/api/login' && req.method === 'POST') {
          authed = true;
          return sendJson(res, { ok: true });
        }
        if (path === '/api/logout' && req.method === 'POST') {
          authed = false;
          return sendJson(res, { ok: true });
        }
        if (path === '/api/preview/auth' && req.method === 'POST') {
          const body = await readJson(req);
          authed = Boolean(body.authed);
          return sendJson(res, { authed });
        }
        if (!authed) return sendJson(res, { error: '请先登录' }, 401);

        if (path === '/api/state') return sendJson(res, state);

        if (path === '/api/apps/avatar') {
          const id = url.searchParams.get('id') || '';
          const svg = avatarMap[id] || avatarSvg('用', '#475569');
          res.statusCode = 200;
          res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
          res.end(svg);
          return;
        }

        if (path === '/api/skills/read') {
          const name = url.searchParams.get('name') || '';
          const skill = state.skills.find((s) => s.name === name);
          if (!skill) return sendJson(res, { error: 'skill 不存在' }, 404);
          return sendJson(res, { ...skill, files: skillFiles[name] || { 'SKILL.md': toBase64('') } });
        }

        if (path === '/api/machines/token' && req.method === 'POST') {
          const body = await readJson(req);
          const machine = state.machines.find((m) => m.id === body.id);
          const config = JSON.stringify(
            {
              url: 'wss://bridge.example.test/client',
              machineId: machine?.id || body.id || 'm-demo',
              token: 'norn_preview_token_only_not_real',
            },
            null,
            2,
          );
          return sendJson(res, { config });
        }

        if (path === '/api/apps/registration/start' && req.method === 'POST') {
          state.registration = {
            id: 'reg-preview-1',
            status: 'pending',
            url: 'https://open.feishu.cn/app/preview-only',
            qr: `data:image/svg+xml,${encodeURIComponent(avatarSvg('QR', '#1b1e22'))}`,
          };
          return sendJson(res, state.registration);
        }

        if (req.method === 'POST') {
          await readJson(req);
          return sendJson(res, { ok: true, state: 'connected' });
        }

        return sendJson(res, { error: '接口不存在' }, 404);
      });
    },
  };
}
