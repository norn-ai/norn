import { clientSocket, consoleApi, sender } from '../machines/client.ts';
import { locate } from '../machines/command-agent.ts';
import { when } from './cron.ts';
import { clip } from '../feishu/request-cards.ts';
import { named, nameLength, short } from './names.ts';
import type { Output } from '../machines/client.ts';
import type { ScheduleOps, ScheduleRequest } from './agent-schedules.ts';
import type { EventRecord, Run } from './contracts.ts';
// What this command sends to the client of its machine (see sender).
const send = sender<ScheduleOps>('schedules');
// norn schedule, the command line through which the agent of a Feishu topic manages the schedules of the topic's binding (see
// AgentSchedules). It sends each request to the Bridge client of the machine it runs on (see client.ts), which passes it on to the control
// plane over its connection; the control plane takes the machine from that connection, so the command names none. It runs on Node alone,
// like the client. The agent is the reference that the runtime of the machine gives it (see command-agent.ts). Reads print text for the agent, or with --json Bridge's
// answer.
// Its help is complete on its own: the skill that tells agents when to use it leaves the details of the command to it.
export const usage = `用法：
  norn schedule add --name <名称> --cron <cron 表达式> --mode run|into --task <任务文字> [--tz <IANA 时区>]
  norn schedule add --trigger event --name <名称> --mode run|into|none [--task <任务文字>] [--id-field <JSON 路径>] [--cooldown <分钟>]
  norn schedule list
  norn schedule runs <ID>
  norn schedule update <ID> [--name <名称>] [--cron <cron 表达式>] [--tz <IANA 时区>] [--task <任务文字>] [--id-field <JSON 路径>] [--cooldown <分钟>]
  norn schedule pause <ID>
  norn schedule resume <ID>
  norn schedule remove <ID>
  norn schedule send --text <正文>
  norn schedule secret <ID>

管理定时任务的操作由 Bridge 开的飞书话题里的 Agent 运行，管理这个话题所在绑定上的定时任务；send 由独立运行（run 模式）中的定时任务 Agent 运行，以机器人身份往绑定聊天发消息。命令只连本机的 Bridge 客户端，由客户端转给 Bridge。
secret 是所有者的管理操作，直接连 Bridge 的管理台，要设置两个环境变量：
  BRIDGE_URL         管理台的地址，例如 http://<控制面>:8080。
  BRIDGE_ACCESS_KEY  管理台的访问密钥，在控制面状态目录的 access-key 文件里。

操作：
  add      提交一个新的定时任务，或者用 --trigger event 提交一个收到外部事件时触发的自动化任务（收到消息时触发的任务由所有者在控制台
           或接口创建）。不直接生效：Bridge 在这个话题里发一张确认卡片，写明名称、时间（定时任务）、接下来 5 次运行、任务文字和模式，
           所有者点「确认」才生效，点「取消」或者 30 分钟内没有点就作废。命令输出卡片已发出和它的过期时间。
           收到外部事件时触发的任务：外部系统往它的接收地址用 HTTP POST 交 JSON 事件，事件里的链接对上某个任务用 norn task ref 挂着的
           链接时，事件交给那个任务的 Agent；对不上时按 --mode 处理。只有所有者私聊里的 Agent 能提交，群里的话题提交会被拒绝。
           所有者点「确认」之后，Bridge 把接收地址和密钥作为一条消息交给提交它的 Agent，只给这一次，卡片上没有密钥。
  list     这个绑定上的自动化任务（含定时、收到消息时和收到外部事件时触发）：名称和括号里 ID 的前 8 位、模式、触发方式、是否暂停、
           下一次运行（定时任务）、接收地址、冷却时间和最近一次收到事件的时间（收到外部事件时触发的任务，从不显示密钥）、任务文字的开头。
           没有名称的任务（以前建的，或者所有者在控制台建的）用任务文字的第一行代替名称。
  runs     一个任务最近 20 次运行：计划或触发时间、运行状态与次数（晚了一分钟以上时写补跑时间）、完成结论，以及跳过、错过和失败的原因。
           收到外部事件时触发的任务先列最近 50 个事件：收到的时间、事件 ID、交给了几个任务还是走了兜底、只记下、重复，或者交给的任务
           已经不在、转去兜底，再列兜底的独立运行。一个事件为什么没有交到某个任务，看这里。
  update   修改名称、时间、时区或任务文字，至少给一项；收到消息时触发的任务没有定时时间，只能用 --name 和 --task 修改名称和任务文字；
           收到外部事件时触发的任务只能改名称、任务文字、--id-field 和 --cooldown。和 add 一样要所有者在确认卡片上点「确认」。
           模式和触发方式不能改。
  pause    暂停，立即生效。暂停期间的时间恢复后不补跑；收到外部事件时触发的任务暂停期间收到的事件只回答已暂停，恢复后也不补。
  resume   恢复，立即生效，下一次运行从恢复的时刻算起。
  remove   删除，立即生效。收到外部事件时触发的任务的接收地址和密钥随之失效。
  send     在独立运行（run 模式）中以机器人身份往这个定时任务绑定的聊天发一条消息，支持 @名字 真实提醒；只能由正在独立运行的定时任务 Agent 调用，且只能发往该定时任务绑定的聊天。
  secret   给收到外部事件时触发的任务换一个新的密钥，旧的密钥立刻失效，打印接收地址和新的密钥，只显示这一次。<ID> 要写完整，
           管理台「自动化任务」页和 norn schedule list --json 里有。所有者的管理操作：Agent 只在所有者明确要求时运行。
  一个话题同时只能有一张等待确认的卡片：有卡片在等时，新的 add 和 update 被拒绝，命令写明那张卡片几点过期。

选项：
  --name <名称>     add 必填：给所有者看的简短名称，从所有者的角度说清这个任务做什么，例如「每日站会提醒」。去掉首尾空白后不能为空，
                    最多 ${nameLength} 个字，只能一行。确认卡片、运行卡片和失败通知都用名称称呼这个定时任务，不写 ID。update 给出时改名。
  --cron <表达式>   5 个字段：分（0-59） 时（0-23） 日（1-31） 月（1-12） 星期（0-7，0 和 7 都是星期日）。每个字段是逗号分隔的 *、
                    数字或范围 a-b，都可以带步长 /n，n/步长 表示从 n 到这个字段的最大值；月份和星期也可以写英文的三个字母（jan、mon）。
                    日和星期都不以 * 开头时满足其一就运行。不支持秒、@daily 这类写法和 ? L W #。时间是 --tz 时区里的墙上时间：
                    夏令时跳过的时间那天不运行，重复的时间只运行一次。
  --tz <时区>       IANA 时区名，例如 Asia/Shanghai、America/New_York。add 不给时取这台机器的时区。
  --trigger event   add 用：提交收到外部事件时触发的任务。不写时是定时任务，要给 --cron。
  --mode run|into   run：独立运行。每次运行由新的 Agent 在后台执行，Agent 配置和新话题一样按任务文字自动选（任务里写明要用哪个 Agent
                    时照着选），不开飞书话题，最终回复记为这次运行的结论，本轮结束后会话自动关闭；有需要通知聊天成员的内容时用
                    norn schedule send 发消息，无话可说则不发；需要持续跟进时可用 norn task bind 绑定话题。单次运行上限 30 分钟，
                    到点时上一次还没结束就跳过这一次。
                    into：每次运行把任务发进这个话题，交给这里的 Agent，像所有者发了一条消息；这个话题结束后定时任务自动暂停。
                    到点时 Agent 正在工作也照发，它做完手上的再处理；Agent 在等确认时跳过这一次。私聊里常驻 Agent 的会话
                    不能用 into：常驻 Agent 每天换新会话，Bridge 拒绝，要用 run。
                    收到外部事件时触发的任务的模式只管对不上任何任务的事件：run 起一次独立运行，任务文字后面附上事件，运行进行中来的
                    事件在这一轮结束后合成一次运行；into 把事件作为一条消息交给这个话题的 Agent，在常驻 Agent 的会话里提交时交给
                    常驻 Agent；none 不另外处理，只记在 runs 列出的最近事件里，这时不用 --task。
  --id-field <路径> 收到外部事件时触发的任务：事件 ID 在 JSON 里的点分路径，例如 id 或 message.id。同一个事件 ID 只交一次。
                    不写，或者事件里取不到时，用请求体的 SHA-256 作为事件 ID。update 时写 --id-field '' 去掉。
  --cooldown <分钟> 收到外部事件时触发的任务：0 到 60 的整数，默认 2。一个任务收到事件后的这段时间里，再来的事件攒着，到时候合成
                    一条消息交出去；0 表示每个事件马上单独交。
  --task <文字>     到点时（收到外部事件时触发的任务：对不上任何任务时）发给 Agent 的消息，去掉首尾空白后不能为空，太长时 Bridge 拒绝。多行文字用 --task "$(cat <<'EOF'
                    …
                    EOF
                    )" 传。
  --text <正文>     send 必填：要以机器人身份发到绑定聊天的正文，去掉首尾空白后不能为空，支持 markdown 和 @名字 真实提醒；
                    图片不上传，只显示说明和路径。
  <ID>              定时任务的 ID，可以只写开头几位，例如 list 里名称后面括号中的 8 位；有几个定时任务以它开头时要写完整。
  --json            输出 Bridge 返回的 JSON，而不是给人读的文字。
  --agent <引用>    Agent 的引用，由这台机器的运行时给出；默认由运行时按命令所在的环境找出这个 Agent。
  -h, --help        显示这段说明。
  选项可以写成 --cron '0 9 * * *' 或 --cron='0 9 * * *'；选项后面的值原样使用，以 -- 开头也一样。

退出码：0 成功；1 Bridge 拒绝了请求或者连不上，原因在标准错误里；2 用法错误。

出错时：
  连不上本机的 Bridge 客户端、本机的 Bridge 客户端没有连上控制面：这台机器的客户端没有运行或者没有连上 Bridge。告诉所有者，不要反复重试。
  没有权限连接本机的 Bridge 客户端，或者 Operation not permitted：命令在 Agent 的沙箱里被拦住了，按所在工具的方式申请在沙箱外运行这一条命令。
  这个 Agent 不属于任何进行中的飞书话题：管理操作需要在 Bridge 的飞书话题里运行。告诉所有者。
  这个 Agent 不属于 Bridge 的任何会话：你不在 Bridge 开的话题或运行里，例如在所有者的终端里。要建或管理定时任务就先用 norn task bind 绑定一个话题
    再试，不需要就告诉所有者。
  当前 Agent 不是正在运行的独立定时任务：send 只能在独立运行（run 模式）中的定时任务 Agent 里调用。
  群成员开的话题、或者这一轮里有群成员的消息时，不能恢复定时任务（resume）：暂停的任务可能是所有者停的，不能凭群成员的话恢复；告诉所有者，
    所有者自己发消息要你恢复时再恢复，不要换办法绕过。暂停和删除不受影响。
  收到外部事件时触发的任务只能由所有者私聊里的 Agent 提交：告诉所有者，需要时请所有者在私聊里让 Agent 建，或者用访问密钥调接口。
  norn schedule secret 要设置 BRIDGE_URL…、请先登录、连不上控制面：secret 缺少或者写错了 BRIDGE_URL 和 BRIDGE_ACCESS_KEY，或者控制面没有运行。
  其他拒绝（表达式写错、时区不对、名称为空或太长、定时任务不存在等）：按原因改正后再试。
`;
type Op = keyof ScheduleOps;
type Answer<K extends Op> = ScheduleOps[K]['answer'];
const ops: Op[] = ['add', 'list', 'runs', 'update', 'pause', 'resume', 'remove', 'send'];
// Whether v is an operation. The command loads only its own modules and the client's, so it does without oneOf of core.ts.
const isOp = (v: unknown): v is Op => ops.includes(v);
const options: { [flag: string]: 'agent' | Exclude<keyof ScheduleRequest, 'id'> } = {
  '--name': 'name',
  '--cron': 'cron',
  '--tz': 'timeZone',
  '--task': 'task',
  '--mode': 'mode',
  '--trigger': 'trigger',
  '--id-field': 'idField',
  '--cooldown': 'cooldown',
  '--text': 'text',
  '--agent': 'agent',
};
const usageError = (message: string) => Object.assign(Error(message), { usage: true });
// The operation, the id and the options of args: an option takes the next argument, or what follows its =, whatever it looks like.
export function parse(
  args: string[],
): ScheduleRequest & { agent?: string; op?: string; json: boolean; help?: boolean } {
  const out: ScheduleRequest & { agent?: string; json: boolean; help?: boolean } = { json: false },
    positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i],
      eq = a.startsWith('--') ? a.indexOf('=') : -1,
      flag = eq > 0 ? a.slice(0, eq) : a;
    if (a === '--json') {
      out.json = true;
      continue;
    }
    if (a === '--help' || a === '-h') {
      out.help = true;
      continue;
    }
    if (Object.hasOwn(options, flag)) {
      const value = eq > 0 ? a.slice(eq + 1) : args[++i];
      if (value == null) throw usageError(flag + ' 缺少值');
      out[options[flag]] = value;
      continue;
    }
    if (a.startsWith('--')) throw usageError('未知的参数：' + a);
    positional.push(a);
  }
  if (positional.length > 2) throw usageError('多余的参数：' + positional.slice(2).join(' '));
  const [op, id] = positional;
  return { ...(op != null && { op }), ...(id != null && { id }), ...out };
}
// A schedule and a proposal as Bridge answers with them.
type Entry = Answer<'list'>['schedules'][number];
type Proposed = Answer<'add'>['proposal'];
const at = (ms: number, timeZone: string) => when(ms, timeZone, { weekday: true });
const localTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
// The time zone of schedule s: its own, or for one without, as one triggered by messages or events, tz, the machine's.
const tzOf = (s: Pick<Entry, 'timeZone'>, tz: string) => s.timeZone ?? tz;
const where = (s: Entry) =>
  s.mode === 'run' ? '独立运行' : s.here ? '发进这个话题' : `发进话题「${s.topicTitle ?? '已删除的话题'}」`;
