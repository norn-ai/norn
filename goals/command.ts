import { clientSocket, sender } from '../machines/client.ts';
import type { Output } from '../machines/client.ts';
import { locate } from '../machines/command-agent.ts';
import type { Operation, Result, VisibleGoal } from './agent-goals.ts';
import type { Todo } from './store.ts';
import { decidedText, whoText } from './values.ts';

const send = sender<Record<Operation, { request: object; answer: Result }>>('goals');
export const usage = `用法：
  norn goal [--id <任务 ID>]
  norn goal new --name <名称> --goal <目标> [--head <现状>]
  norn goal head --text <现状> [--id <任务 ID>]
  norn goal todo --who <owner|agent|姓名> --text <待办> [--option <选项>]... [--url <链接>] [--id <任务 ID>] [--topic <话题 ID>]
  norn goal done --todo <待办 ID> [--answer <回答>] [--convention <约定>] [--id <任务 ID>]
  norn goal link --url <链接> --title <名称> [--id <任务 ID>]
  norn goal label --text <名称> [--id <任务 ID>] [--topic <话题 ID>]
  norn goal end (--achieved | --dropped) --reason <原因> [--id <任务 ID>]

一个任务可以涉及几个话题。先用 norn goal 看本话题的任务、现状和待办 ID。后台会话按发起话题算。
名称、目标、现状和链接会被所有涉及话题的 Agent 读到，不写不能让群里看到的内容。
回复可能到群里时，只显示本话题提出的待办，其他待办和所有者单聊里的会话只显示数量。
  new   有明确产出且还没有任务时建一个，把本话题加进去。--name 是列表里的短名称（最多 16 字），
        --goal 写怎样才算做完（最多 500 字），--head 可写当前进展。
  head  进展变了，用 --text 一句话写到哪了、在等谁。现状和待办各最多 200 字，不换行。
  todo  --who 写清归谁：owner 是所有者，agent 是 Agent，其他人写姓名（最多 40 字）。
        没定归谁就用 --who owner 请所有者决定谁来做，不许写「未定」。--text 写一个问题或动作，
        不看上文也能答。每个选项用一次 --option，最多 10 个，每个 100 字以内，写成所有者会说的话。
        --url 可附 http(s) 链接（最多 2048 字）。给已结束的任务加新待办会重新打开它，替群成员做事时不能重新打开。
  done  已回答、已做完或者不用做了，用 --todo 指定待办 ID，--answer 可写回答（最多 2000 字）。
        所有者没有回答、由你按所有者定下的约定替他决定的，另加 --convention 写明是哪条约定（最多 500 字），
        --answer 写决定。这样的回答会标明是谁按哪条约定决定的，所有者之后可以改；所有者改了主意时，
        用 --todo 和 --answer 再写一次。所有者自己的回答写下以后不能再改。
  link  用 --url 和 --title 记一条产出或材料的链接和名称（最多 60 字）。同一链接再写会改名称。
  end   目标达到并且已经交付用 --achieved，放弃用 --dropped，--reason 写结果或原因（最多 500 字）。
        norn task end 只结束本话题的工作。替群成员做事时，不能结束任务、不能完成所有者的待办。
        所有者已结束的任务保留他的结果，改结果请所有者处理。
  label 用 --text 给本话题起一个会话名称，写清这个会话在任务里做什么，最多 16 字，一行。
        好的名称如「主要开发」「评审 !310」「群里的原始反馈」，不要照抄聊天里的原话。再写一次即改名。
        同一话题在不同任务里可以有不同的名称。整理时可用 --topic 给别的话题写。替群成员做事时不能改。
        话题要已经在任务里，写名称不会把移走的话题加回来。改名称不算任务有变化。
        任务里每个话题后面是它的名称，没有的写「未命名」。能看到话题标题的会话都能看到名称。
  --id  选任务。一个话题属于多个任务时，修改前从 norn goal 的结果里选一个，写完整 ID。done 不用写。

整理（只限所有者单聊里的话题、常驻 Agent 和挂在该单聊上的自动化任务运行）：
  norn goal lead [--id <任务 ID>]                  指定本话题负责推进任务。还没加入时会自动加入。
  norn goal unlead [--id <任务 ID>]                取消负责会话，保留话题。
        两条命令都只在所有者单聊的话题里用。只在所有者亲自提出要求的那一轮使用，回复不能转给群里。
        用 norn goal 看各话题的标题和 ID。请其他话题继续时用 norn task ask --topic <话题 ID> --text <要求>。
        没有要让所有者知道的，最终回复只写 [[NORN_SILENT]]。有人等回复时会收到没有补充内容的提示。
  norn goal list [--all]                         列出进行中的任务，--all 加上最近 7 天结束的。
  norn goal topics --since <时间> [--limit <数>] [--offset <数>]
        看这个时间之后有变化的话题、群、所属任务和最近的消息。时间写带时区的 ISO 时间或毫秒时间戳。
        每页 --limit 条（默认 20，最多 50），下一页按返回的 --offset 跳过前面的条数，其他参数不变。
        只有标为所有者的消息才可作为他的答复。来源不明时回原话题核实。
  norn goal join --topic <话题 ID> --id <任务 ID> [--label <名称>]
        把话题加入任务。所有者移走的话题只有所有者能加回。--label 同时写会话名称，已加入的话题
        再运行一次只更新名称。
  norn goal leave --topic <话题 ID> --id <任务 ID>   移走 Agent 加入的话题。所有者加入的请他移走。
  norn goal merge --id <任务 ID> --into <任务 ID>    把重复任务并入 --into 指定的任务，旧 ID 仍可用。
        任何一边是所有者结束的任务，都请所有者合并。
  norn goal rename --id <任务 ID> --name <名称>      修改短名称。
整理时 --id 可以指定任何任务。用 todo 补记别处的问题时，--topic 写提问所在的话题 ID，先确认它已加入任务。
任务结束后归入已结束。其余先看有没有所有者的待办，再看有没有其他人的待办（即使还有 Agent 待办也算等别人），其余在做。

通用选项：
  --json  输出原始 JSON。--agent <引用> 由本机运行时给出，默认按当前环境找。-h、--help 显示帮助。
  选项可写成 --name 值 或 --name=值。退出码 0 成功，1 请求失败，2 用法错误并显示帮助。

出错时：
  找不到任务或待办：重新用 norn goal 核对 ID，整理时用 list --all。待处理项只在原卡片或待处理页操作。
  权限不足：检查当前会话和这一轮的发起人。不要换 Agent 绕过，请所有者在单聊里处理。
  连不上本机客户端、控制面或无法识别会话：告诉所有者，不要反复重试。
`;
const flags: Record<Operation, string> = {
  show: 'id',
  lead: 'id',
  unlead: 'id',
  new: 'name! goal! head',
  head: 'text! id',
  todo: 'who! text! option url id topic',
  done: 'todo! answer convention id',
  link: 'title! url! id',
  end: 'achieved dropped reason! id',
  list: 'all',
  topics: 'since! limit offset',
  join: 'topic! id! label',
  label: 'text! id topic',
  leave: 'topic! id!',
  merge: 'id! into!',
  rename: 'name! id!',
};

