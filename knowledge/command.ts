import fs from 'node:fs';
import { clientSocket, consoleApi, sender } from '../machines/client.ts';
import type { Output } from '../machines/client.ts';
import { locate } from '../machines/command-agent.ts';
import type { KnowledgeOps } from './agent-knowledge.ts';
import type {
  KnowledgeActor,
  KnowledgeBaseSummary,
  KnowledgeConfidence,
  KnowledgeEntry,
  KnowledgeEntrySummary,
  KnowledgeKind,
  KnowledgeRevision,
  KnowledgeRevisionAction,
  KnowledgeSource,
} from './knowledge.ts';
// What this command sends to the client of its machine (see sender).
const send = sender<KnowledgeOps>('knowledge');

// norn knowledge, the command line through which agents in a Feishu topic or an active automation task run search, read, write,
// update, supersede and inspect history in Bridge's knowledge bases (see agent-knowledge.ts). Requests go over the local client socket
// with the agent's runtime reference (see command-agent.ts), and run on Node alone without node_modules. The owner sets whether a base
// loads by default with preload, which goes to the console's API with its access key instead, as the management of norn skill does: what
// loads by default goes into the instructions of every agent of the projects that mount the base, so no agent decides it.

export const usage = `用法：
  norn knowledge bases [--json]
  norn knowledge search <词>... [--base <名称>] [--kind <类型>] [--include-superseded] [--limit <数>] [--json]
  norn knowledge list [--base <名称>] [--kind <类型>] [--include-superseded] [--limit <数>] [--offset <数>] [--json]
  norn knowledge read <条目 ID> [--json]
  norn knowledge add --base <名称> --title <标题> --summary <摘要> (--body <正文> | --body-file <路径>) --kind <类型> --confidence <可信度> [--command <命令>]... [--message <消息 ID>]... [--note <说明>] [--json]
  norn knowledge update <条目 ID> [--title <标题>] [--summary <摘要>] [--body <正文> | --body-file <路径>] [--kind <类型>] [--confidence <可信度>] [--command <命令>]... [--no-command] [--message <消息 ID>]... [--note <说明>] [--json]
  norn knowledge supersede <条目 ID> --reason <原因> [--by <新条目 ID>] [--json]
  norn knowledge history <条目 ID> [--limit <数>] [--json]
  norn knowledge preload <名称> on|off

读写当前项目可用的 Bridge 知识库。命令只连本机的 Bridge 客户端，由客户端转给 Bridge，只能在 Bridge 的飞书话题或自动化任务运行的 Agent 里运行，
且只能读写当前项目挂载的知识库以及「所有项目都用」的知识库。写入和修改时，Bridge 会自动补上当前聊天和话题/定时任务运行信息作为来源，具体消息用 --message 给出。

知识库有两种加载方式：「按需读取」的，Agent 需要时用 search、list、read 查；「默认加载」的，挂了它的项目每次启动 Agent，Bridge 都把它全部的
有效条目（标题、条目 ID 和正文）写进给 Agent 的说明里，不用再搜。默认加载的知识库里，有效条目的标题和正文合计有上限（bases 写出上限和已用的字数），
使它超出的新增和修改被拒绝；标记失效和删除不受限。在说明里看到的条目要改时原地 update，不再成立的 supersede，不要另建一条；改动从之后启动的会话起
出现在说明里，已经在运行的会话不变。

操作：
  bases       列出当前能用的知识库：名称、范围、有效条目数和说明；默认加载的写出已用的字数和上限。
  search      按关键词搜索条目（支持中文子串，多个词须同时命中，标题命中优先），默认只返回有效条目。
  list        不带关键词，按最近修改时间列出条目，用于逐条检查知识库；默认只返回有效条目。
  read        阅读一条知识条目的全文、来源和状态。
  add         新增一条知识条目。一条只写一件事，标题要容易被搜到，摘要一句话说清结论。
  update      修改已有条目的部分字段，并追加本次来源和修改记录。
  supersede   将已有条目标记为已失效，写明原因；如果已有新条目取代它，用 --by 指向新条目 ID。
  history     查看一条知识条目的修改记录。
  preload     所有者用：on 把知识库设为默认加载，off 设回按需读取。这个操作直接连 Bridge 的管理台，不经本机的客户端，要设置两个环境变量：
                BRIDGE_URL         管理台的地址，例如 http://<控制面>:8080。
                BRIDGE_ACCESS_KEY  管理台的访问密钥，在控制面状态目录的 access-key 文件里。
              默认加载的知识库会进入挂了它的项目之后所有 Agent 会话的说明，由所有者决定：Agent 只在所有者明确要求时运行它。
              「所有项目」用的知识库不能默认加载；有效条目超过上限的知识库要先精简才能设为默认加载。

取值：
  --kind        fact（事实）、convention（约定）、constraint（限制）、qa（问答）、owner（负责人）
  --confidence  confirmed（已确认）、single_source（只有一个人说过）；add 必须显式指定，不设默认值

选项：
  --base <名称>          search、list：限定在某一个知识库里；add：必填，写入哪个知识库。
  --kind <类型>          search、list：按类型筛选；add：必填；update：选填。
  --include-superseded   search、list：同时包含已失效的条目（默认不返回已失效条目）。
  --limit <数>           search、list、history：返回条数上限（最多 200）。
  --offset <数>          list：跳过前面多少条，配合返回的总数翻页。
  --title <标题>         add 必填，update 选填，最多 200 个字符。
  --summary <摘要>       add 必填，update 选填，一句话结论，最多 500 个字符。
  --body <正文>          add 与 --body-file 二选一，update 选填，最多 50000 个字符，换行会保留。
  --body-file <路径>     从文件读取正文，传 - 表示从标准输入读取，适合长正文，避免命令行参数长度上限；不能与 --body 同时使用。
  --confidence <可信度>  add 必填，update 选填。
  --command <命令>       add、update 选填，可重复给出多次：运行哪些命令前要先看这一条。所有者打开了设置 knowledge-before-command 时，
                         Agent 要运行匹配的命令，会先看到这一条的内容。写命令里连续出现的几个词，例如 deployctl release：按空白分词，
                         这几个词在命令里挨着出现、写法一样才算匹配（deployctl --zone a release 不匹配 deployctl release），不支持
                         通配符和正则；几条命令分开写。update 给出的是全部命令，会替换掉原来的。
  --no-command           update 选填，去掉这一条的全部命令；不能与 --command 同时使用。
  --message <消息 ID>    add、update 选填，补充相关的消息 ID，可重复给出多次。
  --note <说明>          add、update 选填，记在修改记录里的简短说明。
  --reason <原因>        supersede 必填，说明为什么失效。
  --by <新条目 ID>       supersede 选填，取代旧条目的新条目 ID。
  --json                 原样输出 Bridge 返回的 JSON，而不是给 Agent 读的文字。
  --agent <引用>         Agent 的引用，由这台机器的运行时给出；默认由运行时按当前环境找出。
  -h, --help             显示这段说明。
  选项可以写成 --title '标题' 或 --title='标题'；选项后面的值原样使用，以 -- 开头也一样。

退出码：0 成功；1 Bridge 拒绝了请求或者连不上，原因在标准错误里；2 用法错误，同时打印这段用法。

出错时：
  连不上本机的 Bridge 客户端、本机的 Bridge 客户端没有连上控制面：这台机器的客户端没有运行或者没有连上 Bridge。告诉所有者，不要反复重试。
  没有权限连接本机的 Bridge 客户端，或者 Operation not permitted：命令在 Agent 的沙箱里被拦住了，按所在工具的方式申请在沙箱外运行这一条命令。
  这个 Agent 不属于任何进行中的飞书话题或自动化任务运行：命令只能在 Bridge 的飞书话题或自动化任务运行里使用，不要用 --agent 换成别的 Agent 绕过。
  这个 Agent 不属于 Bridge 的任何会话：你不在 Bridge 开的话题或运行里，例如在所有者的终端里；同样不能用，不要用 --agent 换成别的 Agent 绕过。
  当前项目不能访问知识库「…」：这个知识库没有挂到当前项目上，也不是所有项目都用的；先用 bases 看能用的知识库。
  知识库不存在 / 条目不存在：名称或 ID 写错了，用 bases 或 search 确认。
  知识库「…」是默认加载的，有效条目的标题和正文合计最多 … 字：这一条写进去会超出上限。先精简这一条，或者精简、合并别的条目，把不再需要的标记失效
    （supersede），再写；能按需查到的细节换成「去哪里查」。不要把内容改写进别的知识库来绕过上限。
  norn knowledge preload 要设置 BRIDGE_URL…、连不上控制面：preload 缺少或者写错了 BRIDGE_URL 和 BRIDGE_ACCESS_KEY，或者控制面没有运行。
  其他拒绝：按 Bridge 输出的原因改正后再试。
`;