const nextRun = (s: Entry, tz: string) => (s.next == null ? '不会再运行' : at(s.next, tzOf(s, tz)));
// What a schedule triggered by external events does with an event that no task holds a link of, and its cooldown.
const eventWhere = (s: Entry) => (s.mode === 'none' ? '不另外处理' : where(s));
const cooldownText = (minutes: number | undefined) => (minutes ? `冷却 ${minutes} 分钟` : '不冷却');
// A schedule triggered by external events as list shows it: its mode and cooldown, its address, which never holds its secret, when it
// last got an event, and the start of its task when it has one.
const eventEntry = (x: Entry, tz: string) => [
  `${named(x)} · 收到外部事件时 · 对不上时：${eventWhere(x)} · ${cooldownText(x.cooldown)}${x.paused ? ' · 已暂停' : ''}`,
  `  接收地址：${x.address}`,
  x.lastEventAt ? `  最近一次收到事件：${at(x.lastEventAt, tz)}` : '  还没有收到事件',
  ...(x.task ? ['  任务：' + clip(x.task.replace(/\s+/g, ' ').trim(), 200)] : []),
];
// What became of a recent event, in words.
const eventResults: { [result: string]: (e: EventRecord) => string } = {
  matched: (e) => `交给了 ${e.matched} 个任务`,
  fallback: () => '没有对上的任务，走了兜底',
  recorded: () => '没有对上的任务，只记下',
  duplicate: () => '重复，没有再交',
  rerouted: () => '交给的任务已经不在，转去兜底',
  undelivered: () => '兜底的话题没有收下',
};
// A recent event on one line: when it came, its id, which a sender chose, on one line too, what became of it and its links.
const eventLine = (e: EventRecord, tz: string) =>
  `${at(e.at, tz)} · 事件 ID ${e.id.replace(/\s+/g, ' ')} · ${eventResults[e.result]?.(e) ?? e.result}` +
  (e.links.length ? ' · 链接：' + e.links.join(' ') : '');
