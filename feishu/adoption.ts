import { card, plain, clip, by, option, select, submitForm } from './request-cards.ts';
import { slash } from '../topics/commands.ts';
import type { Machine } from '../store/state.ts';
import type { Form } from './request-cards.ts';
import type { ListedAgent } from '../machines/runtime.ts';
// What Feishu shows when a topic adopts an agent that already runs on a machine (see Adoption.offer and Adoption.adopt): the picker card, the
// picker once an agent was adopted, and the intro of the adopted topic. An agent is one of the list of the runtime of its machine (see
// ListedAgent in runtime.ts); text from the runtime and the agent is shown as plain text, never as markdown.
// Agent states as the console labels them.
const statuses: { [status: string]: string } = {
  idle: '空闲',
  working: '运行中',
  blocked: '等待确认',
  done: '已完成',
  unknown: '未知',
};
// The kinds that bindings start, named as in the console; other agents go by what the runtime calls them.
export const kinds: { [agent: string]: string } = { claude: 'Claude', codex: 'Codex', agy: 'Antigravity' };
// An agent that a topic can adopt: one with a kind.
export type Offered = ListedAgent & { kind: string };
export const isOffered = (x: ListedAgent): x is Offered => Boolean(x.kind);
// A path under a home directory starts with ~. Display only: the machine's home is not known, so the usual home locations count, also
// below a mount point such as /mnt/disk/home/user.
export const home = (path: string) => path.replace(/^(?:.*?\/home\/[^/]+|\/Users\/[^/]+|\/root)(?=\/|$)/, '~');
const kind = (x: Offered) => kinds[x.kind] || x.kindName || x.kind;
// What a person calls agent x of the list agents: its first label, the most specific one, else its reference. Agents of the list that would
// share a name are told apart by their references; the list may hold only some of the machine's agents, such as those a picker offers.
export function nameOf(agents: ListedAgent[], x: ListedAgent) {
  const base = (y: ListedAgent) => clip(y.labels[0] ?? y.ref, 40);
  const name = base(x);
  return agents.some((y) => y.ref !== x.ref && base(y) === name) ? `${name} (${x.ref})` : name;
}
// Agent x of machine m, called name, as the picker offers it and the adopted picker shows it.
const summary = (m: Machine, x: Offered, name: string) =>
  [m.name, name, kind(x), statuses[x.status] || x.status].join(' · ');
// What an option of the picker carries: the agent of machine m as the picker saw it, by its reference. stillChosen tells whether agent x
// of a newer list with that reference is still that agent: the same kind, and the same name and session where the picker saw them.
export type Choice = { machine: string; agent: string; kind: string; name?: string; session?: string };
const choiceOf = (m: Machine, x: Offered): Choice => ({
  machine: m.id,
  agent: x.ref,
  kind: x.kind,
  ...(x.name && { name: x.name }),
  ...(x.session && { session: x.session }),
});
export const stillChosen = (v: Choice, x: ListedAgent): x is Offered =>
  x.kind === v.kind && (v.name == null || x.name === v.name) && (v.session == null || x.session === v.session);
// The choice that a submission of the picker carries in form (see choiceOf), or null when it chose none. A picker drawn before the
// runtime interface named the agent by its pane, which is no choice now: its submission draws the picker again.
export function chosen(form: Form | undefined): Choice | null {
  try {
    const v = JSON.parse(String(form?.agent));
    return typeof v?.machine === 'string' && typeof v.agent === 'string' && typeof v.kind === 'string' ? v : null;
  } catch {
    return null;
  }
}
// The picker: a dropdown with an option per agent that no topic holds, over all machines, and a 接管 button that submits the chosen one;
// then the machines whose list failed. groups is [{machine, failed, agents:[{agent, name}]}] in machine order. notice, when given, first
// says why a selection failed. Every drawing needs its own render number (see pending in request-cards.ts): the channel drops a submission
// that repeats the card, person and button value of an earlier one, whatever it chose.
export type Group = { machine: Machine; failed: boolean; agents: { agent: Offered; name: string }[] };
export function picker(groups: Group[], render: number, notice?: string) {
  const options = groups.flatMap(({ machine, agents }) =>
    agents.map(({ agent, name }) => option(summary(machine, agent, name), JSON.stringify(choiceOf(machine, agent)))),
  );
  const choices = !groups.length
    ? [plain('没有已连接的机器')]
    : options.length
      ? [submitForm('picker', [select('agent', '选择要接管的 Agent', options)], '接管', { adopt: true, render })]
      : [plain('没有可以接管的 Agent')];
  return card('接管 Agent', 'blue', [
    ...(notice ? [plain(notice)] : []),
    ...choices,
    ...groups.filter((g) => g.failed).map((g) => plain(g.machine.name + ' · 连接失败')),
  ]);
}
// The picker once the person openId adopted agent x of machine, called name: nothing is left to choose.
export const adoptedPicker = (machine: Machine, x: Offered, name: string, openId: string) =>
  card('接管 Agent', 'green', [plain(summary(machine, x, name)), by('已接管', openId)]);
// The first message of a topic that adopted agent x of machine, called name. latest tells whether the agent's latest reply follows it.
export function intro(machine: Machine, x: Offered, name: string, latest: unknown) {
  return [
    `已接管 ${machine.name} 上的 ${kind(x)} · ${name}`,
    `工作目录：${x.cwd ? home(x.cwd) : '未知'}`,
    `话题里的消息会发给这个 Agent，它的回复会转到这里。发送 ${slash.release} 结束接管，Agent 会继续在终端里运行。`,
    // herdr keeps the replies of the session an agent reports; a Codex attached to its background app-server reports none in its pane.
    ...(x.session
      ? []
      : ['这个 Agent 没有上报自己的会话（例如使用后台 app-server 的 Codex），它的回复可能无法转发到飞书。']),
    ...(latest ? ['最近一条回复：'] : []),
  ].join('\n');
}
