import type { Definition } from './definitions.ts';

// The settings that norn declares. The owner reads name and about, also as an agent repeats them, so they say what each value does and
// address nobody. What a setting switches reads it whenever it needs it (see Settings.isOn).

const onOff = [
  { value: 'on', label: '打开' },
  { value: 'off', label: '关闭' },
] as const;

export const ownSettings = [
  {
    // Read by Routes in messages/routes.ts.
    key: 'official-send',
    name: '经飞书官方接口发送',
    about:
      '打开时，在卡片或网页上确认过的消息经飞书官方接口以本人身份发送，飞书会标明由哪个应用发送；应用没有登录时仍走所有者通道。关闭后，所有消息都走所有者通道，和没有登录时一样。',
    values: onOff,
    default: 'on',
  },
  {
    // Read by Messages for what a card shows, and by ownerSink for what goes out.
    key: 'agent-prefix',
    name: '消息开头加【Agent 消息】',
    about:
      '打开时，经所有者通道发送的消息以「【Agent 消息】」开头，收到的人能看出是 Agent 起草的；关闭后只发正文。经飞书官方接口发送的消息两种情况都不加，因为飞书已经标明由哪个应用发送。',
    values: onOff,
    default: 'on',
  },
  {
    // Read by GoalMonitor.
    key: 'resident-goals',
    name: '常驻 Agent 推进任务',
    about:
      '打开后，所有者单聊里的常驻 Agent 推进没有指定负责会话的任务。有新问题等所有者时优先叫醒，其他变化至少间隔 5 分钟，没有进展时逐次延长。每天 10:00 给它一次总览，10:00 到 22:00 之间首次启用时立即给。22:00 到次日 9:00 照常叫醒，提醒它只在有急事时通知所有者。关闭后不再叫醒它，指定了负责会话的任务照常。',
    values: onOff,
    default: 'off',
  },
  {
    // Read by BeforeCommand in knowledge/before-command.ts.
    key: 'knowledge-before-command',
    name: '运行命令前先看知识条目',
    about:
      '知识条目可以写明运行哪些命令前要看。打开时，Agent 要运行这样的命令，会先被拦下一次并看到条目的内容，照着改好或者确认没问题后再运行就放行；同一个会话里，同一条目 4 小时内只拦一次。只对打开之后启动或者重新启动的 Agent 生效，在终端里自己打开、再交给 Bridge 的不算。关闭后不再拦下任何命令。',
    values: onOff,
    default: 'off',
  },
] as const satisfies Definition[];
export type OwnKey = (typeof ownSettings)[number]['key'];