const outcomes: { [outcome: string]: string } = {
  running: '运行中',
  done: '已完成',
  started: '已运行',
  skipped: '跳过',
  missed: '错过',
  failed: '失败',
};
// Run r of schedule s as lines: when it was due (and the last time missed with it), what happened, which run, when it ran late,
// and for topic-less runs that ended, completed or failed, the conclusion on an indented second line.
function run(s: Entry, r: Run, timeZone: string) {
  const tz = tzOf(s, timeZone);
  const due = at(r.due, tz) + (r.last ? ' 至 ' + at(r.last, tz) : '');
  const n = r.n ? ` · 第 ${r.n} 次` : '';
  const trigger = r.messageCount
    ? ` · 由 ${r.messageCount} 条消息触发`
    : r.eventCount
      ? ` · 由 ${r.eventCount} 个事件触发`
      : r.manual
        ? ' · 手动立即运行'
        : '';
  const late = !r.messageCount && !r.eventCount && !r.manual && r.at - r.due > 60000 ? ' · 补跑于 ' + at(r.at, tz) : '';
  if (r.outcome === 'running') return `${due} · 运行中${n}${trigger}${late}`;
  if (r.outcome === 'done') {
    const sent = r.sentCount ? ` · 发了 ${r.sentCount} 条消息` : '';
    const bound = r.topicId ? ' · 已绑定话题' : '';
    const head = `${due} · 已完成${n}${trigger}${late}${sent}${bound}`;
    return `${head}\n  结论：${conclusionOf(r)}`;
  }
  if (r.outcome === 'started') return `${due} · 已运行${n}${trigger}${late}`;
  const head = `${due} · ${outcomes[r.outcome] ?? r.outcome}：${r.reason}${n}${trigger}`;
  // A failed topic-less run keeps the final reply of its agent too, which says what the agent ran into.
  return r.conclusion ? `${head}\n  结论：${conclusionOf(r)}` : head;
}
// The conclusion of run r on one line, clipped.
const conclusionOf = (r: Run) => (r.conclusion ? clip(r.conclusion.replace(/\s+/g, ' ').trim(), 300) : '（无回复）');
// Proposal p as the agent reads it. Its schedule is named as on the card, and a change also by the id that the agent gave.
function proposed(p: Proposed) {
  const changed = () => `「${p.name}」（${short({ id: p.scheduleId! })}）`;
  if (p.trigger === 'event') {
    const what = p.kind === 'add' ? `自动化任务「${p.name}」的确认卡片` : `修改自动化任务${changed()}的确认卡片`;
    const secret = p.kind === 'add' ? '确认之后 Bridge 会把接收地址和密钥作为一条消息交给你，只给这一次。' : '';
    return `已在这个话题里发了${what}：收到外部事件时。所有者在卡片上点「确认」后才生效；到 ${at(p.expiresAt, p.timeZone)} 还没有确认就作废。${secret}`;
  }
  if (p.trigger === 'message') {
    return `已在这个话题里发了修改自动化任务${changed()}的确认卡片：收到消息时 · ${p.phrase}。所有者在卡片上点「确认」后才生效；到 ${at(p.expiresAt, p.timeZone)} 还没有确认就作废。`;
  }
  const what = p.kind === 'add' ? `定时任务「${p.name}」的确认卡片` : `修改定时任务${changed()}的确认卡片`,
    next = p.next.length ? '下次运行 ' + at(p.next[0], p.timeZone) : '之后不会再运行';
  return `已在这个话题里发了${what}：${p.phrase}（${p.timeZone}），${next}。所有者在卡片上点「确认」后才生效；到 ${at(p.expiresAt, p.timeZone)} 还没有确认就作废。`;
}
// Bridge's answer r to op as text for the agent, by operation, with the times of the schedules without a time zone of their own, those
// triggered by messages or events, in tz, the machine's.
const formats: { [K in Op]: (r: Answer<K>, tz: string) => string } = {
  list: (r, tz) =>
    !r.schedules.length
      ? `绑定「${r.binding.name}」上没有定时任务。`
      : [
          `绑定「${r.binding.name}」上有 ${r.schedules.length} 个定时任务：`,
          ...r.schedules.flatMap((x) =>
            x.trigger === 'event'
              ? eventEntry(x, tz)
              : x.trigger === 'message'
                ? [
                    `${named(x)} · ${where(x)} · 收到消息时 · ${x.phrase}${x.paused ? ' · 已暂停' : ''}`,
                    '  任务：' + clip(x.task.replace(/\s+/g, ' ').trim(), 200),
                  ]
                : [
                    `${named(x)} · ${where(x)} · ${x.phrase}（${x.timeZone}，cron：${x.cron}）${x.paused ? ' · 已暂停' : ''}`,
                    ...(x.paused ? [] : ['  下次运行：' + nextRun(x, tz)]),
                    '  任务：' + clip(x.task.replace(/\s+/g, ' ').trim(), 200),
                  ],
          ),
        ].join('\n'),
  runs: ({ schedule: s, runs, events }, tz) =>
    s.trigger === 'event'
      ? eventRuns(s, events ?? [], runs, tz)
      : !runs.length
        ? `${s.trigger === 'message' ? '自动化任务' : '定时任务'}${named(s)}还没有运行记录。`
        : [
            s.trigger === 'message'
              ? `自动化任务${named(s)}最近 ${runs.length} 次运行（收到消息时 · ${s.phrase}）：`
              : `定时任务${named(s)}最近 ${runs.length} 次运行（${s.phrase}，${s.timeZone}）：`,
            ...runs.map((x) => run(s, x, tz)),
          ].join('\n'),
  pause: ({ schedule: s }) =>
    s.trigger === 'event'
      ? `已暂停自动化任务${named(s)}：收到外部事件时。恢复之前收到的事件只回答已暂停，不会交出去，恢复后也不补。`
      : s.trigger === 'message'
        ? `已暂停自动化任务${named(s)}：收到消息时 · ${s.phrase}。恢复之前收到消息不会触发。`
        : `已暂停定时任务${named(s)}：${s.phrase}。恢复之前不会运行，暂停期间的时间恢复后也不补跑。`,
  resume: ({ schedule: s }, tz) =>
    s.trigger === 'event'
      ? `已恢复自动化任务${named(s)}：收到外部事件时。`
      : s.trigger === 'message'
        ? `已恢复自动化任务${named(s)}：收到消息时 · ${s.phrase}。`
        : `已恢复定时任务${named(s)}，下次运行：${nextRun(s, tz)}。`,
  remove: ({ schedule: s }) =>
    s.trigger === 'event'
      ? `已删除自动化任务${named(s)}：收到外部事件时。它的接收地址和密钥已经失效。`
      : s.trigger === 'message'
        ? `已删除自动化任务${named(s)}：收到消息时 · ${s.phrase}。`
        : `已删除定时任务${named(s)}：${s.phrase}。`,
  add: (r) => proposed(r.proposal),
  update: (r) => proposed(r.proposal),
  send: (r) => `已以机器人身份发到「${r.chat}」。`,
};
export const format = <K extends Op>(op: K, r: Answer<K>, timeZone = localTimeZone()) => formats[op](r, timeZone);
// The recent events of schedule s, triggered by external events, and then its runs, which are its fallback's.
function eventRuns(s: Entry, events: EventRecord[], runs: Run[], tz: string) {
  const lines = events.length
    ? [
        `自动化任务${named(s)}最近收到的 ${events.length} 个事件（收到外部事件时）：`,
        ...events.map((e) => eventLine(e, tz)),
      ]
    : [`自动化任务${named(s)}还没有收到事件。`];
  if (runs.length) lines.push(`最近 ${runs.length} 次兜底运行：`, ...runs.map((x) => run(s, x, tz)));
  return lines.join('\n');
}
// norn schedule secret id, the owner's management through the console with the access key in env (see consoleApi): a new secret for the
// schedule triggered by events, which stops the one before at once. Resolves to what it prints, or with json to the console's answer.
async function renewSecret(id: string, env: NodeJS.ProcessEnv, json: boolean) {
  const r: { url: string; secret: string } = await consoleApi(env, 'norn schedule secret')('schedules/secret', { id });
  if (json) return JSON.stringify(r, null, 2);
  return [
    '已重置密钥，旧的密钥已经失效。',
    `接收地址：${r.url}`,
    `密钥：${r.secret}`,
    '这是唯一一次显示这个密钥：把它写进发送方的配置，发送方用请求头 Authorization: Bearer <密钥> 带上它。',
  ].join('\n');
}
// Runs norn schedule with argv in env, and resolves to its exit status: 0, 1 when Bridge refused or cannot be reached, 2 for a usage
// error. timeZone is that of a new schedule without --tz: the machine's.
export async function main(
  argv: string[],
  {
    env = process.env,
    stdout = process.stdout,
    stderr = process.stderr,
    timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone,
  }: { env?: NodeJS.ProcessEnv; stdout?: Output; stderr?: Output; timeZone?: string } = {},
) {
  try {
    const o = parse(argv);
    if (o.help) {
      stdout.write(usage);
      return 0;
    }
    if (o.op === 'secret') {
      if (!o.id) throw usageError('secret 需要自动化任务的 ID');
      stdout.write((await renewSecret(o.id, env, o.json)) + '\n');
      return 0;
    }
    if (!isOp(o.op)) throw usageError(o.op ? '未知的操作：' + o.op : '缺少操作');
    if (o.op === 'send' && (o.text === undefined || !o.text.trim())) throw usageError('send 需要 --text');
    // A new schedule needs a name, which its cards and notices call it by; whether the name is valid is Bridge's to say (see checkName).
    if (o.op === 'add' && o.name === undefined) throw usageError('add 需要 --name <名称>');
    const { op, json, help, agent, ...fields } = o;
    const who = await locate(env, agent);
    // A schedule triggered by external events has no time, so it takes no time zone.
    const body = {
      ...fields,
      ...(op === 'add' && fields.trigger !== 'event' && { timeZone: fields.timeZone ?? timeZone }),
    };
    const r = await send(clientSocket(env), op, body, who);
    stdout.write((json ? JSON.stringify(r, null, 2) : format(op, r, timeZone)) + '\n');
    return 0;
  } catch (e) {
    stderr.write(`norn schedule: ${e.message}\n${e.usage ? usage : ''}`);
    return e.usage ? 2 : 1;
  }
}