function parse(argv: string[]) {
  const args = [...argv];
  const op = (args.length && !args[0].startsWith('-') ? args.shift() : 'show') as Operation;
  if (!Object.hasOwn(flags, op)) throw Error('未知操作');
  const names = flags[op].split(' ');
  const seen = new Set<string>();
  const body: Record<string, unknown> = {};
  const options: string[] = [];
  let agent: string | undefined;
  while (args.length) {
    const arg = args.shift()!;
    const match = /^--([a-z]+)(?:=([\s\S]*))?$/.exec(arg);
    if (!match) throw Error('选项无效：' + arg);
    const [, key, inline] = match;
    if (!names.includes(key) && !names.includes(key + '!') && key !== 'agent') throw Error('不接受 --' + key);
    if (seen.has(key) && key !== 'option') throw Error('重复的 --' + key);
    seen.add(key);
    if (['all', 'achieved', 'dropped'].includes(key)) {
      if (inline !== undefined) throw Error('--' + key + ' 不带值');
      if (key === 'all') body.all = true;
      else body.outcome = key;
      continue;
    }
    const value = inline ?? args.shift();
    if (!value?.trim()) throw Error('缺少 --' + key + ' 的值');
    if (key === 'option') options.push(value);
    else if (key === 'agent') agent = value;
    else if (['since', 'limit', 'offset'].includes(key)) {
      const n = key === 'since' && !/^\d+$/.test(value) ? Date.parse(value) : Number(value);
      if (!Number.isSafeInteger(n) || n < 0 || (key === 'limit' && (n < 1 || n > 50)))
        throw Error('--' + key + ' 的值无效');
      body[key] = n;
    } else body[key] = value;
  }
  for (const key of names)
    if (key.endsWith('!') && !seen.has(key.slice(0, -1))) throw Error('需要 --' + key.slice(0, -1));
  if (op === 'end' && seen.has('achieved') === seen.has('dropped')) throw Error('--achieved 和 --dropped 必须选一个');
  if (options.length) body.options = options;
  return { op, body, agent };
}
const groups = { waiting_owner: '等所有者', waiting_other: '等别人', in_progress: '在做', done: '已结束' };
function describeTodo(t: Todo) {
  const status = t.done ? '已完成' : '待办';
  const options = t.options ? '（' + t.options.join(' / ') + '）' : '';
  const link = t.url ? ' ' + t.url : '';
  const by = t.done?.decided ? `（${decidedText(t.done.decided)}）` : '';
  const answer = t.done?.answer ? ' 回答：' + t.done.answer + by : '';
  return `${status} ${t.id} ${whoText(t.who)}：${t.text}${options}${link}${answer}`;
}
function describePlace(p: VisibleGoal['places'][number]) {
  return `${p.lead ? '负责会话' : '话题'} ${p.topicId} ${p.title}（名称：${p.label ?? '未命名'}）`;
}
function describe(g: VisibleGoal) {
  return [
    g.name + '（' + g.id + '，' + groups[g.group] + '）',
    '目标：' + g.goal,
    '现状：' + (g.head || '尚未记录'),
    ...g.places.map(describePlace),
    ...g.todos.map(describeTodo),
    ...(g.otherTodoCount ? ['另有 ' + g.otherTodoCount + ' 条待办在别的会话'] : []),
    ...(g.privateTopicCount ? ['另有 ' + g.privateTopicCount + ' 个会话在所有者单聊里'] : []),
    ...g.links.map((l) => l.title + ' ' + l.url),
  ].join('\n');
}
const speakers = { owner: '所有者', agent: 'Agent', unknown: '来源不明', bridge: 'Bridge', schedule: '自动化任务' };
function format(r: Result) {
  if ('goals' in r) {
    const goals = r.goals.map(describe).join('\n\n') || '没有任务。';
    return r.note ? r.note + '\n' + goals : goals;
  }
  return (
    [
      ...r.topics.map((t) =>
        [
          t.title + '（' + t.topicId + '，' + t.chatName + '，' + new Date(t.lastAt).toISOString() + '）',
          '任务：' + (t.goals.map((g) => g.name + ' ' + g.id).join('、') || '无'),
          ...t.messages.map((m) => speakers[m.role] + '：' + m.text),
        ].join('\n'),
      ),
      ...(r.nextOffset ? ['下一页加 --offset ' + r.nextOffset] : []),
    ].join('\n\n') || '没有变化的话题。'
  );
}
export async function main(
  argv: string[],
  {
    env = process.env,
    stdout = process.stdout,
    stderr = process.stderr,
  }: { env?: NodeJS.ProcessEnv; stdout?: Output; stderr?: Output } = {},
) {
  if (argv.includes('--help') || argv.includes('-h')) {
    stdout.write(usage);
    return 0;
  }
  const json = argv.includes('--json');
  let parsed;
  try {
    parsed = parse(argv.filter((a) => a !== '--json'));
  } catch (e) {
    stderr.write(e.message + '\n' + usage);
    return 2;
  }
  try {
    const result = await send(clientSocket(env), parsed.op, parsed.body, await locate(env, parsed.agent));
    stdout.write((json ? JSON.stringify(result, null, 2) : format(result)) + '\n');
    return 0;
  } catch (e) {
    stderr.write(e.message + '\n');
    return 1;
  }
}