type Op = keyof KnowledgeOps;

// What norn knowledge does: the operations of the agents, through the client of the machine, and preload, through the console's API.
type Operation = Op | 'preload';

const operations: Record<Operation, readonly string[]> = {
  bases: [],
  search: ['--base', '--kind', '--include-superseded', '--limit'],
  list: ['--base', '--kind', '--include-superseded', '--limit', '--offset'],
  read: [],
  add: [
    '--base',
    '--title',
    '--summary',
    '--body',
    '--body-file',
    '--kind',
    '--confidence',
    '--command',
    '--message',
    '--note',
  ],
  update: [
    '--title',
    '--summary',
    '--body',
    '--body-file',
    '--kind',
    '--confidence',
    '--command',
    '--no-command',
    '--message',
    '--note',
  ],
  supersede: ['--reason', '--by'],
  history: ['--limit'],
  preload: [],
};

const valued = new Set([
  '--base',
  '--kind',
  '--limit',
  '--offset',
  '--title',
  '--summary',
  '--body',
  '--body-file',
  '--confidence',
  '--command',
  '--message',
  '--note',
  '--reason',
  '--by',
  '--agent',
]);

type Parsed = {
  op?: Operation;
  positional: string[];
  base?: string;
  kind?: string;
  includeSuperseded: boolean;
  limit?: number;
  offset?: number;
  title?: string;
  summary?: string;
  body?: string;
  bodyFile?: string;
  confidence?: string;
  commands: string[];
  noCommand: boolean;
  messageIds: string[];
  note?: string;
  reason?: string;
  by?: string;
  agent?: string;
  json: boolean;
  help: boolean;
};

