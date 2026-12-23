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
      {
        id: 'app-4',
        name: '企业级超长名称跨区域研发协作与值班自动化通知助手应用',
        appId: 'cli_a1b2c3d4e504_enterprise_long',
        domain: 'https://open-internal-enterprise-gateway.example.test/api/v2',
        enabled: true,
        connection: 'connected',
        verifiedAt: baseTime - 1_800_000,
        allowedUsers: [
          'ou_demo_owner_01',
          'ou_demo_owner_02',
          'ou_demo_owner_03_very_long_open_id_identifier_1234567890',
        ],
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
            title: 'kr-survey',
            kind: 'claude',
            displayRef: 'wFN:p1',
            ref: 'wFN:p1',
            attached: false,
            hidden: false,
            labels: [],
            cwd: '/srv/repos/aurora-web',
            status: 'working',
            resume: 'sess-demo-01',
          },
          {
            title: 'a',
            kind: 'codex',
            displayRef: 'w1:p2',
            ref: 'w1:p2',
            attached: false,
            hidden: false,
            labels: [],
            cwd: '/srv/repos/nebula-api',
            status: 'idle',
            resume: 'sess-demo-01b',
          },
          {
            title: 'very-long-agent-name-refactor-pipeline-01',
            kind: 'claude',
            displayRef: 'w10:p12',
            ref: 'w10:p12',
            attached: false,
            hidden: false,
            labels: [],
            cwd: '/srv/repos/organization/very-long-monorepo-workspace/packages/frontend-admin-console/src/components',
            status: 'working',
            resume: 'sess-demo-01c',
          },
          {
            kind: 'codex',
            displayRef: 'w1:p3',
            ref: 'w1:p3',
            attached: false,
            hidden: false,
            labels: [],
            cwd: '/srv/repos/nebula-api',
            status: 'idle',
          },
          {
            title: 'migrator',
            kind: 'claude',
            displayRef: 'w1:p4',
            ref: 'w1:p4',
            attached: false,
            hidden: false,
            labels: [],
            cwd: '/srv/repos/nebula-api/migrations',
            status: 'blocked',
            resume: 'sess-demo-02',
          },
          {
            title: 'triage',
            kind: 'agy',
            displayRef: 'w2:p1',
            ref: 'w2:p1',
            attached: false,
            hidden: false,
            labels: [],
            cwd: '/srv/repos/aurora-ui',
            status: 'done',
            resume: 'sess-demo-03',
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
            title: 'docs-bot',
            kind: 'claude',
            displayRef: 'w1:p1',
            ref: 'w1:p1',
            attached: false,
            hidden: false,
            labels: [],
            cwd: '/srv/repos/ops-scripts',
            status: 'idle',
            resume: 'sess-demo-04',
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
      {
        id: 'm-6',
        name: 'gpu-cluster-east-prod-worker-node-0042-longname',
        runtime: 'herdr',
        enabled: true,
        hasToken: true,
        client: {
          state: 'online',
          host: 'gpu-cluster-east-prod-worker-node-0042.internal.example.test',
          since: baseTime - 3_600_000,
        },
        state: 'connected',
        checkedAt: baseTime,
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
        knowledgeBases: ['aurora-eng'],
        workMode: 'isolated',
        adopted: false,
      },
      {
        id: 'p-2',
        name: 'nebula-api',
        description: '核心网关与定时调度服务。',
        repos: ['git@git.example.test:acme/nebula-api.git'],
        skills: ['release-check'],
        knowledgeBases: ['aurora-eng'],
        workMode: 'isolated',
        adopted: false,
      },
      {
        id: 'p-3',
        name: 'ops-scripts',
        description: '日常巡检与环境迁移脚本集合。',
        repos: [],
        skills: [],
        knowledgeBases: [],
        workMode: 'shared',
        adopted: true,
      },
      {
        id: 'p-4',
        name: 'monorepo-platform-core-services-and-console-v2',
        description:
          '这是一个包含超长描述文字的项目示例，用来检验在 1280、1440 和 1920 三种宽度下列表截断、详情正文换行与右侧属性栏的对齐表现。',
        prompt: '1. 所有改动先写单测。\n2. 严禁修改生产环境配置。\n3. 遇到无法确认的架构决策时先向所有者确认。',
        repos: [
          'git@git.example.test:acme/monorepo-platform-core-services-and-console-v2.git',
          'git@git.example.test:acme/very-long-repository-name-for-testing-overflow-handling-in-textarea.git',
        ],
        skills: ['release-check', 'ui-review'],
        knowledgeBases: ['aurora-eng'],
        workMode: 'isolated',
        adopted: false,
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
      {
        id: 'c-5',
        name: 'ws-north · Claude · claude-opus-4-20250514-extended-thinking-very-long-config-name',
        machineId: 'm-1',
        kind: 'claude',
        model: 'claude-opus-4-20250514-extended-thinking',
        permissionMode: 'plan',
        allowedCommands: ['git status', 'git diff', 'npm test', 'rg'],
        description: '用于复杂重构与架构评审的长名称配置，检验右侧属性栏窄列下的换行与截断。',
        openToMembers: true,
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
      {
        id: 'b-5',
        name: '超长群聊名称测试：跨团队前端架构治理与全链路质量保障专项协作群（2026 Q4）',
        appId: 'app-3',
        chatId: 'oc_demo_group_005_very_long_chat_id_1234567890',
        chatType: 'group',
        requireMention: true,
        enabled: true,
        access: 'members',
        defaultProjectId: 'p-1',
        agentConfigId: 'c-2',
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
      {
        id: 't-7',
        bindingId: 'b-5',
        appId: 'app-3',
        chatId: 'oc_demo_group_005_very_long_chat_id_1234567890',
        rootId: 'om_demo_07',
        machineId: 'm-6',
        agent: 'w12:p3',
        agentName: 'feishu-long-session-agent-name',
        title: '[P0] 修复在多区域高并发场景下由于 Token 刷新竞态导致的管理台偶发 401 自动登出且未保存草稿丢失问题',
        state: 'ready',
        error: '',
        createdAt: baseTime - 600_000,
      },
    ],
    asks: [],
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
        task: '检查 nebula-api 最近一小时的错误日志与 5xx 告警；\n1. 核对核心支付与回调接口的错误率趋势；\n2. 排查上游队列积压与超时分布；\n3. 有异常时用 norn schedule send 通知值班群并 @对应负责人，一切正常则静默结束。',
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
        task: '收到告警小助手发出的任务超时卡片后，读取对应明细表与最近一小时运行记录，判断是否属于已知抖动；确需人工介入时用 norn schedule send @ 当日值班人，否则静默记录结论。',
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
        task: '整理 aurora-web 昨日合并的提交和构建耗时变化，用 norn schedule send 发到群里。',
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
      {
        at: baseTime - 120_000,
        kind: '跨机器调用',
        message:
          '调用失败：https://open-internal-enterprise-gateway.example.test/api/v2/webhooks/very-long-unbreakable-path-segment-for-testing-overflow-behavior?trace_id=0123456789abcdef0123456789abcdef',
        level: 'error',
      },
    ],
  };
}

