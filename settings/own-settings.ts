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
] as const satisfies Definition[];
export type OwnKey = (typeof ownSettings)[number]['key'];