const usageError = (message: string) => Object.assign(Error(message), { usage: true });

function isOp(v: unknown): v is Operation {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(operations, v);
}

export function parse(args: string[]): Parsed {
  const out: Parsed = {
    positional: [],
    includeSuperseded: false,
    commands: [],
    noCommand: false,
    messageIds: [],
    json: false,
    help: false,
  };
  const given: string[] = [];
  let op: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--help' || a === '-h') {
      out.help = true;
      continue;
    }
    if (a === '--json') {
      out.json = true;
      continue;
    }
    if (a === '--include-superseded') {
      out.includeSuperseded = true;
      given.push(a);
      continue;
    }
    if (a === '--no-command') {
      out.noCommand = true;
      given.push(a);
      continue;
    }
    if (/^--[a-z-]+(?:=[\s\S]*)?$/.test(a)) {
      const eq = a.indexOf('=');
      const flag = eq === -1 ? a : a.slice(0, eq);
      if (!valued.has(flag)) throw usageError('未知的参数：' + flag);
      const val = eq === -1 ? args[++i] : a.slice(eq + 1);
      if (val === undefined) throw usageError(`参数 ${flag} 缺少值`);
      if (flag !== '--agent') given.push(flag);
      switch (flag) {
        case '--base':
          out.base = val;
          break;
        case '--kind':
          out.kind = val;
          break;
        case '--limit': {
          const n = Number(val);
          if (!Number.isInteger(n) || n < 1) throw usageError('--limit 必须是正整数');
          out.limit = n;
          break;
        }
        case '--offset': {
          const n = Number(val);
          if (!Number.isInteger(n) || n < 0) throw usageError('--offset 必须是非负整数');
          out.offset = n;
          break;
        }
        case '--title':
          out.title = val;
          break;
        case '--summary':
          out.summary = val;
          break;
        case '--body':
          out.body = val;
          break;
        case '--body-file':
          out.bodyFile = val;
          break;
        case '--confidence':
          out.confidence = val;
          break;
        case '--command':
          out.commands.push(val);
          break;
        case '--message':
          out.messageIds.push(val);
          break;
        case '--note':
          out.note = val;
          break;
        case '--reason':
          out.reason = val;
          break;
        case '--by':
          out.by = val;
          break;
        case '--agent':
          out.agent = val;
          break;
      }
      continue;
    }
    if (/^-./.test(a)) throw usageError('未知的参数：' + a);
    if (op === undefined) op = a;
    else out.positional.push(a);
  }

  if (out.help) return out;
  if (!isOp(op)) throw usageError(op ? '未知的操作：' + op : '缺少操作');
  out.op = op;

  const allowed = operations[op];
  for (const flag of given) {
    if (!allowed.includes(flag)) throw usageError(`${op} 不接受参数 ${flag}`);
  }

  switch (op) {
    case 'bases':
    case 'list':
      if (out.positional.length) throw usageError('多余的参数：' + out.positional.join(' '));
      break;
    case 'preload':
      if (!out.positional.length) throw usageError('缺少知识库的名称');
      if (out.positional.length > 2) throw usageError('多余的参数：' + out.positional.slice(2).join(' '));
      if (!['on', 'off'].includes(out.positional[1])) throw usageError('preload 要写 on 或 off');
      if (out.json) throw usageError('preload 不接受 --json');
      break;
    case 'search':
      if (!out.positional.length) throw usageError('缺少要搜索的词');
      break;
    case 'read':
    case 'update':
    case 'supersede':
    case 'history':
      if (!out.positional.length) throw usageError('缺少条目 ID');
      if (out.positional.length > 1) throw usageError('多余的参数：' + out.positional.slice(1).join(' '));
      break;
    case 'add':
      if (out.positional.length) throw usageError('多余的参数：' + out.positional.join(' '));
      if (!out.base) throw usageError('add 需要 --base');
      if (!out.title) throw usageError('add 需要 --title');
      if (!out.summary) throw usageError('add 需要 --summary');
      if (out.body !== undefined && out.bodyFile !== undefined) throw usageError('--body 和 --body-file 不能同时使用');
      if (out.body === undefined && out.bodyFile === undefined) throw usageError('add 需要 --body 或 --body-file');
      if (!out.kind) throw usageError('add 需要 --kind');
      if (!out.confidence) throw usageError('add 需要 --confidence（confirmed 或 single_source）');
      break;
  }

  if (op === 'update' && out.body !== undefined && out.bodyFile !== undefined) {
    throw usageError('--body 和 --body-file 不能同时使用');
  }
  if (out.noCommand && out.commands.length) throw usageError('--command 和 --no-command 不能同时使用');
  if (op === 'supersede' && !out.reason) throw usageError('supersede 需要 --reason');
  if (
    op === 'update' &&
    out.title === undefined &&
    out.summary === undefined &&
    out.body === undefined &&
    out.bodyFile === undefined &&
    out.kind === undefined &&
    out.confidence === undefined &&
    !out.commands.length &&
    !out.noCommand &&
    !out.messageIds.length &&
    out.note === undefined
  ) {
    throw usageError('update 至少要提供一个要修改的字段');
  }

  return out;
}

