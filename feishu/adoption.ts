import { card, plain, clip, by, option, select, submitForm } from './request-cards.ts';
import { slash } from '../topics/commands.ts';
import { kinds } from '../capabilities/agent-configs.ts';
import type { Machine } from '../capabilities/contracts.ts';
import type { Form } from './request-cards.ts';
import type { ProcessInfo } from '../capabilities/machine-agents.ts';
// What Feishu shows when a topic adopts an agent that already runs on a machine (see Adoption.offer and Adoption.adopt): the picker card, the
// picker once an agent was adopted, and the intro of the adopted topic. An agent is one of the list of the runtime of its machine (see
// ProcessInfo in runtime.ts); text from the runtime and the agent is shown as plain text, never as markdown.
// Agent states as the console labels them.
const statuses: { [status: string]: string } = {
  idle: '空闲',
  working: '运行中',
  blocked: '等待确认',
  done: '已完成',
  unknown: '未知',
};
// An agent that the picker shows: one with a kind, which no process of norn holds.
export type Candidate = ProcessInfo & { kind: string; attached: false };
export const isCandidate = (x: ProcessInfo): x is Candidate => !x.attached && Boolean(x.kind);
// A candidate that a topic can adopt: one that has reported its conversation, whose id people know as 会话 ID. The machine refuses to take
// over any other. An agent that just started may report it only with its first message, and a Codex that runs in the background service it
// shares with others reports it for another terminal.
export type Offered = Candidate & { resume: string };
export const isOffered = (x: Candidate): x is Offered => Boolean(x.resume);
// A path under a home directory starts with ~. Display only: the machine's home is not known, so the usual home locations count, also
// below a mount point such as /mnt/disk/home/user.
export const home = (path: string) => path.replace(/^(?:.*?\/home\/[^/]+|\/Users\/[^/]+|\/root)(?=\/|$)/, '~');
const kind = (x: Candidate) => kinds[x.kind] || x.kind;
// What a person calls agent x of the list agents: its first label, the most specific one, else its reference. Agents of the list that would
// share a name are told apart by their references; the list may hold only some of the machine's agents, such as those a picker shows.
export function nameOf(agents: ProcessInfo[], x: ProcessInfo) {
  const base = (y: ProcessInfo) => clip(y.labels[0] ?? y.displayRef, 40);
  const name = base(x);
  return agents.some((y) => y.displayRef !== x.displayRef && base(y) === name) ? `${name} (${x.displayRef})` : name;
}
// Agent x of machine m, called name, as the picker and the adopted picker show it.
const summary = (m: Machine, x: Candidate, name: string) =>
  [m.name, name, kind(x), statuses[x.status] || x.status].join(' · ');
// What an option of the picker carries: the agent of machine m as the picker saw it, by its reference. stillChosen tells whether agent x
// of a newer list with that reference is still that agent: the same kind, and the same terminal instance and session where the picker saw them.
// The pickers of earlier releases offered agents without a session too, so a choice may lack one.
export type Choice = { machine: string; agent: string; kind: string; instance?: string; session?: string };
const choiceOf = (m: Machine, x: Offered): Choice => ({
  machine: m.id,
  agent: x.ref,
  kind: x.kind,
  ...(x.instance && { instance: x.instance }),
  session: x.resume,
});
export const stillChosen = (v: Choice, x: ProcessInfo): x is Candidate =>
  !x.attached &&
  x.kind === v.kind &&
  (v.instance ? x.instance === v.instance : x.ref === v.agent) &&
  (v.session == null || x.resume === v.session);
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
// What the owner does about an agent that has reported no conversation. The picker lists it only when it is drawn again, so the owner sends
// /adopt anew.
const reportFirst = `在 Agent 的终端里发一条消息后，重新发送 ${slash.adopt}。Codex 要用 codex --no-daemon 启动，已有的会话用 codex resume --no-daemon <会话 ID> 接着做。`;
// The notice of a selection whose agent turned out to have reported no conversation.
export const unreportedNotice = '所选的 Agent 没有上报会话 ID，不能接管。' + reportFirst;
// The notice of a selection whose agent has records that its machine cannot read. Trying again gives the same, so it does not say to.
export const unreadableNotice = '读不了所选 Agent 的会话记录，它的回复转发不出来，不能接管。';
// The picker: a dropdown with an option per agent that a topic can adopt, over all machines, and a 接管 button that submits the chosen one;
// then the agents that cannot be adopted because they have reported no conversation, with what to do about it unless the notice has said
// that already; then the machines whose list failed. groups is [{machine, failed, agents:[{agent, name}]}] in machine order. notice, when
// given, first says why a selection failed. Every drawing needs its own render number (see pending in request-cards.ts): the channel drops
// a submission that repeats the card, person and button value of an earlier one, whatever it chose.
export type Group = { machine: Machine; failed: boolean; agents: { agent: Candidate; name: string }[] };
export function picker(groups: Group[], render: number, notice?: string) {
  const options: object[] = [];
  const unreported: string[] = [];
  for (const { machine, agents } of groups) {
    for (const { agent, name } of agents) {
      const shown = summary(machine, agent, name);
      if (isOffered(agent)) options.push(option(shown, JSON.stringify(choiceOf(machine, agent))));
      else unreported.push(shown);
    }
  }
  const choices = !groups.length
    ? [plain('没有已连接的机器')]
    : options.length
      ? [submitForm('picker', [select('agent', '选择要接管的 Agent', options)], '接管', { adopt: true, render })]
      : [plain('没有可以接管的 Agent')];
  return card('接管 Agent', 'blue', [
    ...(notice ? [plain(notice)] : []),
    ...choices,
    ...(unreported.length
      ? [
          plain(
            [
              '以下 Agent 没有上报会话 ID，不能接管：',
              ...unreported,
              ...(notice === unreportedNotice ? [] : [reportFirst]),
            ].join('\n'),
          ),
        ]
      : []),
    ...groups.filter((g) => g.failed).map((g) => plain(g.machine.name + ' · 连接失败')),
  ]);
}
export const expiredPickerNotice = `选择已过期，请重新发送 ${slash.adopt}`;
export const expiredPicker = () => card('接管 Agent', 'grey', [plain(expiredPickerNotice)]);
// The picker once the person openId adopted agent x of machine, called name: nothing is left to choose.
export const adoptedPicker = (machine: Machine, x: Offered, name: string, openId: string) =>
  card('接管 Agent', 'green', [plain(summary(machine, x, name)), by('已接管', openId)]);
// The picker once the person openId adopted agent x of machine, called name, whose conversation goes on in the topic that link opens; without
// a link, when Feishu does not say where the topic is, the card only says so.
export const restoredPicker = (machine: Machine, x: Offered, name: string, openId: string, link: string | undefined) =>
  card('接管 Agent', 'green', [
    plain(summary(machine, x, name)),
    by('已接管', openId),
    plain('已接回原来的话题'),
    ...(link ? [{ tag: 'markdown', content: `[打开话题](${link})` }] : []),
  ]);
// The first message of a topic that adopted agent x of machine, called name, and what the thread of a topic says when the conversation of
// the agent goes on in it. latest tells whether the agent's latest reply follows it.
export function intro(machine: Machine, x: Offered, name: string, latest: unknown) {
  return [
    `已接管 ${machine.name} 上的 ${kind(x)} · ${name}`,
    `工作目录：${x.cwd ? home(x.cwd) : '未知'}`,
    `话题里的消息会发给这个 Agent，它的回复会转到这里。发送 ${slash.release} 结束接管，Agent 会继续在终端里运行。`,
    ...(latest ? ['最近一条回复：'] : []),
  ].join('\n');
}
