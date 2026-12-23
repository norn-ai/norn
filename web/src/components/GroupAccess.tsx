import type { Binding } from '../../../feishu/contracts.ts';

// Who may @ the bot in a group, as the selectors 「谁可以 @ 机器人」 of a binding and of an app's default for unbound groups offer it (see
// Binding.access): the owner alone, which the stored access leaves out; the owner opening topics and everyone talking in them (replies);
// or everyone (members). The options go from the closest to the most open.
export type GroupAccess = 'owner' | NonNullable<Binding['access']>;
export const groupAccessOptions: { value: GroupAccess; label: string }[] = [
  { value: 'owner', label: '只有我' },
  { value: 'replies', label: '只有我能开新话题，话题里所有人都能 @' },
  { value: 'members', label: '群里所有人' },
];
// The option that a selector shows for the access that a binding or a default stores.
export const groupAccessOf = (access: Binding['access']): GroupAccess => access ?? 'owner';
// The access to store for the option that the owner picked: the owner alone is left out.
export const storedAccess = (access: GroupAccess): Binding['access'] => (access === 'owner' ? undefined : access);

// What the console calls the switch openToMembers of an agent configuration: the topics whose agents the members of a group talk to,
// those of a group open to them either way, run only as a configuration that has it on (see startsForMembers in topics/access.ts).
export const openToMembersLabel = '群成员能 @ 的话题可以用';

type Config = { id: string; name: string; openToMembers?: boolean; apiOnly?: boolean };
// The agent configurations that a group with access may fix, in the order of the list: where its members talk to the agents (members or
// replies), only those open to members, as the server checks; otherwise every one except those for runs through the interface only. The
// configuration that fixedId names stays listed, so that the selector shows what is fixed now.
export function fixableConfigs<C extends Config>(configs: readonly C[], access: GroupAccess, fixedId?: string) {
  const forMembers = access !== 'owner';
  return configs.filter((c) => c.id === fixedId || (!c.apiOnly && (!forMembers || c.openToMembers)));
}

// What a group with access lets its members do, under its selector, and the configurations that its topics run as, which are only those open
// to members whoever opens a topic there; nothing where the owner alone may @ the bot.
export function GroupAccessNotes({ access, configs }: { access: GroupAccess; configs: readonly Config[] }) {
  if (access === 'owner') return null;
  const memberConfigs = configs.filter((c) => !c.apiOnly && c.openToMembers);
  return (
    <div className="prop-notes">
      <p className="dialog-note">
        {access === 'replies'
          ? '你开的话题里，群成员的消息也会交给 Agent 处理，Agent 可能会修改代码。'
          : '群成员的消息会交给 Agent 处理，Agent 可能会修改代码。'}
      </p>
      <p className="dialog-note">
        {memberConfigs.length
          ? `话题只会用这些 Agent 配置：${memberConfigs.map((c) => c.name).join('、')}。`
          : `还没有对成员开放的 Agent 配置，话题不会启动。在「Agent 配置」里打开「${openToMembersLabel}」。`}
      </p>
    </div>
  );
}