const kindLabels: Record<KnowledgeKind, string> = {
  fact: '事实',
  convention: '约定',
  constraint: '限制',
  qa: '问答',
  owner: '负责人',
};

const confidenceLabels: Record<KnowledgeConfidence, string> = {
  confirmed: '已确认',
  single_source: '只有一个人说过',
};

const actionLabels: Record<KnowledgeRevisionAction, string> = {
  create: '创建',
  update: '修改',
  supersede: '标记失效',
  import_create: '导入创建',
  import_update: '导入更新',
  delete: '删除',
};

function formatTime(ms: number) {
  return new Date(ms).toISOString();
}

function formatActor(actor: KnowledgeActor) {
  switch (actor.kind) {
    case 'owner':
      return '所有者';
    case 'topic':
      return `话题「${actor.title || actor.topicId}」${actor.chatName ? `（${actor.chatName}）` : ''}`;
    case 'schedule':
      return `自动化任务 ${actor.scheduleId}${actor.run != null ? ` 第 ${actor.run} 次` : ''}${actor.chatName ? `（${actor.chatName}）` : ''}`;
    case 'ask':
      return `后台调用「${actor.title}」`;
    case 'import':
      return `导入${actor.source ? `（${actor.source}）` : ''}`;
  }
}

function formatSource(s: KnowledgeSource) {
  const parts = [
    s.chatName || s.chatId,
    s.topicTitle || s.topicId ? `话题：${s.topicTitle || s.topicId}` : undefined,
    s.opener ? `话题发起人：${s.opener}` : undefined,
    s.scheduleId ? `自动化任务：${s.scheduleId}${s.scheduleRun != null ? ` 第 ${s.scheduleRun} 次` : ''}` : undefined,
    s.speaker ? `说话人：${s.speaker}` : undefined,
    s.messageId ? `消息：${s.messageId}` : undefined,
    s.at != null ? formatTime(s.at) : undefined,
    s.note,
  ].filter(Boolean);
  return parts.join(' · ');
}