function createPreviewKnowledge(baseTime) {
  const bases = [
    {
      name: 'aurora-eng',
      description: 'Aurora 与 Nebula 研发团队的发布规范、架构约束与值班分工。',
      shared: false,
      createdAt: baseTime - 30 * 86_400_000,
    },
    {
      name: 'team-handbook',
      description: '团队通用约定、工具链规范与跨项目常见问题。',
      shared: true,
      createdAt: baseTime - 45 * 86_400_000,
    },
  ];
  const entries = [
    {
      id: 'kb-release-gate',
      base: 'aurora-eng',
      title: '发布前必须通过完整测试并保留状态备份',
      summary: '合并到主分支或部署前须运行完整测试，并在改动状态文件前先备份。',
      body: '1. 提交前在本地跑完 npm test，确认格式、类型、构建与全部单测通过。\n2. 涉及控制面状态文件结构变更的发布，部署前先备份各节点安装目录与状态文件。\n3. 协议版本升级时先更新客户端再更新控制面。',
      kind: 'convention',
      status: 'active',
      confidence: 'confirmed',
      sources: [
        {
          chatId: 'oc_demo_group_001',
          chatName: '核心研发协作群',
          messageId: 'om_demo_kb_101',
          speaker: '林雾',
          at: baseTime - 6 * 3_600_000,
          url: 'https://applink.feishu.cn/client/message/open?message_id=om_demo_kb_101',
        },
        {
          chatId: 'oc_demo_group_003',
          chatName: '发布值班与定时巡检群',
          messageId: 'om_demo_kb_102',
          speaker: '陈北',
          at: baseTime - 3 * 3_600_000,
          url: 'https://applink.feishu.cn/client/message/open?message_id=om_demo_kb_102',
        },
      ],
      createdAt: baseTime - 6 * 3_600_000,
      updatedAt: baseTime - 25 * 60_000,
      createdBy: { kind: 'import', label: '历史群聊导入' },
      updatedBy: { kind: 'owner' },
    },
    {
      id: 'kb-gateway-limit',
      base: 'aurora-eng',
      title: '网关单次批量查询上限为 200 条',
      summary: 'nebula-api 批量接口单次最多返回 200 条记录，超出需按游标分页。',
      body: '为了避免下游内存峰值过高，nebula-api 所有列表接口在服务端硬性限制 limit <= 200。调用方如需导出全量数据，必须通过 nextCursor 迭代拉取。',
      kind: 'constraint',
      status: 'active',
      confidence: 'confirmed',
      sources: [
        {
          chatId: 'oc_demo_group_003',
          chatName: '发布值班与定时巡检群',
          messageId: 'om_demo_kb_201',
          speaker: '周南',
          at: baseTime - 2 * 86_400_000,
          url: 'https://applink.feishu.cn/client/message/open?message_id=om_demo_kb_201',
        },
      ],
      createdAt: baseTime - 2 * 86_400_000,
      updatedAt: baseTime - 90 * 60_000,
      createdBy: { kind: 'topic', id: 't-1', label: '排查网关超时' },
      updatedBy: { kind: 'topic', id: 't-1', label: '排查网关超时' },
    },
    {
      id: 'kb-oncall-owner',
      base: 'aurora-eng',
      title: '前端控制台与静态门户负责人',
      summary: 'aurora-web 与 aurora-ui 的日常评审与发布窗口由林雾负责，备选为许晴。',
      body: '涉及主题样式、构建链路或浏览器兼容性的改动，合并前请 @林雾 复核；林雾休假期间由许晴代为处理。',
      kind: 'owner',
      status: 'active',
      confidence: 'confirmed',
      sources: [
        {
          chatId: 'oc_demo_group_001',
          chatName: '核心研发协作群',
          messageId: 'om_demo_kb_301',
          speaker: '林雾',
          at: baseTime - 5 * 86_400_000,
        },
      ],
      createdAt: baseTime - 5 * 86_400_000,
      updatedAt: baseTime - 5 * 86_400_000,
      createdBy: { kind: 'owner' },
      updatedBy: { kind: 'owner' },
    },
    {
      id: 'kb-env-fact',
      base: 'team-handbook',
      title: '研发环境统一使用 Node.js 24 运行 TypeScript',
      summary: '所有服务与脚本直接由 Node.js 24 原生执行 TypeScript，不引入 Bun 或 Deno。',
      body: '构建与测试流水线已固定为 Node.js 24 LTS。新增脚本应遵循 ESM 与原生类型擦除语法，避免使用非标准运行时特性。',
      kind: 'fact',
      status: 'active',
      confidence: 'confirmed',
      sources: [
        {
          chatId: 'oc_demo_group_001',
          chatName: '核心研发协作群',
          messageId: 'om_demo_kb_401',
          speaker: '陈北',
          at: baseTime - 7 * 86_400_000,
          url: 'https://applink.feishu.cn/client/message/open?message_id=om_demo_kb_401',
        },
      ],
      createdAt: baseTime - 7 * 86_400_000,
      updatedAt: baseTime - 4 * 86_400_000,
      createdBy: { kind: 'schedule', id: 'sch-kb-sync', label: '每周一知识整理' },
      updatedBy: { kind: 'schedule', id: 'sch-kb-sync', label: '每周一知识整理' },
    },
    {
      id: 'kb-auth-qa',
      base: 'team-handbook',
      title: '本地预览环境如何模拟未登录状态？',
      summary: '向 /api/preview/auth 发送 { authed: false } 即可切换为未登录态。',
      body: '预览中间件默认已登录。如需调试登录页与 401 自动登出流程，可在浏览器控制台调用 POST /api/preview/auth 并将 authed 设为 false。',
      kind: 'qa',
      status: 'active',
      confidence: 'single_source',
      sources: [
        {
          chatId: 'oc_demo_group_001',
          chatName: '核心研发协作群',
          messageId: 'om_demo_kb_501',
          speaker: '许晴',
          at: baseTime - 3 * 86_400_000,
        },
      ],
      createdAt: baseTime - 3 * 86_400_000,
      updatedAt: baseTime - 3 * 86_400_000,
      createdBy: { kind: 'topic', id: 't-2', label: '登录页样式走查' },
      updatedBy: { kind: 'topic', id: 't-2', label: '登录页样式走查' },
    },
    {
      id: 'kb-legacy-build',
      base: 'aurora-eng',
      title: '旧版发版前手工执行 lint 与单测脚本',
      summary: '早期需要分别运行 lint.sh 和 test-all.sh，现已统一收敛到 npm test。',
      body: '旧流程要求开发者依次执行 ./scripts/lint.sh 与 ./scripts/test-all.sh，容易遗漏类型检查和前端构建。',
      kind: 'convention',
      status: 'superseded',
      confidence: 'confirmed',
      supersededBy: 'kb-release-gate',
      supersededReason: '已合并为单一入口 npm test，旧脚本已下线。',
      sources: [
        {
          chatId: 'oc_demo_group_003',
          chatName: '发布值班与定时巡检群',
          messageId: 'om_demo_kb_601',
          speaker: '陈北',
          at: baseTime - 20 * 86_400_000,
        },
      ],
      createdAt: baseTime - 20 * 86_400_000,
      updatedAt: baseTime - 1 * 86_400_000,
      createdBy: { kind: 'owner' },
      updatedBy: { kind: 'owner' },
    },
  ];
  const revisions = [
    {
      id: 'rev-1',
      entryId: 'kb-release-gate',
      at: baseTime - 6 * 3_600_000,
      actor: { kind: 'import', label: '历史群聊导入' },
      action: 'import_create',
      diff: { title: [null, '发布前必须通过完整测试并保留状态备份'] },
      note: '从核心研发协作群导入',
    },
    {
      id: 'rev-2',
      entryId: 'kb-release-gate',
      at: baseTime - 25 * 60_000,
      actor: { kind: 'owner' },
      action: 'update',
      diff: {
        body: [
          '1. 提交前在本地跑完 npm test。',
          '1. 提交前在本地跑完 npm test，确认格式、类型、构建与全部单测通过。\n2. 涉及控制面状态文件结构变更的发布，部署前先备份各节点安装目录与状态文件。\n3. 协议版本升级时先更新客户端再更新控制面。',
        ],
        confidence: ['single_source', 'confirmed'],
      },
      note: '补充协议版本升级顺序',
    },
    {
      id: 'rev-3',
      entryId: 'kb-gateway-limit',
      at: baseTime - 2 * 86_400_000,
      actor: { kind: 'topic', id: 't-1', label: '排查网关超时' },
      action: 'create',
      diff: { title: [null, '网关单次批量查询上限为 200 条'] },
    },
    {
      id: 'rev-4',
      entryId: 'kb-oncall-owner',
      at: baseTime - 5 * 86_400_000,
      actor: { kind: 'owner' },
      action: 'create',
      diff: { title: [null, '前端控制台与静态门户负责人'] },
    },
    {
      id: 'rev-5',
      entryId: 'kb-env-fact',
      at: baseTime - 7 * 86_400_000,
      actor: { kind: 'schedule', id: 'sch-kb-sync', label: '每周一知识整理' },
      action: 'create',
      diff: { title: [null, '研发环境统一使用 Node.js 24 运行 TypeScript'] },
    },
    {
      id: 'rev-6',
      entryId: 'kb-auth-qa',
      at: baseTime - 3 * 86_400_000,
      actor: { kind: 'topic', id: 't-2', label: '登录页样式走查' },
      action: 'create',
      diff: { title: [null, '本地预览环境如何模拟未登录状态？'] },
    },
    {
      id: 'rev-7',
      entryId: 'kb-legacy-build',
      at: baseTime - 20 * 86_400_000,
      actor: { kind: 'owner' },
      action: 'create',
      diff: { title: [null, '旧版发版前手工执行 lint 与单测脚本'] },
    },
    {
      id: 'rev-8',
      entryId: 'kb-legacy-build',
      at: baseTime - 1 * 86_400_000,
      actor: { kind: 'owner' },
      action: 'supersede',
      diff: { status: ['active', 'superseded'], supersededBy: [null, 'kb-release-gate'] },
      note: '已合并为单一入口 npm test，旧脚本已下线。',
    },
  ];
  return { bases, entries, revisions };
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

function createPreviewSessionEvents(baseTime) {
  const start = baseTime - 900_000;
  let seq = 100;
  const ev = (session, offsetSec, body) => ({
    session,
    at: start + offsetSec * 1000,
    cursor: String(++seq),
    ...body,
  });

  const s1 = 'a1b2c3d4-0001-4000-8000-000000000001';
  const s2 = 'b2c3d4e5-0002-4000-8000-000000000002';

  return {
    [s1]: [
      ev(s1, 0, {
        type: 'input',
        input: 'in-1',
        text: '请帮忙排查登录态刷新偶发 401 问题，先定位根因再给出修改方案。',
      }),
      ev(s1, 2, { type: 'turn.started', inputs: ['in-1'] }),
      ev(s1, 18, {
        type: 'reply',
        phase: 'progress',
        progress: 1,
        text: '先检索 `auth/` 目录下 token 刷新逻辑与相关调用点。',
      }),
      ev(s1, 45, {
        type: 'reply',
        phase: 'progress',
        progress: 2,
        text: '在 `auth/refresh.ts` 中发现并发请求同时触发 `refreshToken()` 时没有去重，后发出的请求用旧 refresh token 覆盖了新会话。',
      }),
      ev(s1, 70, {
        type: 'reply',
        phase: 'progress',
        progress: 3,
        text: [
          '已定位根因：**并发刷新没有串行化**，导致前一个刷新刚换出的 token 被第二个请求作废。',
          '',
          '建议改动：',
          '- 在 `refreshToken()` 中复用同一个进行中的 Promise（single-flight）',
          '- 刷新失败时清理缓存并通知调用方重新登录',
          '',
          '```ts',
          'let inflight: Promise<SessionToken> | null = null;',
          'export function refreshToken() {',
          '  return (inflight ??= doRefresh().finally(() => { inflight = null; }));',
          '}',
          '```',
        ].join('\n'),
      }),
      ev(s1, 71, {
        type: 'turn.ended',
        inputs: ['in-1'],
        replied: true,
        interrupted: false,
        reason: 'completed',
        final: '105',
      }),
      ev(s1, 120, {
        type: 'input',
        input: 'in-2',
        text: '方案可行，请按这个思路改代码并补单测。',
      }),
      ev(s1, 122, { type: 'turn.started', inputs: ['in-2'] }),
      ev(s1, 150, {
        type: 'reply',
        phase: 'progress',
        progress: 1,
        text: '已修改 `auth/refresh.ts` 并加上并发刷新去重逻辑。',
      }),
      ev(s1, 195, {
        type: 'reply',
        phase: 'progress',
        progress: 2,
        text: '已补充 3 条并发竞态单元测试，正在跑完整 `npm test`。',
      }),
      ev(s1, 240, {
        type: 'reply',
        phase: 'progress',
        progress: 3,
        text: [
          '改动和单测都已完成，`npm test` 全部通过：',
          '',
          '| 文件 | 改动 |',
          '| --- | --- |',
          '| `auth/refresh.ts` | 并发刷新合并到同一个 Promise |',
          '| `auth/refresh-test.ts` | 覆盖 5 路并发刷新与失败重试 |',
        ].join('\n'),
      }),
      ev(s1, 241, {
        type: 'turn.ended',
        inputs: ['in-2'],
        replied: true,
        interrupted: false,
        reason: 'completed',
        final: '111',
      }),
    ],
    [s2]: [
      ev(s2, 400, {
        type: 'input',
        input: 'in-3',
        text: '再确认下回滚步骤，没问题就准备合入。',
      }),
      ev(s2, 402, { type: 'turn.started', inputs: ['in-3'] }),
      ev(s2, 418, {
        type: 'reply',
        phase: 'progress',
        progress: 1,
        text: '核对存储结构和接口协议，确认无破坏性变更。',
      }),
      ev(s2, 435, {
        type: 'reply',
        phase: 'progress',
        progress: 2,
        text: '本次改动仅涉及内存中的刷新队列，不改表结构与协议，回滚直接切回上一版本即可。',
      }),
      ev(s2, 436, {
        type: 'turn.ended',
        inputs: ['in-3'],
        replied: true,
        interrupted: false,
        reason: 'completed',
        final: '116',
      }),
    ],
  };
}

export function previewApiPlugin() {
  let authed = true;
  let previewMode = { empty: false, offline: false, delayMs: 0 };
  const state = createPreviewState();
  const baseTime = Date.UTC(2026, 9, 12, 2, 15, 0);
  const kb = createPreviewKnowledge(baseTime);
  const sessionEventsById = createPreviewSessionEvents(baseTime);
  const topicSessions = {
    't-1': ['a1b2c3d4-0001-4000-8000-000000000001', 'b2c3d4e5-0002-4000-8000-000000000002'],
  };

  const summarizeBase = (base) => {
    const owned = kb.entries.filter((e) => e.base === base.name);
    return {
      ...base,
      activeCount: owned.filter((e) => e.status === 'active').length,
      totalCount: owned.length,
      updatedAt: base.updatedAt ?? base.createdAt,
    };
  };

  const summarizeEntry = (entry) => ({
    id: entry.id,
    base: entry.base,
    title: entry.title,
    summary: entry.summary,
    kind: entry.kind,
    status: entry.status,
    confidence: entry.confidence,
    updatedAt: entry.updatedAt,
    supersededBy: entry.supersededBy,
  });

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
        if (path === '/api/preview/mode' && req.method === 'POST') {
          const body = await readJson(req);
          previewMode = {
            empty: Boolean(body.empty),
            offline: Boolean(body.offline),
            delayMs: Number(body.delayMs || 0),
          };
          return sendJson(res, previewMode);
        }
        if (previewMode.delayMs > 0) {
          await new Promise((r) => setTimeout(r, previewMode.delayMs));
        }
        if (previewMode.offline && path === '/api/state') {
          return sendJson(res, { error: '无法连接 Bridge' }, 503);
        }
        if (!authed) return sendJson(res, { error: '请先登录' }, 401);

        if (path === '/api/state') {
          if (previewMode.empty) {
            return sendJson(res, {
              ...state,
              apps: [],
              machines: [],
              projects: [],
              agentConfigs: [],
              bindings: [],
              topics: [],
              asks: [],
              skills: [],
              schedules: [],
              logs: [],
            });
          }
          return sendJson(res, state);
        }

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
          // Like the control plane, the detail carries the transcript of the machine only when the session layer keeps no session of it.
          const sessions = topicSessions[topic.id] || [];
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
            sessions,
            ...(sessions.length === 0 && { transcript }),
          });
        }

        if (path === '/api/sessions/events' && req.method === 'GET') {
          const ids = url.searchParams.getAll('session');
          if (ids.length < 1 || ids.length > 20) {
            return sendJson(res, { error: 'session 要有 1 到 20 个' }, 400);
          }
          const present = [...new Set(ids)].filter((id) => Object.hasOwn(sessionEventsById, id));
          if (present.length === 0) return sendJson(res, { error: '没有这个会话' }, 404);
          const typesParam = url.searchParams.get('types');
          const typeSet = typesParam ? new Set(typesParam.split(',')) : null;
          const before = url.searchParams.get('before');
          const after = url.searchParams.get('after');
          const limit = Number(url.searchParams.get('limit') || '200');
          let matched = present
            .flatMap((id) => sessionEventsById[id])
            .filter((event) => !typeSet || typeSet.has(event.type))
            .sort((a, b) => Number(a.cursor) - Number(b.cursor));
          if (before !== null) matched = matched.filter((e) => Number(e.cursor) < Number(before));
          if (after !== null) matched = matched.filter((e) => Number(e.cursor) > Number(after));
          const page = after === null ? matched.slice(-limit) : matched.slice(0, limit);
          return sendJson(res, { events: page, more: matched.length > limit });
        }

        if (path === '/api/runs' && req.method === 'GET') {
          const baseTime = Date.UTC(2026, 9, 12, 2, 15, 0);
          const runs = [
            {
              id: 'run-demo-1',
              config: 'ws-north · Claude · claude-sonnet-4',
              label: '日志巡检汇总',
              state: 'done',
              startedAt: baseTime - 180_000,
              endedAt: baseTime - 142_000,
              replyHead: '已完成近 1 小时日志巡检，发现 2 项需要关注的问题。',
            },
          ];
          const configFilter = url.searchParams.get('config');
          const filtered = configFilter
            ? runs.filter((r) => r.config === configFilter || configFilter === 'c-1')
            : runs;
          return sendJson(res, { runs: filtered });
        }

        if (path === '/api/runs/run-demo-1' && req.method === 'GET') {
          const baseTime = Date.UTC(2026, 9, 12, 2, 15, 0);
          return sendJson(res, {
            id: 'run-demo-1',
            config: 'ws-north · Claude · claude-sonnet-4',
            label: '日志巡检汇总',
            state: 'done',
            startedAt: baseTime - 180_000,
            endedAt: baseTime - 142_000,
            replyHead: '已完成近 1 小时日志巡检，发现 2 项需要关注的问题。',
            reply: [
              '已完成近 1 小时日志巡检，发现 **2 项**需要关注的问题：',
              '',
              '- 支付回调接口 502 次数升高（共 18 次）',
              '- 上游队列积压超过阈值（当前 420 条）',
              '',
              '排查命令：',
              '',
              '```sh',
              'curl -s https://status.example.test/health | jq .queue',
              '```',
            ].join('\n'),
          });
        }

        if (path === '/api/runs/run-demo-1/conversation' && req.method === 'GET') {
          const baseTime = Date.UTC(2026, 9, 12, 2, 15, 0);
          return sendJson(res, {
            id: 'run-demo-1',
            incomplete: false,
            entries: [
              {
                from: 'owner',
                at: new Date(baseTime - 180_000).toISOString(),
                text: '请检查最近 1 小时的日志并汇总异常。',
              },
              {
                from: 'agent',
                at: new Date(baseTime - 142_000).toISOString(),
                text: '- 支付回调 502：18 次\n- 队列积压：420 条\n\n```sh\nnpm test\n```',
              },
            ],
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

        if (path === '/api/projects/save' && req.method === 'POST') {
          const body = await readJson(req);
          if (body.id) {
            const p = state.projects.find((x) => x.id === body.id);
            if (!p) return sendJson(res, { error: '项目不存在' }, 400);
            if (typeof body.name === 'string') p.name = body.name;
            if (typeof body.description === 'string') p.description = body.description;
            if (typeof body.prompt === 'string') p.prompt = body.prompt;
            if (Array.isArray(body.repos)) p.repos = body.repos;
            if (Array.isArray(body.skills)) p.skills = body.skills;
            if (Array.isArray(body.knowledgeBases)) p.knowledgeBases = body.knowledgeBases;
            if (body.workMode) p.workMode = body.workMode;
            return sendJson(res, { id: p.id });
          }
          const id = `p-${state.projects.length + 1}`;
          state.projects.push({
            id,
            name: body.name || 'new-project',
            description: body.description || '',
            prompt: body.prompt || '',
            repos: Array.isArray(body.repos) ? body.repos : [],
            skills: Array.isArray(body.skills) ? body.skills : [],
            knowledgeBases: Array.isArray(body.knowledgeBases) ? body.knowledgeBases : [],
            workMode: body.workMode || 'isolated',
            adopted: false,
          });
          return sendJson(res, { id });
        }

        if (path === '/api/knowledge/bases' && req.method === 'GET') {
          if (previewMode.empty) return sendJson(res, { bases: [] });
          return sendJson(res, { bases: kb.bases.map(summarizeBase) });
        }

        if (path === '/api/knowledge/bases/save' && req.method === 'POST') {
          const body = await readJson(req);
          const name = String(body.name || '').trim();
          const oldName = typeof body.oldName === 'string' ? body.oldName.trim() : '';
          if (!name) return sendJson(res, { error: '名称不能为空' }, 400);
          if (oldName) {
            const existing = kb.bases.find((b) => b.name === oldName);
            if (!existing) return sendJson(res, { error: `知识库「${oldName}」不存在` }, 404);
            if (name !== oldName && kb.bases.some((b) => b.name === name)) {
              return sendJson(res, { error: `知识库「${name}」已存在` }, 400);
            }
            existing.name = name;
            existing.description = String(body.description || '');
            existing.shared = Boolean(body.shared);
            if (name !== oldName) {
              for (const entry of kb.entries) {
                if (entry.base === oldName) entry.base = name;
              }
              for (const project of state.projects) {
                if (Array.isArray(project.knowledgeBases)) {
                  project.knowledgeBases = project.knowledgeBases.map((b) => (b === oldName ? name : b));
                }
              }
            }
            return sendJson(res, { base: summarizeBase(existing) });
          }
          if (kb.bases.some((b) => b.name === name)) {
            return sendJson(res, { error: `知识库「${name}」已存在` }, 400);
          }
          const created = {
            name,
            description: String(body.description || ''),
            shared: Boolean(body.shared),
            createdAt: Date.now(),
          };
          kb.bases.push(created);
          return sendJson(res, { base: summarizeBase(created) });
        }

        if (path === '/api/knowledge/bases/remove' && req.method === 'POST') {
          const body = await readJson(req);
          const name = String(body.name || '');
          const attached = state.projects.find((p) => (p.knowledgeBases || []).includes(name));
          if (attached) {
            return sendJson(res, { error: `请先从项目「${attached.name}」移除这个知识库` }, 400);
          }
          const index = kb.bases.findIndex((b) => b.name === name);
          if (index === -1) return sendJson(res, { error: `知识库「${name}」不存在` }, 404);
          kb.bases.splice(index, 1);
          const removedIds = new Set(kb.entries.filter((e) => e.base === name).map((e) => e.id));
          kb.entries = kb.entries.filter((e) => e.base !== name);
          kb.revisions = kb.revisions.filter((r) => !removedIds.has(r.entryId));
          return sendJson(res, { ok: true });
        }

        if (path === '/api/knowledge/entries' && req.method === 'GET') {
          if (previewMode.empty) return sendJson(res, { entries: [], total: 0 });
          const base = url.searchParams.get('base') || '';
          const kind = url.searchParams.get('kind') || '';
          const status = url.searchParams.get('status') || '';
          const query = (url.searchParams.get('query') || '').trim().toLowerCase();
          const limit = Number(url.searchParams.get('limit') || '200');
          const matched = kb.entries
            .filter((e) => !base || e.base === base)
            .filter((e) => !kind || e.kind === kind)
            .filter((e) => !status || e.status === status)
            .filter(
              (e) =>
                !query ||
                e.title.toLowerCase().includes(query) ||
                e.summary.toLowerCase().includes(query) ||
                e.body.toLowerCase().includes(query),
            )
            .sort((a, b) => b.updatedAt - a.updatedAt);
          return sendJson(res, {
            entries: matched.slice(0, limit).map(summarizeEntry),
            total: matched.length,
          });
        }

        if (path === '/api/knowledge/entries/read' && req.method === 'GET') {
          const id = url.searchParams.get('id') || '';
          const entry = kb.entries.find((e) => e.id === id);
          if (!entry) return sendJson(res, { error: '条目不存在' }, 404);
          const revisions = kb.revisions.filter((r) => r.entryId === id).sort((a, b) => b.at - a.at);
          return sendJson(res, { entry, revisions });
        }

        if (path === '/api/knowledge/revisions' && req.method === 'GET') {
          const entryId = url.searchParams.get('entryId') || '';
          const revisions = kb.revisions.filter((r) => !entryId || r.entryId === entryId).sort((a, b) => b.at - a.at);
          return sendJson(res, { revisions });
        }

        if (path === '/api/knowledge/entries/save' && req.method === 'POST') {
          const body = await readJson(req);
          const now = Date.now();
          if (body.id) {
            const existing = kb.entries.find((e) => e.id === body.id);
            if (!existing) return sendJson(res, { error: '条目不存在' }, 404);
            const diff = {};
            for (const field of ['base', 'title', 'summary', 'body', 'kind', 'confidence']) {
              if (body[field] !== undefined && body[field] !== existing[field]) {
                diff[field] = [existing[field], body[field]];
                existing[field] = body[field];
              }
            }
            existing.updatedAt = now;
            existing.updatedBy = { kind: 'owner' };
            if (Object.keys(diff).length > 0) {
              kb.revisions.push({
                id: `rev-${kb.revisions.length + 1}`,
                entryId: existing.id,
                at: now,
                actor: { kind: 'owner' },
                action: 'update',
                diff,
              });
            }
            return sendJson(res, { entry: existing });
          }
          const created = {
            id: `kb-${kb.entries.length + 1}`,
            base: body.base || kb.bases[0]?.name || 'aurora-eng',
            title: String(body.title || '').trim(),
            summary: String(body.summary || '').trim(),
            body: String(body.body || ''),
            kind: body.kind || 'fact',
            status: 'active',
            confidence: body.confidence || 'confirmed',
            sources: [],
            createdAt: now,
            updatedAt: now,
            createdBy: { kind: 'owner' },
            updatedBy: { kind: 'owner' },
          };
          kb.entries.unshift(created);
          kb.revisions.push({
            id: `rev-${kb.revisions.length + 1}`,
            entryId: created.id,
            at: now,
            actor: { kind: 'owner' },
            action: 'create',
            diff: { title: [null, created.title] },
          });
          return sendJson(res, { entry: created });
        }

        if (path === '/api/knowledge/entries/supersede' && req.method === 'POST') {
          const body = await readJson(req);
          const existing = kb.entries.find((e) => e.id === body.id);
          if (!existing) return sendJson(res, { error: '条目不存在' }, 404);
          const now = Date.now();
          existing.status = 'superseded';
          existing.supersededReason = String(body.reason || '').trim();
          if (body.supersededBy) existing.supersededBy = body.supersededBy;
          existing.updatedAt = now;
          existing.updatedBy = { kind: 'owner' };
          kb.revisions.push({
            id: `rev-${kb.revisions.length + 1}`,
            entryId: existing.id,
            at: now,
            actor: { kind: 'owner' },
            action: 'supersede',
            diff: {
              status: ['active', 'superseded'],
              ...(body.supersededBy ? { supersededBy: [null, body.supersededBy] } : {}),
            },
            note: existing.supersededReason,
          });
          return sendJson(res, { entry: existing });
        }

        if (path === '/api/knowledge/entries/remove' && req.method === 'POST') {
          const body = await readJson(req);
          kb.entries = kb.entries.filter((e) => e.id !== body.id);
          kb.revisions = kb.revisions.filter((r) => r.entryId !== body.id);
          return sendJson(res, { ok: true });
        }

        if (path === '/api/bindings/save' && req.method === 'POST') {
          const body = await readJson(req);
          const binding = state.bindings.find((b) => b.id === body.id);
          if (!binding) return sendJson(res, { error: '会话绑定不存在' }, 404);
          if (Object.hasOwn(body, 'defaultProjectId')) binding.defaultProjectId = body.defaultProjectId || undefined;
          if (Object.hasOwn(body, 'agentConfigId')) binding.agentConfigId = body.agentConfigId || undefined;
          if (Object.hasOwn(body, 'requireMention')) binding.requireMention = Boolean(body.requireMention);
          if (Object.hasOwn(body, 'access'))
            binding.access = body.access === 'members' || body.access === 'replies' ? body.access : undefined;
          if (Object.hasOwn(body, 'resident')) binding.resident = body.resident || undefined;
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
