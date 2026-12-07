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
        runtime: 'herdr',
        enabled: true,
        hasToken: true,
        client: { state: 'online', host: 'ws-north.lab', since: baseTime - 86_400_000 },
        state: 'connected',
        checkedAt: baseTime,
        agents: [
          {
            name: 'reviewer',
            kind: 'claude',
            ref: 'w1:p2',
            cwd: '/srv/repos/aurora-web',
            status: 'working',
            session: 'sess-demo-01',
          },
          {
            kind: 'codex',
            ref: 'w1:p3',
            cwd: '/srv/repos/nebula-api',
            status: 'idle',
          },
          {
            name: 'migrator',
            kind: 'claude',
            ref: 'w1:p4',
            cwd: '/srv/repos/nebula-api/migrations',
            status: 'blocked',
            session: 'sess-demo-02',
          },
          {
            name: 'triage',
            kind: 'agy',
            ref: 'w2:p1',
            cwd: '/srv/repos/aurora-ui',
            status: 'done',
            session: 'sess-demo-03',
          },
        ],
      },
      {
        id: 'm-2',
        name: 'ws-south',
        runtime: 'herdr',
        enabled: true,
        hasToken: true,
        client: { state: 'online', host: 'ws-south.lab', since: baseTime - 43_200_000 },
        state: 'connected',
        checkedAt: baseTime,
        agents: [
          {
            name: 'docs-bot',
            kind: 'claude',
            ref: 'w1:p1',
            cwd: '/srv/repos/ops-scripts',
            status: 'idle',
            session: 'sess-demo-04',
          },
        ],
      },
      {
        id: 'm-3',
        name: 'lab-arm64',
        enabled: true,
        hasToken: true,
        client: { state: 'online', host: 'lab-arm64.lab', since: baseTime - 10_800_000 },
        state: 'error',
        checkedAt: baseTime,
        error: 'herdr: session default not found',
        agents: [],
      },
      {
        id: 'm-4',
        name: 'edge-box',
        enabled: true,
        hasToken: true,
        client: { state: 'refused', error: '版本不一致：控制面协议 2，客户端协议 1' },
        state: 'offline',
        agents: [],
      },
      {
        id: 'm-5',
        name: 'spare-mini',
        enabled: false,
        hasToken: false,
        client: { state: 'offline' },
        state: 'disabled',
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
        description: '日常写代码、改需求和排查问题，默认配置。',
      },
      {
        id: 'c-2',
        name: '安全只读审查',
        machineId: 'm-1',
        kind: 'claude',
        model: 'claude-opus-4',
        permissionMode: 'auto',
        allowedCommands: ['git status', 'git diff', 'npm test'],
        description: '代码审查和只读排查，开放给群成员使用。',
        openToMembers: true,
      },
      {
        id: 'c-3',
        name: 'ws-north · Codex · gpt-5-codex',
        machineId: 'm-1',
        kind: 'codex',
        model: 'gpt-5-codex',
        description: '批量重构、补测试或明确指定用 Codex 的任务。',
      },
      {
        id: 'c-4',
        name: 'ws-south · Antigravity',
        machineId: 'm-2',
        kind: 'agy',
        description: '在 ws-south 上运行的任务或界面调试。',
      },
    ],
    defaultAgentConfigId: 'c-1',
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
      },
      {
        id: 'b-2',
        name: '林雾',
        appId: 'app-1',
        chatId: 'oc_demo_direct_002',
        chatType: 'p2p',
        requireMention: false,
        enabled: true,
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
        agentConfigId: 'c-4',
        seenBots: [
          { id: 'cli_bot_alert', name: '告警小助手', lastSeenAt: baseTime - 600_000 },
          { id: 'cli_bot_ci', name: '构建通知机器人', lastSeenAt: baseTime - 3_600_000 },
        ],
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
        agent: 'w1:p2',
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
        agent: 'w1:p6',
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
        agent: '',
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
        agent: '',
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
        agent: 'w1:p3',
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
        agent: 'w2:p1',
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
    schedules: [
      {
        id: 'a1b2c3d4-0000-4000-8000-000000000001',
        bindingId: 'b-3',
        mode: 'run',
        trigger: 'cron',
        cron: '0 * * * *',
        timeZone: 'Asia/Shanghai',
        task: '检查 nebula-api 最近一小时的错误日志与 5xx 告警；\n1. 核对核心支付与回调接口的错误率趋势；\n2. 排查上游队列积压与超时分布；\n3. 有异常时用 bridge-schedule send 通知值班群并 @对应负责人，一切正常则静默结束。',
        paused: false,
        createdBy: { topicId: 't-6', openId: 'ou_demo_owner_01' },
        createdAt: baseTime - 7 * 86_400_000,
        handledUntil: baseTime - 900_000,
        count: 148,
        phrase: '每小时整点',
        next: baseTime + 2_700_000,
        active: false,
        runs: [
          {
            due: baseTime - 4 * 3_600_000 - 900_000,
            at: baseTime - 4 * 3_600_000 - 900_000,
            outcome: 'skipped',
            reason: '上一次运行还没有结束',
          },
          {
            due: baseTime - 3 * 3_600_000 - 900_000,
            at: baseTime - 3 * 3_600_000 - 900_000,
            outcome: 'failed',
            n: 146,
            endedAt: baseTime - 3 * 3_600_000 + 900_000,
            reason: '运行超过 30 分钟超时，已中止',
          },
          {
            due: baseTime - 2 * 3_600_000 - 900_000,
            at: baseTime - 2 * 3_600_000 - 898_000,
            outcome: 'done',
            n: 147,
            manual: true,
            endedAt: baseTime - 2 * 3_600_000 - 840_000,
            sentCount: 1,
            conclusion: '发现支付回调接口 502 升高（每分钟 18 次），已在值班群发出告警并 @林雾 排查。',
          },
          {
            due: baseTime - 900_000,
            at: baseTime - 899_000,
            outcome: 'done',
            n: 148,
            endedAt: baseTime - 855_000,
            conclusion: '最近一小时 5xx 比率 0.02%，队列无积压，无需打扰群聊。',
          },
        ],
      },
      {
        id: 'd4e5f6a7-0000-4000-8000-000000000004',
        bindingId: 'b-3',
        mode: 'run',
        trigger: 'message',
        senderIds: ['cli_bot_alert'],
        task: '收到告警小助手发出的任务超时卡片后，读取对应明细表与最近一小时运行记录，判断是否属于已知抖动；确需人工介入时用 bridge-schedule send @ 当日值班人，否则静默记录结论。',
        paused: false,
        createdBy: { api: true },
        createdAt: baseTime - 2 * 86_400_000,
        handledUntil: baseTime - 120_000,
        count: 5,
        phrase: '只认 告警小助手',
        next: null,
        active: true,
        pendingCount: 2,
        runs: [
          {
            due: baseTime - 7_200_000,
            at: baseTime - 7_198_000,
            outcome: 'failed',
            n: 4,
            messageCount: 1,
            reason: 'Agent 启动失败：这个群固定的 Agent 配置「ws-south · Antigravity」所在的机器不在线',
          },
          {
            due: baseTime - 1_800_000,
            at: baseTime - 1_798_000,
            outcome: 'done',
            n: 5,
            messageCount: 2,
            endedAt: baseTime - 1_710_000,
            sentCount: 1,
            conclusion: '合并排查 2 张超时卡片：批量导入任务锁表超时，已在值班群 @林雾 介入处理。',
          },
        ],
      },
      {
        id: 'b2c3d4e5-0000-4000-8000-000000000002',
        bindingId: 'b-1',
        mode: 'into',
        trigger: 'cron',
        topicId: 't-1',
        topicTitle: '排查登录态刷新偶发 401 问题',
        cron: '30 17 * * 1-5',
        timeZone: 'Asia/Shanghai',
        task: '汇总今天登录态 401 的灰度指标变化，并更新排查进展。',
        paused: false,
        createdBy: { topicId: 't-1', openId: 'ou_demo_owner_01' },
        createdAt: baseTime - 3 * 86_400_000,
        handledUntil: baseTime - 86_400_000,
        count: 3,
        phrase: '每周一至周五 17:30',
        next: baseTime + 26_100_000,
        active: false,
        runs: [
          {
            due: baseTime - 2 * 86_400_000,
            at: baseTime - 2 * 86_400_000 + 3_000,
            outcome: 'started',
            n: 2,
            topicId: 't-1',
          },
          {
            due: baseTime - 86_400_000,
            at: baseTime - 86_400_000 + 2_000,
            outcome: 'started',
            n: 3,
            topicId: 't-1',
          },
        ],
      },
      {
        id: 'c3d4e5f6-0000-4000-8000-000000000003',
        bindingId: 'b-1',
        mode: 'run',
        trigger: 'cron',
        cron: '0 9 * * 1-5',
        timeZone: 'Asia/Shanghai',
        task: '整理 aurora-web 昨日合并的提交和构建耗时变化，用 bridge-schedule send 发到群里。',
        paused: true,
        createdBy: { openId: 'ou_demo_owner_01' },
        createdAt: baseTime - 14 * 86_400_000,
        handledUntil: baseTime - 5 * 86_400_000,
        count: 9,
        phrase: '每周一至周五 09:00',
        next: null,
        active: false,
        runs: [
          {
            due: baseTime - 5 * 86_400_000,
            at: baseTime - 5 * 86_400_000 + 4_000,
            outcome: 'done',
            n: 9,
            endedAt: baseTime - 5 * 86_400_000 + 52_000,
            sentCount: 1,
            conclusion: '已发送昨日 6 条提交汇总，Vite 生产构建耗时稳定在 140ms 左右。',
          },
        ],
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

        if (path === '/api/topics/detail') {
          const id = url.searchParams.get('id') || '';
          const topic = state.topics.find((t) => t.id === id);
          if (!topic) return sendJson(res, { error: '会话不存在' }, 404);
          const binding = state.bindings.find((b) => b.id === topic.bindingId);
          const project = state.projects.find((p) => p.id === (topic.projectId || binding?.defaultProjectId));
          const config = state.agentConfigs.find(
            (c) => c.id === (topic.agentConfigId || binding?.agentConfigId || 'c-1'),
          );
          const machine = state.machines.find((m) => m.id === topic.machineId);
          const transcript =
            topic.state === 'failed'
              ? { status: 'no_session' }
              : {
                  status: 'ok',
                  incomplete: false,
                  entries: [
                    {
                      from: 'owner',
                      at: new Date(topic.createdAt).toISOString(),
                      text: `请帮忙处理「${topic.title}」，先定位原因再给出修改建议。`,
                      truncated: false,
                    },
                    {
                      from: 'agent',
                      at: new Date(topic.createdAt + 95_000).toISOString(),
                      text: '已经排查完毕：问题是登录态刷新并发时覆盖了旧的 session token。已补充单测并验证通过。',
                      truncated: false,
                    },
                  ],
                };
          return sendJson(res, {
            id: topic.id,
            title: topic.title,
            state: topic.state,
            error: topic.error,
            createdAt: topic.createdAt,
            chatName: binding?.name || '',
            chatType: binding?.chatType,
            projectName: project?.name,
            agentConfigName: config?.name,
            machineName: machine?.name,
            agentName: topic.agentName,
            agent: topic.agent,
            kind: config?.kind,
            branch: topic.state === 'closed' ? 'docs/monthly-changelog' : 'fix/session-refresh-401',
            adopted: topic.state === 'choosing',
            task: {
              goal: topic.title,
              state: topic.state === 'closed' ? 'achieved' : 'open',
            },
            feishuUrl: `https://applink.feishu.cn/client/thread/open?open_chat_id=${encodeURIComponent(topic.chatId)}&open_thread_id=omt_demo_${encodeURIComponent(topic.id)}`,
            feishuUrlKind: 'thread',
            transcript,
          });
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

        if (path === '/api/agent-configs/default' && req.method === 'POST') {
          const body = await readJson(req);
          if (state.agentConfigs.some((c) => c.id === body.id)) state.defaultAgentConfigId = body.id;
          return sendJson(res, { ok: true });
        }

        if (path === '/api/schedules/save' && req.method === 'POST') {
          const body = await readJson(req);
          const botPhrase = (bindingId, senderIds) => {
            if (!Array.isArray(senderIds) || senderIds.length === 0) return '群里其他机器人';
            const seen = state.bindings.find((b) => b.id === bindingId)?.seenBots || [];
            const names = senderIds.map((id) => seen.find((b) => b.id === id)?.name || id);
            return `只认 ${names.join('、')}`;
          };
          if (body.id) {
            const existing = state.schedules.find((s) => s.id === body.id);
            if (!existing) return sendJson(res, { error: '自动化任务不存在' }, 400);
            if (existing.trigger === 'message') {
              existing.senderIds = Array.isArray(body.senderIds) && body.senderIds.length ? body.senderIds : undefined;
              existing.phrase = botPhrase(existing.bindingId, existing.senderIds);
            } else {
              if (body.cron) existing.cron = body.cron;
              if (body.timeZone) existing.timeZone = body.timeZone;
              existing.phrase = existing.cron;
            }
            if (body.task) existing.task = body.task;
            return sendJson(res, { id: existing.id });
          }
          const id = `e5f6a7b8-0000-4000-8000-${String(state.schedules.length + 1).padStart(12, '0')}`;
          const trigger = body.trigger === 'message' ? 'message' : 'cron';
          const senderIds =
            trigger === 'message' && Array.isArray(body.senderIds) && body.senderIds.length
              ? body.senderIds
              : undefined;
          state.schedules.push({
            id,
            bindingId: body.bindingId,
            mode: 'run',
            trigger,
            ...(trigger === 'cron' ? { cron: body.cron, timeZone: body.timeZone || 'Asia/Shanghai' } : { senderIds }),
            task: body.task || '',
            paused: false,
            createdBy: { api: true },
            createdAt: Date.now(),
            handledUntil: Date.now(),
            count: 0,
            phrase: trigger === 'message' ? botPhrase(body.bindingId, senderIds) : body.cron || '',
            next: trigger === 'cron' ? Date.now() + 3_600_000 : null,
            active: false,
            runs: [],
          });
          return sendJson(res, { id });
        }

        if (path === '/api/schedules/pause' && req.method === 'POST') {
          const body = await readJson(req);
          const s = state.schedules.find((x) => x.id === body.id);
          if (!s) return sendJson(res, { error: '自动化任务不存在' }, 400);
          s.paused = true;
          s.next = null;
          return sendJson(res, { ok: true });
        }

        if (path === '/api/schedules/resume' && req.method === 'POST') {
          const body = await readJson(req);
          const s = state.schedules.find((x) => x.id === body.id);
          if (!s) return sendJson(res, { error: '自动化任务不存在' }, 400);
          s.paused = false;
          if (s.trigger !== 'message') s.next = Date.now() + 3_600_000;
          return sendJson(res, { ok: true });
        }

        if (path === '/api/schedules/remove' && req.method === 'POST') {
          const body = await readJson(req);
          state.schedules = state.schedules.filter((x) => x.id !== body.id);
          return sendJson(res, { ok: true });
        }

        if (path === '/api/schedules/run' && req.method === 'POST') {
          const body = await readJson(req);
          const s = state.schedules.find((x) => x.id === body.id);
          if (!s) return sendJson(res, { error: '自动化任务不存在' }, 400);
          if (s.active) return sendJson(res, { error: '该任务正在运行' }, 400);
          s.count += 1;
          s.runs.push({
            due: Date.now(),
            at: Date.now(),
            outcome: 'done',
            n: s.count,
            manual: true,
            conclusion: '预览环境手动触发完成。',
          });
          return sendJson(res, { ok: true });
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