// A base as bases lists it, with what it uses of limit, the most characters that a base that loads by default may use, when it loads so.
function formatBaseLine(b: KnowledgeBaseSummary, limit: number) {
  const scope = b.shared ? '所有项目' : '当前项目';
  const loading = b.preload ? ` · 默认加载，已用 ${b.preloadChars}/${limit} 字` : '';
  const head = `${b.name} · ${scope} · ${b.activeCount} 条有效（共 ${b.totalCount} 条）${loading}`;
  return b.description ? `${head}\n  ${b.description}` : head;
}

// Sets knowledge base name to load by default when on, else on demand, through the console's API with the access key of env, and returns
// what it prints. A save of a base replaces its description and its scope as well, so it sends them as they are.
async function setPreload(name: string, on: boolean, env: NodeJS.ProcessEnv) {
  const api = consoleApi(env, 'norn knowledge preload');
  const { bases, preloadLimit }: { bases: KnowledgeBaseSummary[]; preloadLimit: number } = await api('knowledge/bases');
  const base = bases.find((b) => b.name === name);
  if (!base) throw Error('知识库不存在：' + name);
  const saved: { base: KnowledgeBaseSummary } = await api('knowledge/bases/save', {
    oldName: base.name,
    name: base.name,
    description: base.description,
    shared: base.shared,
    preload: on,
  });
  return on
    ? `已把知识库「${name}」设为默认加载，已用 ${saved.base.preloadChars}/${preloadLimit} 字：挂了它的项目之后启动的 Agent 会话都在说明里带上它全部的有效条目。`
    : `已把知识库「${name}」设为按需读取：之后启动的 Agent 会话不再在说明里带上它的条目，需要时用 norn knowledge search 查阅。`;
}

// The commands before which entry e must be read, as a line with prefix, and no line for an entry that has none. A control plane that is not
// updated yet leaves them out of its answers.
const commandLines = (e: Partial<Pick<KnowledgeEntry, 'commands'>>, prefix = '') =>
  e.commands?.length ? [`${prefix}运行这些命令前要看：${e.commands.join('、')}`] : [];

function formatEntryBrief(e: KnowledgeEntrySummary) {
  const status = e.status === 'superseded' ? ' · 已失效' : '';
  return [
    `[${e.id}] ${e.title}（${e.base} · ${kindLabels[e.kind]} · ${confidenceLabels[e.confidence]}${status}）`,
    `  ${e.summary}`,
    ...commandLines(e, '  '),
  ].join('\n');
}

