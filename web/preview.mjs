// Dev-only fake API middleware for previewing the console without running the real server or connecting to Feishu.
// Loaded only by Vite's dev server in `--mode preview`; never imported by web/src or included in `npm run build`.

import QRCode from 'qrcode';
import { isWorking } from '../tasks/graph.ts';

const demoQrPromise = QRCode.toDataURL('https://open.example.test/feishu/confirm?demo=1', {
  margin: 1,
  width: 220,
});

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
    permissionGrant: {
      id: 'grant-demo-submitted',
      appId: 'app-5',
      key: 'bot',
      status: 'submitted',
      message: '权限申请已提交，尚未全部开通。请在飞书查看审批进度。',
    },
    ownerLoginFlow: null,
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
        ownerLogin: {
          name: '林雾',
          authorizedAt: baseTime - 86_400_000,
          expiresAt: baseTime + 7_200_000,
          valid: true,
          missing: [],
        },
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
        verifiedAt: baseTime - 86_400_000,
        allowedUsers: ['ou_demo_owner_01'],
        ownerLogin: {
          name: '陈北',
          authorizedAt: baseTime - 10 * 86_400_000,
          expiresAt: baseTime - 3_600_000,
          valid: false,
          missing: [],
          reason: '飞书登录已失效，请重新授权。',
        },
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
      {
        id: 'app-5',
        name: '审批流程演示应用',
        appId: 'cli_a1b2c3d4e505',
        domain: 'feishu',
        enabled: true,
        connection: 'connected',
        verifiedAt: baseTime - 3_600_000,
        allowedUsers: ['ou_demo_owner_01'],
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
        status: 'working',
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
        id: 't-g-console-layout',
        bindingId: 'b-1',
        appId: 'app-1',
        chatId: 'oc_demo_group_001',
        rootId: 'om_demo_06',
        machineId: 'm-1',
        agent: 'w1:p4',
        agentName: 'feishu-layout',
        title: '实现纯函数树布局',
        state: 'ready',
        status: 'working',
        error: '',
        createdAt: baseTime - 3 * 86_400_000,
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
        status: 'idle',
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
        status: 'waiting',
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

function createPreviewGraph() {
  const now = Date.now();
  const M = 60_000;
  const H = 3_600_000;
  const D = 86_400_000;

  const nodes = [];
  const edges = [];

  const addNode = (node) => {
    nodes.push(node);
    return node.key;
  };
  const addEdge = (from, to, kind, tree = true) => {
    edges.push({ from, to, kind, tree });
  };

  // --- Resident Agent root (always in list, kind label "常驻", never has descendants) ---
  addNode({
    key: 'topic:t-g-resident',
    kind: 'topic',
    id: 't-g-resident',
    title: '日常协作常驻助手',
    bindingId: 'b-2',
    state: 'ready',
    status: 'idle',
    resident: true,
    createdAt: now - 30 * D,
    activeAt: now - 5 * M,
    live: true,
  });

  // --- Tree 1 (4 levels deep, 14 nodes): 管理台会话关系图 (only opened/asked/delegated/continued) ---
  const cRoot = addNode({
    key: 'topic:t-g-console-root',
    kind: 'topic',
    id: 't-g-console-root',
    title: '规划管理台会话关系图方案',
    bindingId: 'b-1',
    state: 'ready',
    status: 'working',
    outcome: 'open',
    origin: 'message',
    createdAt: now - 5 * D,
    activeAt: now - 8 * M,
    live: true,
  });
  const cSpec = addNode({
    key: 'topic:t-g-console-spec',
    kind: 'topic',
    id: 't-g-console-spec',
    title: '定义根列表与树接口类型',
    bindingId: 'b-1',
    state: 'closed',
    outcome: 'achieved',
    origin: 'agent',
    createdAt: now - 4.5 * D,
    activeAt: now - 2.8 * D,
  });
  const cLayout = addNode({
    key: 'topic:t-g-console-layout',
    kind: 'topic',
    id: 't-g-console-layout',
    title: '实现纯函数树布局',
    bindingId: 'b-1',
    state: 'ready',
    status: 'working',
    outcome: 'open',
    origin: 'agent',
    createdAt: now - 3.8 * D,
    activeAt: now - 14 * M,
    live: true,
  });
  const cUi = addNode({
    key: 'topic:t-g-console-ui',
    kind: 'topic',
    id: 't-g-console-ui',
    title: '会话页根列表与关系图切换',
    bindingId: 'b-1',
    state: 'ready',
    status: 'working',
    outcome: 'open',
    origin: 'agent',
    createdAt: now - 3.1 * D,
    activeAt: now - 10 * M,
    live: true,
  });
  const cUiCont = addNode({
    key: 'topic:t-g-console-cont',
    kind: 'topic',
    id: 't-g-console-cont',
    title: '接管既有列表筛选逻辑',
    bindingId: 'b-3',
    state: 'closed',
    outcome: 'achieved',
    origin: 'adopted',
    createdAt: now - 2.9 * D,
    activeAt: now - 1.5 * D,
  });
  addEdge(cRoot, cSpec, 'opened', true);
  addEdge(cRoot, cLayout, 'opened', true);
  addEdge(cRoot, cUi, 'opened', true);
  addEdge(cUi, cUiCont, 'continued', true);

  addEdge(
    cSpec,
    addNode({
      key: 'ask:ask-g-c1',
      kind: 'ask',
      id: 'ask-g-c1',
      title: '评审接口字段与边界错误码',
      bindingId: 'b-2',
      state: 'closed',
      outcome: 'achieved',
      createdAt: now - 4.2 * D,
      activeAt: now - 3.5 * D,
    }),
    'asked',
    true,
  );

  const cLayoutSub = addNode({
    key: 'topic:t-g-console-zoom',
    kind: 'topic',
    id: 't-g-console-zoom',
    title: '调整缩放分级与 100% 默认视图',
    bindingId: 'b-1',
    state: 'ready',
    status: 'idle',
    outcome: 'open',
    origin: 'agent',
    createdAt: now - 2.5 * D,
    activeAt: now - 45 * M,
    live: true,
  });
  const cLayoutBench = addNode({
    key: 'ask:ask-g-c2',
    kind: 'ask',
    id: 'ask-g-c2',
    title: '压测 300 节点零重叠布局',
    bindingId: 'b-2',
    state: 'open',
    status: 'working',
    delegated: true,
    createdAt: now - 2 * D,
    activeAt: now - 22 * M,
    live: true,
  });
  addEdge(cLayout, cLayoutSub, 'opened', true);
  addEdge(cLayout, cLayoutBench, 'delegated', true);

  addEdge(
    cLayoutSub,
    addNode({
      key: 'ask:ask-g-c3',
      kind: 'ask',
      id: 'ask-g-c3',
      title: '核对暗色与亮色主题对比度',
      bindingId: 'b-2',
      state: 'closed',
      outcome: 'achieved',
      createdAt: now - 1.8 * D,
      activeAt: now - 12 * H,
    }),
    'asked',
    true,
  );
  addEdge(
    cLayoutSub,
    addNode({
      key: 'ask:ask-g-c4',
      kind: 'ask',
      id: 'ask-g-c4',
      title: '验证滚轮缩放中心点偏移',
      bindingId: 'b-2',
      state: 'open',
      status: 'working',
      createdAt: now - 1.2 * D,
      activeAt: now - 18 * M,
      live: true,
    }),
    'asked',
    true,
  );

  const cUiA11y = addNode({
    key: 'ask:ask-g-c5',
    kind: 'ask',
    id: 'ask-g-c5',
    title: '补齐键盘聚焦与读屏标签',
    bindingId: 'b-2',
    state: 'open',
    status: 'working',
    delegated: true,
    createdAt: now - 1.5 * D,
    activeAt: now - 30 * M,
    live: true,
  });
  const cUiCsp = addNode({
    key: 'ask:ask-g-c6',
    kind: 'ask',
    id: 'ask-g-c6',
    title: '检查 CSP 无内联样式表约束',
    bindingId: 'b-2',
    state: 'closed',
    outcome: 'achieved',
    createdAt: now - 2.1 * D,
    activeAt: now - 16 * H,
  });
  const cUiReg = addNode({
    key: 'ask:ask-g-c7',
    kind: 'ask',
    id: 'ask-g-c7',
    title: '回归列表筛选与详情单测',
    bindingId: 'b-2',
    state: 'closed',
    outcome: 'achieved',
    createdAt: now - 1 * D,
    activeAt: now - 2 * H,
  });
  addEdge(cUi, cUiCsp, 'asked', true);
  addEdge(cUi, cUiA11y, 'delegated', true);
  addEdge(cUiA11y, cUiReg, 'asked', true);

  // --- Tree 2 (Largest tree: ~50 nodes, with one hub node having 37 direct children) ---
  const hubKey = addNode({
    key: 'topic:t-g-stability-hub',
    kind: 'topic',
    id: 't-g-stability-hub',
    title: '季度稳定性专项巡检总控',
    bindingId: 'b-1',
    state: 'ready',
    status: 'working',
    outcome: 'open',
    origin: 'message',
    createdAt: now - 10 * D,
    activeAt: now - 12 * M,
    live: true,
  });
  const stabilityModules = [
    '订单中心连接池上限核查',
    '支付回调幂等键审计',
    '库存扣减死锁重试检查',
    '消息队列积压告警阈值复核',
    '对象存储超时熔断配置',
    '边缘节点证书自动续期检查',
    '网关限流规则灰度验证',
    '日志采集磁盘水位保护',
    '核心接口降级开关演练',
    '只读副本切换延迟核查',
    '定时任务幂等锁过期时间审计',
    '搜索索引热重建内存峰值检查',
    '通知中心弱网重试退避策略',
    '用户会话存储分片均衡检查',
    '报表导出大查询超时隔离',
    '文件上传断点续传校验',
    '第三方 Webhook 失败队列清理',
    '配置中心推送回滚演练',
    '灰度分流规则冲突检查',
    '指标上报批量压缩率评估',
    '慢 SQL 自动拦截白名单复核',
    '跨机房专线抖动容灾演练',
    '缓存雪崩随机过期时间检查',
    '工作流引擎卡死任务自愈',
    '后台异步队列优先级隔离',
    '账单对账任务断点恢复验证',
    '权限缓存一致性刷新检查',
    '国际区路由健康探测优化',
    '容器探针超时参数统一',
    '核心库主从延迟监控补齐',
    '链路追踪采样率动态调整',
    '静态资源 CDN 回源兜底验证',
    '审批流超时提醒补偿机制',
    '告警静默规则冲突审计',
    '冷热数据归档切换演练',
    '内部 RPC 超时传递链核查',
    '多活机房流量回切预案验证',
  ];
  // Most sessions under the hub are not over, but their agents exited days ago; the last ones have the other states.
  const hubStatuses = new Map([
    [28, 'idle'],
    [29, 'idle'],
    [30, 'idle'],
    [32, 'stuck'],
    [33, 'waiting'],
    [34, 'starting'],
    [35, 'working'],
    [36, 'working'],
  ]);
  const hubChildKeys = [];
  stabilityModules.forEach((title, idx) => {
    const isTopic = idx % 3 === 0;
    const isDelegated = !isTopic && idx % 4 === 1;
    const id = isTopic ? `t-g-stab-${idx + 1}` : `ask-g-stab-${idx + 1}`;
    const key = isTopic ? `topic:${id}` : `ask:${id}`;
    const isFailed = idx === 31;
    const isLive = idx >= 8 && !isFailed;
    const status = hubStatuses.get(idx) ?? 'suspended';
    // Its agent reported that it could not do what it was asked, and its session goes on.
    const isDropped = idx === 13;
    const cAgo = (8 - idx * 0.19) * D;
    const aAgo = isLive && status !== 'suspended' ? (stabilityModules.length - idx) * 16 * M : (7.5 - idx * 0.18) * D;
    addNode({
      key,
      kind: isTopic ? 'topic' : 'ask',
      id,
      title,
      bindingId: isTopic ? 'b-1' : 'b-2',
      state: isFailed ? 'failed' : isLive ? (isTopic ? 'ready' : 'open') : 'closed',
      ...(isLive ? { status, live: true } : {}),
      outcome: isFailed || isDropped ? 'dropped' : isLive ? (isTopic ? 'open' : undefined) : 'achieved',
      ...(isTopic ? { origin: 'agent' } : {}),
      ...(isDelegated ? { delegated: true } : {}),
      createdAt: now - cAgo,
      activeAt: now - aAgo,
    });
    addEdge(hubKey, key, isTopic ? 'opened' : isDelegated ? 'delegated' : 'asked', true);
    hubChildKeys.push(key);
  });
  // Add 12 grandchildren under the latest children so total nodes in this tree = 1 + 37 + 12 = 50.
  for (let g = 0; g < 12; g += 1) {
    const parent = hubChildKeys[hubChildKeys.length - 1 - (g % 4)];
    const gId = `ask-g-stab-sub-${g + 1}`;
    addEdge(
      parent,
      addNode({
        key: `ask:${gId}`,
        kind: 'ask',
        id: gId,
        title: `专项子项验证与回归 #${g + 1}`,
        bindingId: 'b-2',
        state: g < 2 ? 'open' : 'closed',
        ...(g < 2 ? { status: 'working', live: true } : { outcome: 'achieved' }),
        createdAt: now - (2 - g * 0.1) * D,
        activeAt: now - (g < 2 ? (g + 1) * 20 * M : (1.5 - g * 0.08) * D),
      }),
      g % 3 === 0 ? 'delegated' : 'asked',
      true,
    );
  }

  // --- Tree 3 (Automation task root with daily spawned topics) ---
  const autoRoot = addNode({
    key: 'schedule:s-g-daily-probe',
    kind: 'schedule',
    id: 's-g-daily-probe',
    title: '每日核心接口延迟与错误率巡检',
    bindingId: 'b-3',
    state: 'active',
    outcome: 'done',
    phrase: '每天 08:30',
    createdAt: now - 14 * D,
    activeAt: now - 25 * M,
  });
  const dailyRuns = [
    ['t-g-probe-1', '12-18 华北节点超时波动排查', 'closed', undefined, 'achieved', false, 5 * D, 4.6 * D],
    ['t-g-probe-2', '12-19 支付网关 502 尖刺定位', 'closed', undefined, 'achieved', false, 4 * D, 3.7 * D],
    ['t-g-probe-3', '12-20 搜索索引重建慢查询分析', 'closed', undefined, 'achieved', false, 3 * D, 2.5 * D],
    ['t-g-probe-4', '12-21 夜间缓存命中率下降复盘', 'closed', undefined, 'achieved', false, 2 * D, 1.8 * D],
    ['t-g-probe-5', '12-22 跨区回调延迟升高排查', 'closed', undefined, 'achieved', false, 1 * D, 14 * H],
    ['t-g-probe-6', '12-23 早高峰鉴权接口毛刺跟进', 'ready', 'working', 'open', true, 4 * H, 25 * M],
  ];
  let latestProbeKey = '';
  for (const [id, title, state, status, outcome, live, cAgo, aAgo] of dailyRuns) {
    const k = addNode({
      key: `topic:${id}`,
      kind: 'topic',
      id,
      title,
      bindingId: 'b-3',
      state,
      ...(status ? { status } : {}),
      outcome,
      origin: 'schedule',
      createdAt: now - cAgo,
      activeAt: now - aAgo,
      ...(live ? { live: true } : {}),
    });
    addEdge(autoRoot, k, 'continued', true);
    latestProbeKey = k;
  }
  addEdge(
    latestProbeKey,
    addNode({
      key: 'ask:ask-g-probe-1',
      kind: 'ask',
      id: 'ask-g-probe-1',
      title: '比对近 3 天鉴权 P99 分布',
      bindingId: 'b-2',
      state: 'open',
      status: 'working',
      createdAt: now - 2 * H,
      activeAt: now - 20 * M,
      live: true,
    }),
    'asked',
    true,
  );

  // --- Tree 4 (Gateway auth 401 investigation, linked to t-1) ---
  const aRoot = addNode({
    key: 'topic:t-1',
    kind: 'topic',
    id: 't-1',
    title: '排查登录态刷新偶发 401 问题',
    bindingId: 'b-1',
    state: 'ready',
    status: 'working',
    outcome: 'open',
    origin: 'message',
    createdAt: now - 5.5 * D,
    activeAt: now - 18 * M,
    live: true,
  });
  const authSubs = [
    ['t-g-auth-queue', '串行化令牌刷新并发队列', 'ready', 'working', 'open', true, 4.8 * D, 55 * M],
    ['t-g-auth-reg', '补齐网关 401 回归用例', 'closed', undefined, 'achieved', false, 4.2 * D, 2.1 * D],
    ['t-g-auth-old', '验证旧版本客户端刷新兼容', 'failed', undefined, 'dropped', false, 2.9 * D, 1.2 * D],
    ['t-g-auth-canary', '灰度放量与错误率指标观察', 'ready', 'idle', 'open', true, 1.6 * D, 2.5 * H],
  ];
  for (const [id, title, state, status, outcome, live, cAgo, aAgo] of authSubs) {
    const k = addNode({
      key: `topic:${id}`,
      kind: 'topic',
      id,
      title,
      bindingId: 'b-1',
      state,
      ...(status ? { status } : {}),
      outcome,
      origin: 'agent',
      createdAt: now - cAgo,
      activeAt: now - aAgo,
      ...(live ? { live: true } : {}),
    });
    addEdge(aRoot, k, 'opened', true);
  }

  // --- 18 more roots with descendants (total ~22 roots with descendants) ---
  const treeTemplates = [
    [
      'b-1',
      '排查检索服务 P99 延迟抖动',
      ['优化热点词条二级缓存策略', '重平衡高负载索引分片路由', '对比 LRU 与 LFU 命中率'],
      true,
      0,
    ],
    [
      'b-3',
      '重构多区域发布打包与回滚流程',
      ['统一构建产物校验和清单', '实现一键回滚前状态备份', '补充灰度后自动冒烟验证'],
      true,
      1,
    ],
    ['b-1', '设计知识库按项目自动预载', ['限制预载提示词字节预算', '优化关键词与标签混合排序'], true, 2],
    ['b-1', '排查前端打包产物 sourcemap 泄漏', ['核查构建配置与环境变量', '验证线上静态资源响应头'], false, 3],
    ['b-2', '整理本周研发例会技术议题', ['汇总各模块阻塞项与风险', '核对下周发布窗口排期'], true, 4],
    ['b-3', '优化值班告警聚合与静默规则', ['统计近一周重复告警分布', '调整夜间低优先级通知策略'], false, 5],
    ['b-4', '排查国际区登录回调偶发超时', ['比对边缘节点 DNS 解析耗时', '验证备用线路自动切换'], true, 6],
    ['b-2', '评估新版 TypeScript 升级影响', ['统计不兼容类型报错清单', '验证构建耗时与内存占用'], false, 7],
    ['b-4', '核查海外站静态资源缓存命中率', ['分析边缘回源日志分布', '验证缓存键归一化规则'], false, 8],
    ['b-1', '重构异步任务重试退避策略', ['梳理幂等键冲突场景', '补充死信队列告警'], true, 9],
    ['b-2', '梳理多区域灾备演练手册', ['核对主从切换 RTO 目标', '整理演练回滚检查项'], false, 10],
    ['b-3', '优化镜像构建层缓存命中率', ['拆分基础依赖安装层', '清理冗余构建产物'], false, 11],
    ['b-1', '排查大文件导出内存峰值', ['改为流式分批写入', '补充压测基准用例'], true, 12],
    ['b-4', '统一海外站点多语言日期格式', ['梳理各区域时区配置', '回归报表展示用例'], false, 13],
    ['b-2', '评估日志检索冷热分层存储', ['估算 30 天冷存成本', '验证历史查询延迟'], false, 14],
    ['b-1', '修复长连接重连状态机竞态', ['补充断网重连单测', '核查心跳超时参数'], true, 15],
    ['b-3', '规范灰度发布前自动冒烟检查', ['汇总核心业务探针接口', '接入发布阻断钩子'], false, 16],
    ['b-1', '优化管理台表格与详情加载耗时', ['合并重复状态轮询请求', '验证弱网下骨架屏展示'], true, 17],
  ];
  const treeStatuses = ['working', 'suspended', 'idle', 'waiting'];
  treeTemplates.forEach(([bid, rootTitle, childTitles, live, idx]) => {
    const rId = `t-g-tree-${idx + 1}`;
    const aAgo = live ? (35 + idx * 14) * M : (1.2 + idx * 0.4) * D;
    const cAgo = aAgo + 2 * D;
    const rKey = addNode({
      key: `topic:${rId}`,
      kind: 'topic',
      id: rId,
      title: rootTitle,
      bindingId: bid,
      state: live ? 'ready' : 'closed',
      ...(live ? { status: treeStatuses[idx % treeStatuses.length], live: true } : {}),
      outcome: live ? 'open' : 'achieved',
      origin: 'message',
      createdAt: now - cAgo,
      activeAt: now - aAgo,
    });
    childTitles.forEach((cTitle, ci) => {
      const aId = `ask-g-tree-${idx + 1}-${ci + 1}`;
      const childLive = live && ci === 0 && idx % 3 !== 2;
      addEdge(
        rKey,
        addNode({
          key: `ask:${aId}`,
          kind: 'ask',
          id: aId,
          title: cTitle,
          bindingId: 'b-2',
          state: childLive ? 'open' : 'closed',
          ...(childLive ? { status: idx % 2 === 0 ? 'working' : 'suspended', live: true } : { outcome: 'achieved' }),
          ...(ci === 1 ? { delegated: true } : {}),
          createdAt: now - (cAgo - (ci + 1) * 3 * H),
          activeAt: now - (childLive ? aAgo : aAgo + (ci + 1) * H),
        }),
        ci === 1 ? 'delegated' : 'asked',
        true,
      );
    });
  });

  // --- Standalone automation task roots (5) ---
  const soloSchedules = [
    ['s-g-duty-brief', 'b-3', '每日早间值班简报汇总', '每天 08:30', 'active', 'done', false, 20 * D, 6 * H],
    ['s-g-eu-health', 'b-4', '海外节点健康状态巡检', '每 30 分钟', 'active', 'done', false, 18 * D, 22 * M],
    ['s-g-cost-report', 'b-3', '每周资源水位与成本周报', '每周五 17:00', 'paused', 'skipped', false, 15 * D, 3 * D],
    ['s-g-cert-audit', 'b-3', '每周证书有效期巡检', '每周一 09:00', 'active', 'failed', false, 22 * D, 2 * D],
    ['s-g-dep-scan', 'b-1', '每日依赖安全漏洞扫描', '每天 07:00', 'active', 'running', true, 16 * D, 11 * M],
  ];
  for (const [id, bid, title, phrase, state, outcome, live, cAgo, aAgo] of soloSchedules) {
    addNode({
      key: `schedule:${id}`,
      kind: 'schedule',
      id,
      title,
      bindingId: bid,
      state,
      outcome,
      phrase,
      createdAt: now - cAgo,
      activeAt: now - aAgo,
      ...(live ? { live: true } : {}),
    });
  }

  // --- ~272 standalone topic & ask roots -> total ~300 roots ---
  const soloTopicsSeed = [
    ['b-1', '修复深色模式下代码块边框对比度', 'message'],
    ['b-1', '补齐 webhook 签名校验单测', 'message'],
    ['b-2', '整理季度架构评审会议纪要', 'message'],
    ['b-3', '排查凌晨定时归档偶发超时', 'message'],
    ['b-4', '排查欧洲区静态资源加载慢', 'message'],
    ['b-1', '排查导出 CSV 中文乱码问题', 'message'],
    ['b-1', '优化长列表虚拟滚动抖动', 'message'],
    ['b-1', '更新本地开发容器基础镜像', 'message'],
    ['b-1', '排查单测偶发端口冲突', 'message'],
    ['b-1', '清理废弃的旧版统计埋点', 'message'],
    ['b-1', '修复日期选择器时区偏移', 'message'],
    ['b-1', '核对接口限流错误提示文案', 'message'],
    ['b-2', '核对下季度容量规划草案', 'message'],
    ['b-2', '梳理新成员开发环境搭建步骤', 'message'],
    ['b-2', '检查常用脚本权限与过期密钥', 'message'],
    ['b-2', '整理数据库索引优化建议清单', 'message'],
    ['b-2', '汇总接口响应耗时周趋势', 'api'],
    ['b-2', '核对灰度发布审批流程说明', 'message'],
    ['b-3', '调整构建缓存清理保留天数', 'message'],
    ['b-3', '核对值班交接清单自动生成', 'message'],
    ['b-3', '修复告警卡片链接跳转路径', 'message'],
    ['b-4', '修复多语言日期格式不一致', 'message'],
    ['b-4', '核对国际区邮件发送限额', 'message'],
    ['b-4', '检查海外短信通道回执延迟', 'api'],
  ];
  const modules = ['订单', '支付', '网关', '检索', '通知', '日志', '配置', '报表', '鉴权', '调度', '缓存', '存储'];
  const actions = [
    '排查偶发超时问题',
    '核对监控告警阈值',
    '补充边界场景单测',
    '清理历史兼容逻辑',
    '优化批处理内存占用',
    '复核接口错误码文案',
    '检查重试幂等保护',
    '更新运维排障文档',
  ];
  const bindingsCycle = ['b-1', 'b-2', 'b-3', 'b-4'];

  // The first roots have one state each; undefined is a session that the session layer does not know.
  const soloStatuses = ['working', 'idle', 'suspended', undefined, 'waiting', 'stuck', 'starting', undefined];
  const soloStates = new Map([
    [3, 'failed'],
    [8, 'starting'],
    [9, 'choosing'],
    [14, 'failed'],
  ]);

  for (let i = 0; i < 272; i += 1) {
    const seed = soloTopicsSeed[i];
    const bid = seed ? seed[0] : bindingsCycle[i % bindingsCycle.length];
    const title = seed
      ? seed[1]
      : `${modules[i % modules.length]}服务${actions[Math.floor(i / modules.length) % actions.length]} #${i - soloTopicsSeed.length + 1}`;
    const origin = seed ? seed[2] : i % 7 === 0 ? 'api' : i % 11 === 0 ? 'adopted' : 'message';
    const isAsk = i >= 24 && i % 19 === 0;
    const isLive = i < 12;
    const special = soloStates.get(i);
    const isFailed = special === 'failed';
    const status = special ? undefined : soloStatuses[i % soloStatuses.length];
    const aAgo = isLive ? (28 + i * 17) * M : (6 + i * 2.1) * H;
    const id = isAsk ? `ask-g-solo-${i + 1}` : `t-g-solo-${i + 1}`;
    addNode({
      key: isAsk ? `ask:${id}` : `topic:${id}`,
      kind: isAsk ? 'ask' : 'topic',
      id,
      title,
      bindingId: isAsk ? 'b-2' : bid,
      state: special ?? (isLive ? (isAsk ? 'open' : 'ready') : 'closed'),
      ...(isLive || (isFailed && !isAsk) ? { ...(status && { status }), live: true } : {}),
      outcome: isFailed ? 'dropped' : isLive ? (isAsk ? undefined : 'open') : 'achieved',
      ...(isAsk ? {} : { origin }),
      createdAt: now - aAgo - 4 * H,
      activeAt: now - aAgo,
    });
  }

  const byKey = new Map(nodes.map((n) => [n.key, n]));
  const treeChildren = new Map();
  const treeParent = new Map();
  const hasTreeParent = new Set();
  for (const e of edges) {
    if (!e.tree || hasTreeParent.has(e.to)) continue;
    hasTreeParent.add(e.to);
    treeParent.set(e.to, e.from);
    const list = treeChildren.get(e.from) || [];
    list.push(e.to);
    treeChildren.set(e.from, list);
  }

  const collectSubtree = (rootKey) => {
    const keys = [];
    const seen = new Set();
    const queue = [rootKey];
    while (queue.length > 0) {
      const k = queue.shift();
      if (seen.has(k) || !byKey.has(k)) continue;
      seen.add(k);
      keys.push(k);
      for (const child of treeChildren.get(k) || []) {
        if (!seen.has(child)) queue.push(child);
      }
    }
    return keys.map((k) => byKey.get(k));
  };

  const getRoots = () => {
    const roots = [];
    for (const node of nodes) {
      if (hasTreeParent.has(node.key)) continue;
      if (node.resident) {
        roots.push({
          node,
          descendants: 0,
          unfinishedDescendants: 0,
          workingDescendants: 0,
          lastActiveAt: node.activeAt,
          bindingIds: [node.bindingId],
        });
        continue;
      }
      const sub = collectSubtree(node.key);
      const descendants = sub.length - 1;
      const unfinishedDescendants = sub.slice(1).filter((n) => Boolean(n.live)).length;
      const workingDescendants = sub.slice(1).filter(isWorking).length;
      const lastActiveAt = Math.max(...sub.map((n) => n.activeAt));
      const bindingSet = new Set();
      if (node.bindingId) bindingSet.add(node.bindingId);
      for (const n of sub.slice(1)) {
        if (n.kind === 'topic' && n.bindingId) bindingSet.add(n.bindingId);
      }
      roots.push({
        node,
        descendants,
        unfinishedDescendants,
        workingDescendants,
        lastActiveAt,
        bindingIds: [...bindingSet],
      });
    }
    roots.sort((a, b) => b.lastActiveAt - a.lastActiveAt || (a.node.key < b.node.key ? -1 : 1));
    return { roots };
  };

  const getTree = (nodeKey) => {
    if (!/^(topic|ask|schedule):.+/.test(nodeKey)) return { status: 400, body: { error: '无效的节点键' } };
    const targetNode = byKey.get(nodeKey);
    if (!targetNode) {
      return { status: 404, body: { error: '没有这个会话' } };
    }
    if (targetNode.resident) {
      return { status: 200, body: { nodes: [targetNode], edges: [], omitted: 0 } };
    }
    let rootKey = nodeKey;
    const seenAncestors = new Set([rootKey]);
    while (treeParent.has(rootKey)) {
      const parentKey = treeParent.get(rootKey);
      if (seenAncestors.has(parentKey)) break;
      seenAncestors.add(parentKey);
      rootKey = parentKey;
    }
    const rootNode = byKey.get(rootKey);
    const sub = collectSubtree(rootNode.key);
    let kept = sub;
    let omitted = 0;
    if (sub.length > 400) {
      const keptSet = new Set([rootNode.key]);
      const rest = sub.slice(1).sort((a, b) => b.activeAt - a.activeAt);
      for (const candidate of rest) {
        if (keptSet.size >= 400) break;
        if (keptSet.has(candidate.key)) continue;
        const chain = [];
        let cur = candidate.key;
        while (cur && !keptSet.has(cur)) {
          chain.push(cur);
          cur = treeParent.get(cur);
        }
        if (keptSet.size + chain.length <= 400) {
          for (const k of chain) keptSet.add(k);
        }
      }
      kept = [rootNode, ...sub.slice(1).filter((n) => keptSet.has(n.key))];
      omitted = sub.length - kept.length;
    }
    const keptSet = new Set(kept.map((n) => n.key));
    const treeEdges = edges.filter((e) => keptSet.has(e.from) && keptSet.has(e.to));
    return { status: 200, body: { nodes: kept, edges: treeEdges, omitted } };
  };

  return { nodes, getRoots, getTree };
}
function createPreviewSettings(baseTime) {
  return [
    {
      key: 'official-send',
      name: '经飞书官方接口发送',
      about:
        '打开时，在卡片或网页上确认过的消息经飞书官方接口以本人身份发送，飞书会标明由哪个应用发送；应用没有登录时仍走所有者通道。关闭后，所有消息都走所有者通道，和没有登录时一样。',
      values: [
        { value: 'on', label: '打开' },
        { value: 'off', label: '关闭' },
      ],
      default: 'on',
      value: 'on',
      source: 'norn',
    },
    {
      key: 'agent-prefix',
      name: '消息开头加【Agent 消息】',
      about:
        '打开时，经所有者通道发送的消息以「【Agent 消息】」开头，收到的人能看出是 Agent 起草的；关闭后只发正文。经飞书官方接口发送的消息两种情况都不加，因为飞书已经标明由哪个应用发送。',
      values: [
        { value: 'on', label: '打开' },
        { value: 'off', label: '关闭' },
      ],
      default: 'on',
      value: 'off',
      source: 'norn',
      changed: { at: baseTime - 7_200_000, by: '单聊' },
    },
    {
      key: 'syncing',
      name: '同步日历',
      about: '打开时每小时同步一次；试运行时只写日志，不改日历；关闭后不同步。',
      values: [
        { value: 'on', label: '打开' },
        { value: 'dry-run', label: '试运行' },
        { value: 'off', label: '关闭' },
      ],
      default: 'off',
      value: 'dry-run',
      source: 'calendar',
      changed: { at: baseTime - 1_800_000, by: '管理台' },
    },
  ];
}

export function previewApiPlugin() {
  let authed = true;
  let previewMode = { empty: false, offline: false, delayMs: 0 };
  const state = createPreviewState();
  const baseTime = Date.UTC(2026, 9, 12, 2, 15, 0);
  const kb = createPreviewKnowledge(baseTime);
  const settings = createPreviewSettings(baseTime);
  const graphStore = createPreviewGraph();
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

        if (path === '/api/apps/permissions' && req.method === 'POST') {
          const body = await readJson(req);
          const app = state.apps.find((a) => a.id === body.id);
          if (!app) return sendJson(res, { error: '应用不存在' }, 400);
          const now = Date.now();
          if (app.id === 'app-1' || app.id === 'app-3') {
            return sendJson(res, {
              groups: [
                { key: 'bot', name: '收发消息', missing: [], granted: true },
                { key: 'owner', name: '以你的身份发送', missing: [], granted: true },
              ],
              checkedAt: now,
            });
          }
          if (app.id === 'app-5') {
            return sendJson(res, {
              groups: [
                {
                  key: 'bot',
                  name: '收发消息',
                  missing: [{ scope: 'im:message.group_msg.include_bot:read', identity: 'tenant' }],
                  granted: false,
                },
                { key: 'owner', name: '以你的身份发送', missing: [], granted: true },
              ],
              checkedAt: now,
            });
          }
          return sendJson(res, {
            groups: [
              {
                key: 'bot',
                name: '收发消息',
                missing: [
                  { scope: 'im:message.group_msg.include_bot:read', identity: 'tenant' },
                  { scope: 'application:app_slash_command:write', identity: 'tenant' },
                ],
                granted: false,
              },
              {
                key: 'owner',
                name: '以你的身份发送',
                missing: [
                  { scope: 'im:message.send_as_user', identity: 'user' },
                  { scope: 'im:message.group_msg:get_as_user', identity: 'user' },
                  { scope: 'im:message.p2p_msg:get_as_user', identity: 'user' },
                  { scope: 'offline_access', identity: 'user' },
                ],
                granted: false,
              },
            ],
            checkedAt: now,
          });
        }

        if (path === '/api/apps/permissions/add' && req.method === 'POST') {
          const body = await readJson(req);
          const app = state.apps.find((a) => a.id === body.id);
          if (!app) return sendJson(res, { error: '应用不存在' }, 400);
          if (app.domain.startsWith('https://')) {
            return sendJson(res, { error: '自定义域名不支持在线申请' }, 400);
          }
          const qr = await demoQrPromise;
          const flow = {
            id: `grant-${Date.now()}`,
            appId: app.id,
            key: body.key === 'owner' ? 'owner' : 'bot',
            status: 'pending',
            url: 'https://open.example.test/feishu/confirm?demo=permission',
            qr,
            expiresAt: Date.now() + 600_000,
            message: '请扫码或打开链接，确认权限申请。',
          };
          state.permissionGrant = flow;
          return sendJson(res, flow);
        }

        if (path === '/api/apps/permissions/cancel' && req.method === 'POST') {
          const body = await readJson(req);
          if (!state.permissionGrant || state.permissionGrant.id !== body.id) {
            return sendJson(res, { error: '没有正在进行的权限申请' }, 400);
          }
          state.permissionGrant = {
            ...state.permissionGrant,
            status: 'cancelled',
            url: undefined,
            qr: undefined,
            expiresAt: undefined,
            message: '已取消。',
          };
          return sendJson(res, state.permissionGrant);
        }

        if (path === '/api/apps/owner-login/start' && req.method === 'POST') {
          const body = await readJson(req);
          const app = state.apps.find((a) => a.id === body.id);
          if (!app) return sendJson(res, { error: '应用不存在' }, 400);
          if (app.domain.startsWith('https://')) {
            return sendJson(res, { error: '自定义域名不支持在线登录' }, 400);
          }
          const qr = await demoQrPromise;
          const flow = {
            id: `login-${Date.now()}`,
            appId: app.id,
            status: 'pending',
            url: 'https://open.example.test/feishu/confirm?demo=owner-login',
            qr,
            expiresAt: Date.now() + 600_000,
            message: '请扫码或打开链接，确认授权登录。',
          };
          state.ownerLoginFlow = flow;
          return sendJson(res, flow);
        }

        if (path === '/api/apps/owner-login/cancel' && req.method === 'POST') {
          const body = await readJson(req);
          if (!state.ownerLoginFlow || state.ownerLoginFlow.id !== body.id) {
            return sendJson(res, { error: '没有正在进行的登录' }, 400);
          }
          state.ownerLoginFlow = {
            ...state.ownerLoginFlow,
            status: 'cancelled',
            url: undefined,
            qr: undefined,
            expiresAt: undefined,
            message: '已取消。',
          };
          return sendJson(res, state.ownerLoginFlow);
        }

        if (path === '/api/apps/owner-login/remove' && req.method === 'POST') {
          const body = await readJson(req);
          const app = state.apps.find((a) => a.id === body.id);
          if (!app) return sendJson(res, { error: '应用不存在' }, 400);
          delete app.ownerLogin;
          if (state.ownerLoginFlow?.appId === app.id) state.ownerLoginFlow = null;
          return sendJson(res, { ok: true });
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

        if (path === '/api/graph/roots' && req.method === 'GET') {
          if (previewMode.empty) {
            return sendJson(res, { roots: [] });
          }
          return sendJson(res, graphStore.getRoots());
        }

        if (path === '/api/graph/tree' && req.method === 'GET') {
          const nodeKey = url.searchParams.get('node') || '';
          const result = graphStore.getTree(nodeKey);
          return sendJson(res, result.body, result.status);
        }

        if (path === '/api/asks/detail') {
          const id = url.searchParams.get('id') || '';
          const ask = state.asks.find((a) => a.id === id);
          const gNode = graphStore.nodes.find((n) => n.kind === 'ask' && n.id === id);
          if (!ask && !gNode) return sendJson(res, { error: '没有这个后台会话' }, 404);
          const base = ask || {
            id: gNode.id,
            title: gNode.title,
            askerTitle: '上游会话',
            bindingId: gNode.bindingId,
            state: gNode.state,
            status: gNode.status,
            report:
              gNode.outcome === 'achieved'
                ? { achieved: true, summary: `已完成「${gNode.title}」，所有检查项与回归测试均通过。` }
                : gNode.outcome === 'dropped'
                  ? { achieved: false, summary: `未能完成「${gNode.title}」，已记录阻断原因并通知发起方。` }
                  : undefined,
            createdAt: gNode.createdAt,
            lastActiveAt: gNode.activeAt,
            ...(gNode.state === 'closed' ? { closedAt: gNode.activeAt } : {}),
          };
          return sendJson(res, {
            ...base,
            sessions: [],
            transcript: {
              status: 'ok',
              incomplete: false,
              entries: [
                {
                  from: 'owner',
                  at: new Date(base.createdAt).toISOString(),
                  text: `请执行「${base.title}」并汇报结论。`,
                },
                {
                  from: 'agent',
                  at: new Date(base.lastActiveAt).toISOString(),
                  text: `已核查相关代码与日志，${base.report?.summary || '正在整理最终结果。'}`,
                },
              ],
            },
          });
        }

        if (path === '/api/topics/detail') {
          const id = url.searchParams.get('id') || '';
          const stateTopic = state.topics.find((t) => t.id === id);
          const gNode = !stateTopic ? graphStore.nodes.find((n) => n.kind === 'topic' && n.id === id) : null;
          const topic =
            stateTopic ||
            (gNode
              ? {
                  id: gNode.id,
                  bindingId: gNode.bindingId,
                  appId: 'app-1',
                  chatId: 'oc_demo_group_001',
                  rootId: `om_${gNode.id}`,
                  machineId: 'm-1',
                  agent: 'w1:p2',
                  agentName: `feishu-${gNode.id.slice(-4)}`,
                  title: gNode.title,
                  state: gNode.state,
                  error: gNode.state === 'failed' ? '验证步骤执行超时，请检查日志' : '',
                  createdAt: gNode.createdAt,
                }
              : null);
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

        if (path === '/api/settings' && req.method === 'GET') {
          if (previewMode.empty) return sendJson(res, { settings: [] });
          return sendJson(res, { settings });
        }

        if (path === '/api/settings/set' && req.method === 'POST') {
          const body = await readJson(req);
          const item = settings.find((s) => s.key === body.key);
          if (!item) {
            const known = settings.map((s) => s.key).join('、');
            return sendJson(res, { error: `没有「${body.key || ''}」这项设置，现有的设置：${known}` }, 400);
          }
          const choice = item.values.find((v) => v.value === body.value);
          if (!choice) {
            const choices = item.values.map((v) => `${v.value}（${v.label}）`).join('、');
            return sendJson(res, { error: `「${item.name}」（${item.key}）的取值只能是 ${choices}` }, 400);
          }
          if (item.value !== choice.value) {
            item.value = choice.value;
            item.changed = { at: Date.now(), by: '管理台' };
          }
          return sendJson(res, { setting: item });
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