// Shown by list, which has no query to rank by, so instead of the search brief it adds the two facts an agent needs to
// decide whether to read the entry or skip it while walking the whole knowledge base: when it last changed, and how long
// the body is.
function formatEntryListLine(e: KnowledgeEntrySummary) {
  const status = e.status === 'superseded' ? ' · 已失效' : '';
  return [
    `[${e.id}] ${e.title}（${e.base} · ${kindLabels[e.kind]} · ${confidenceLabels[e.confidence]}${status}）`,
    `  ${e.summary}`,
    ...commandLines(e, '  '),
    `  最近修改：${formatTime(e.updatedAt)} · 正文长度：${e.bodyLength} 字`,
  ].join('\n');
}

function formatEntryDetail(e: KnowledgeEntry) {
  const lines = [
    `ID：${e.id}`,
    `知识库：${e.base}`,
    `标题：${e.title}`,
    `类型：${kindLabels[e.kind]}`,
    `可信度：${confidenceLabels[e.confidence]}`,
    `状态：${e.status === 'active' ? '有效' : '已失效'}`,
  ];
  if (e.status === 'superseded') {
    if (e.supersededReason) lines.push(`失效原因：${e.supersededReason}`);
    if (e.supersededBy) lines.push(`取代条目：${e.supersededBy}`);
  }
  lines.push(`摘要：${e.summary}`, ...commandLines(e));
  lines.push(`创建：${formatTime(e.createdAt)} · ${formatActor(e.createdBy)}`);
  lines.push(`修改：${formatTime(e.updatedAt)} · ${formatActor(e.updatedBy)}`);
  if (e.sources.length) {
    lines.push('来源：');
    for (const s of e.sources) lines.push(`  - ${formatSource(s)}`);
  }
  lines.push('', e.body);
  return lines.join('\n');
}

function formatRevisionLine(r: KnowledgeRevision) {
  const base = `#${r.id} · ${formatTime(r.at)} · ${actionLabels[r.action]} · ${formatActor(r.actor)}`;
  return r.note ? `${base}\n  说明：${r.note}` : base;
}

async function readBodyFromFile(filePath: string, stdin: AsyncIterable<Buffer | string>): Promise<string> {
  if (filePath === '-') {
    const chunks: Buffer[] = [];
    for await (const chunk of stdin) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  try {
    return await fs.promises.readFile(filePath, 'utf8');
  } catch (e) {
    throw Error(`读不到正文文件 ${filePath}：${e.message}`);
  }
}

export async function main(
  argv: string[],
  {
    env = process.env,
    stdout = process.stdout,
    stderr = process.stderr,
    stdin = process.stdin,
  }: { env?: NodeJS.ProcessEnv; stdout?: Output; stderr?: Output; stdin?: AsyncIterable<Buffer | string> } = {},
) {
  try {
    const parsed = parse(argv);
    if (parsed.help) {
      stdout.write(usage);
      return 0;
    }
    if (parsed.op === 'preload') {
      const [name, onOff] = parsed.positional;
      stdout.write((await setPreload(name, onOff === 'on', env)) + '\n');
      return 0;
    }
    const op = parsed.op!;
    const who = await locate(env, parsed.agent);
    const socket = clientSocket(env);

    let answer: unknown;
    let formatted: string;

    switch (op) {
      case 'bases': {
        const r = await send(socket, 'bases', {}, who);
        answer = r;
        formatted = r.bases.length
          ? [
              `当前可用的知识库有 ${r.bases.length} 个：`,
              ...r.bases.map((b) => formatBaseLine(b, r.preloadLimit)),
            ].join('\n')
          : '当前项目没有可用的知识库。';
        break;
      }
      case 'search': {
        const query = parsed.positional.join(' ');
        const r = await send(
          socket,
          'search',
          {
            query,
            ...(parsed.base && { base: parsed.base }),
            ...(parsed.kind && { kind: parsed.kind }),
            ...(parsed.includeSuperseded && { includeSuperseded: true }),
            ...(parsed.limit && { limit: parsed.limit }),
          },
          who,
        );
        answer = r;
        formatted = r.entries.length
          ? [`匹配「${query}」的条目有 ${r.entries.length} 条：`, ...r.entries.map(formatEntryBrief)].join('\n')
          : `没有匹配「${query}」的条目。`;
        break;
      }
      case 'list': {
        const r = await send(
          socket,
          'list',
          {
            ...(parsed.base && { base: parsed.base }),
            ...(parsed.kind && { kind: parsed.kind }),
            ...(parsed.includeSuperseded && { includeSuperseded: true }),
            ...(parsed.limit && { limit: parsed.limit }),
            ...(parsed.offset && { offset: parsed.offset }),
          },
          who,
        );
        answer = r;
        formatted = r.entries.length
          ? [`共 ${r.total} 条，本次返回 ${r.entries.length} 条：`, ...r.entries.map(formatEntryListLine)].join('\n')
          : `没有符合条件的条目（共 ${r.total} 条）。`;
        break;
      }
      case 'read': {
        const r = await send(socket, 'read', { id: parsed.positional[0] }, who);
        answer = r;
        formatted = formatEntryDetail(r.entry);
        break;
      }
      case 'add': {
        const body = parsed.bodyFile !== undefined ? await readBodyFromFile(parsed.bodyFile, stdin) : parsed.body!;
        const r = await send(
          socket,
          'add',
          {
            base: parsed.base!,
            title: parsed.title!,
            summary: parsed.summary!,
            body,
            kind: parsed.kind!,
            confidence: parsed.confidence!,
            ...(parsed.commands.length && { commands: parsed.commands }),
            ...(parsed.messageIds.length && { messageIds: parsed.messageIds }),
            ...(parsed.note && { note: parsed.note }),
          },
          who,
        );
        answer = r;
        formatted = `已新增条目 [${r.entry.id}] ${r.entry.title}（${r.entry.base}）`;
        break;
      }
      case 'update': {
        const body = parsed.bodyFile !== undefined ? await readBodyFromFile(parsed.bodyFile, stdin) : parsed.body;
        const r = await send(
          socket,
          'update',
          {
            id: parsed.positional[0],
            ...(parsed.title !== undefined && { title: parsed.title }),
            ...(parsed.summary !== undefined && { summary: parsed.summary }),
            ...(body !== undefined && { body }),
            ...(parsed.kind !== undefined && { kind: parsed.kind }),
            ...(parsed.confidence !== undefined && { confidence: parsed.confidence }),
            ...((parsed.commands.length || parsed.noCommand) && { commands: parsed.commands }),
            ...(parsed.messageIds.length && { messageIds: parsed.messageIds }),
            ...(parsed.note !== undefined && { note: parsed.note }),
          },
          who,
        );
        answer = r;
        formatted = `已更新条目 [${r.entry.id}] ${r.entry.title}`;
        break;
      }
      case 'supersede': {
        const r = await send(
          socket,
          'supersede',
          {
            id: parsed.positional[0],
            reason: parsed.reason!,
            ...(parsed.by && { supersededBy: parsed.by }),
          },
          who,
        );
        answer = r;
        formatted = `已标记失效 [${r.entry.id}] ${r.entry.title}${r.entry.supersededBy ? `（由 ${r.entry.supersededBy} 取代）` : ''}`;
        break;
      }
      case 'history': {
        const r = await send(
          socket,
          'history',
          {
            id: parsed.positional[0],
            ...(parsed.limit && { limit: parsed.limit }),
          },
          who,
        );
        answer = r;
        formatted = r.revisions.length
          ? [
              `条目 [${r.entry.id}] ${r.entry.title} 的修改记录（${r.revisions.length} 条）：`,
              ...r.revisions.map(formatRevisionLine),
            ].join('\n')
          : `条目 [${r.entry.id}] 暂无修改记录。`;
        break;
      }
    }

    const text = parsed.json ? JSON.stringify(answer, null, 2) : formatted;
    stdout.write(text.endsWith('\n') ? text : text + '\n');
    return 0;
  } catch (e) {
    stderr.write(`norn knowledge: ${e.message}\n${e.usage ? usage : ''}`);
    return e.usage ? 2 : 1;
  }
}
