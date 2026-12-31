import fs from 'node:fs';
import path from 'node:path';
import { clientSocket, sender } from '../machines/client.ts';
import { locate } from '../machines/command-agent.ts';
import { sourceLine, oversized } from '../feishu/outbound-cards.ts';
import type { Output } from '../machines/client.ts';
import type { MessageOps, MessageRequest } from './messages.ts';
// What this command sends to the client of its machine (see sender).
const send = sender<MessageOps>('messages');
// norn message, the command line through which the agent of a Feishu topic brings a Feishu message into its topic and drafts messages
// that the owner sends as themselves after a click on the draft's card, or takes back such a draft (see Messages). Like norn schedule (see schedule-command.ts), it
// sends each request to the Bridge client of the machine it runs on, which passes it on to the control plane, with the agent's reference,
// which the runtime of the machine gives it (see command-agent.ts); it runs on Node alone, like the client, and prints text for the agent, or with --json
// Bridge's answer. Its help is complete on its own: the skill that tells agents when to use it leaves the details of the command to it.
export const usage = `用法：
  norn message attach <消息 ID>
  norn message reply <消息 ID> --text <正文> [--mention <用户 ID>=<名字>]... [--image <路径>]... [--file <路径>]... [--doc-access view|edit]
  norn message send <聊天 ID> --text <正文> [--mention <用户 ID>=<名字>]... [--image <路径>]... [--file <路径>]... [--doc-access view|edit]
  norn message withdraw <草稿 ID>

由 Bridge 开的飞书话题里的 Agent 运行，把一条飞书消息放进这个话题作为来源，起草以所有者身份发出的飞书消息，或者撤回还在等所有者
确认的草稿。命令只连本机的 Bridge 客户端，由客户端转给 Bridge。消息 ID 和聊天 ID 都是所有者通道的 ID，不是机器人开放平台的 om_…、oc_… ID；
怎么查消息和聊天，看你手头读所有者消息的工具和它的 skill。

操作：
  attach  读取消息，把发送人、聊天、时间、正文和原消息链接放进这个话题的来源卡片。重复 attach 同一条消息不会再发一张卡片。
  reply   起草一条引用回复。<消息 ID> 必须是已经 attach 到本话题的来源；回复发到那条来源所在的聊天，正文里引用的就是这条消息。
          来源是话题（thread）里的一条回复时，回复也发在话题里，卡片上写「发在话题里」；话题的第一条消息和普通消息照常引用回复。
  send    起草一条发到 <聊天 ID> 的新消息。聊天名和私聊或群聊都由所有者通道读出，不采用 Agent 自己填写的名称。
  reply 和 send 只提交草稿，不直接发飞书消息。有判断方时，由它决定直接以所有者的身份发出，还是发确认卡片交给所有者；没有时一律发确认卡片。
          卡片上所有者点「发送」后才会发出，也可以点「修改」改正文，或者点「不发」。每种结果只通知你一次，发送失败或没有结果也会通知。
          发出的消息会让收到的人看出它来自 Agent：经飞书官方接口发出时，飞书标明由哪个应用发送；经所有者通道发出而且 Bridge 开着
          前缀时，以「【Agent 消息】」开头。走哪条路由 Bridge 决定，卡片上显示的就是发出的样子；正文里不用自己写这个前缀。
  命令输出「已提交」（交给判断方时），或者「已发出确认卡片」和草稿 ID（前 8 位），都不等于消息已经发出；也不要请所有者在对话里回复「确认」来代替点卡片。
  withdraw 撤回本话题里还在等所有者确认的草稿，<草稿 ID> 是 reply 或 send 输出的 ID，写开头几位也行，只要不和别的草稿重复。
          撤回后卡片写「Agent 已撤回」，不再有按钮，也不另行通知你。草稿不需要了（内容过时、换了说法、所有者说不用发）就自己撤回，不要请所有者点「不发」。

选项：
  --text <正文>         reply 和 send 必填。去掉首尾空白后不能为空；每个 --mention 的 <名字> 都要在正文里写成 @<名字>，
                        后面是空格、标点或者行尾，不能紧接着别的字；写在链接、邮箱和代码里的不算，不会提醒对方。
                        多行正文用 --text "$(cat <<'EOF'
                        …
                        EOF
                        )" 传。正文长到确认卡片放不下时 Bridge 会拒绝，缩短后重新提交。
  --mention <ID>=<名字>  @一个人；reply 和 send 可以重复给出，每个 mention 一次。<ID> 是所有者通道的用户 ID，<名字> 是正文里
                        @ 后面显示的名字，例如 --mention u_123=赵六，正文里写 @赵六。名字里有 = 时只有第一个 = 是分隔符。
  --image <路径>         reply 和 send 可以重复给出：正文之后把这张图片单独发成一条消息。PNG、JPEG、GIF、WebP 或 BMP，最大 7.5 MB。
  --file <路径>          reply 和 send 可以重复给出：正文之后把这个文件单独发成一条消息，最大 20 MB。图片和文件按命令行里的先后
                        顺序发出，每份草稿加起来最大 50 MB；起草时在这台机器上读取，卡片列出每个的名字和大小，所有者点一次「发送」
                        全部发出。回复的附件和正文发在同一个地方：引用同一条消息，或者发在同一个话题里。
  --doc-access view|edit 正文发出后，给这个聊天开放正文里链接的文档的查看（view）或编辑（edit）权限，用在文档还没有共享给对方时。
                        只开放所有者通道在发出的消息里认出的文档；开放失败不影响已经发出的消息，卡片上写明哪些没有开放和原因。
  --json                输出 Bridge 返回的 JSON，而不是给 Agent 读的文字。
  --agent <引用>        Agent 的引用，由这台机器的运行时给出；默认由运行时按命令所在的环境找出这个 Agent。
  -h, --help            显示这段说明。
  选项可以写成 --text '正文' 或 --text='正文'；选项后面的值原样使用，以 -- 开头也一样。

退出码：0 成功；1 Bridge 拒绝了请求或者连不上，原因在标准错误里；2 用法错误，同时打印这段用法。

出错时：
  连不上本机的 Bridge 客户端、本机的 Bridge 客户端没有连上控制面：这台机器的客户端没有运行或者没有连上 Bridge。告诉所有者，不要反复重试。
  没有权限连接本机的 Bridge 客户端，或者 Operation not permitted：命令在 Agent 的沙箱里被拦住了，按所在工具的方式申请在沙箱外运行这一条命令。
  这个 Agent 不属于任何进行中的飞书话题：不是在 Bridge 的飞书话题里运行的。告诉所有者，不要用 --agent 换成别的 Agent 绕过。
  这个 Agent 不属于 Bridge 的任何会话：你不在 Bridge 开的话题或运行里，例如在所有者的终端里。要起草消息就先用 norn task bind 绑定一个话题再试，
    不需要就告诉所有者这里不能起草；不要用 --agent 换成别的 Agent 绕过。
  这条消息不在本话题的来源里，先用 attach 放进来：先 attach 这条消息，再用它返回的来源做 reply；不要直接猜来源。
  正文去掉首尾空白后不能为空：补上真正要发的正文。正文里没有 @<名字>：在正文里按 --mention 的名字写出 @<名字>，或者去掉这个 mention。
  官方接口认不出正文里的 @<名字>：在名字后面加空格或者标点，不要写在链接、邮箱或代码里。要 @ 的人里不止一个人叫 <名字>：分不清正文里的
    @<名字> 是谁，换一种说法，或者分成几条发。要 @ 的人里，<名字> 和 <名字> 的 ID 相同：核对 --mention 的 ID，一个人只写一个名字。
  正文太长，确认卡片放不下：缩短正文后重新提交。确认卡片没有发出去：稍后重试，不要把它当成已经起草或已经发送。
  本话题没有 ID 以 … 开头的草稿：核对 reply 或 send 输出的草稿 ID；只能撤回这个话题里起草的草稿。有多个草稿的 ID 以 … 开头：写完整的 ID。
  这份草稿正在发送，不能撤回；这份草稿已经发出，不能撤回：消息已经或正在以所有者身份发出，告诉所有者。
  所有者点过「发送」但没有发出去、或者发送没有结果，不能撤回：由所有者在卡片上重试或者点「不发」。发送没有结果时消息可能已经发出，
    不要重新起草同样的内容。这份草稿已经不发了，不用撤回：什么都不用做。
  所有者正在修改这份草稿，不能撤回：等所有者改完发送或者取消修改，不要反复重试。
  读不到 <路径>、<路径> 不是文件：核对路径。超过每个附件 20 MB 的上限、附件加起来超过每份草稿 50 MB 的上限：压缩、拆开，或者改发文档链接。
  图片 … 超过 7.5 MB、… 不是 PNG、JPEG、GIF、WebP 或 BMP 图片：改用 --file 发送。
  正文里没有链接，没有可以开放权限的文档：在正文里写上文档链接，或者去掉 --doc-access。
  没有在线的机器提供所有者通道：提供它的那台机器的客户端不在线，或者还没有机器在 client.json 里配置 ownerChannel。告诉所有者，Agent 不能自己绕过。
  所有者通道同时由几台机器提供：配置有误，告诉所有者让其中只留一台。
  <机器名> 的 Bridge 客户端不在线：告诉所有者检查那台机器的客户端。<机器名> 的 Bridge 客户端没有配置所有者通道：告诉所有者检查那台机器的 client.json。
  所有者通道没有响应、所有者通道出错：告诉所有者检查所有者通道，带上它给的原因；确认恢复后再试。所有者通道拒绝了这次请求或发送：按它给的说明处理，不要反复重试。
  消息或聊天不存在、当前账号不在聊天里等所有者通道的拒绝：重新核对 ID 和当前账号可见的消息，不要换 ID 猜测。
  其他拒绝：按 Bridge 输出的原因改正后再试；原因保持不变时不要反复提交。
`;
type Op = keyof MessageOps;
// An --image or --file as given: its kind and its path on this machine.
type Given = { kind: 'image' | 'file'; path: string };
type Parsed = { agent?: string } & Omit<MessageRequest, 'attachments' | 'docAccess'> & {
    op?: string;
    id?: string;
    json: boolean;
    help?: boolean;
    files?: Given[];
    docAccess?: string;
  };
const ops: Op[] = ['attach', 'reply', 'send', 'withdraw'];
// The start of a draft's id that the command prints and withdraw accepts, as norn schedule shortens the ids of schedules.
const short = (id: string) => id.slice(0, 8);
// Whether v is an operation. The command loads only its own modules and the client's, so it does without oneOf of core.ts.
const isOp = (v: unknown): v is Op => ops.includes(v as Op);
const usageError = (message: string) => Object.assign(Error(message), { usage: true });
// The operation, id and options of args: an option takes the next argument, or what follows its =, whatever it looks like. A mention splits
// at its first = so that a person's displayed name may itself contain one. Images and files keep the order in which they are given.
function parse(args: string[]): Parsed {
  const out: Parsed = { json: false },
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
    if (['--text', '--agent', '--mention', '--image', '--file', '--doc-access'].includes(flag)) {
      const value = eq > 0 ? a.slice(eq + 1) : args[++i];
      if (value == null) throw usageError(flag + ' 缺少值');
      if (flag === '--image' || flag === '--file')
        (out.files ??= []).push({ kind: flag === '--image' ? 'image' : 'file', path: value });
      else if (flag === '--doc-access') out.docAccess = value;
      else if (flag === '--mention') {
        const split = value.indexOf('=');
        if (split <= 0 || split === value.length - 1) throw usageError('--mention 要写成 <用户 ID>=<名字>');
        (out.mentions ??= []).push({ id: value.slice(0, split), name: value.slice(split + 1) });
      } else out[flag.slice(2) as 'text' | 'agent'] = value;
      continue;
    }
    if (a.startsWith('--')) throw usageError('未知的参数：' + a);
    positional.push(a);
  }
  if (positional.length > 2) throw usageError('多余的参数：' + positional.slice(2).join(' '));
  const [op, id] = positional;
  return { ...(op != null && { op }), ...(id != null && { id }), ...out };
}
// The images and files as Bridge takes them: each read on this machine, named by its file name, as base64. Sizes are checked before anything
// is read, with the limits that Bridge checks again.
function attachments(files: Given[]) {
  const found = files.map((f) => {
    let stat;
    try {
      stat = fs.statSync(f.path);
    } catch (e) {
      throw Error(`读不到 ${f.path}：${e.code || e.message}`);
    }
    if (!stat.isFile()) throw Error(`${f.path} 不是文件`);
    return { ...f, name: path.basename(f.path), size: stat.size };
  });
  const refused = oversized(found);
  if (refused) throw Error(refused);
  return found.map((f) => {
    let data;
    try {
      data = fs.readFileSync(f.path).toString('base64');
    } catch (e) {
      throw Error(`读不到 ${f.path}：${e.code || e.message}`);
    }
    return { kind: f.kind, name: f.name, data };
  });
}
// Runs norn message with argv, printing to stdout and stderr; resolves to the exit code. It reaches the client at clientSocket(env).
export async function main(
  argv: string[],
  {
    env = process.env,
    stdout = process.stdout,
    stderr = process.stderr,
  }: { env?: NodeJS.ProcessEnv; stdout?: Output; stderr?: Output } = {},
): Promise<number> {
  try {
    const o = parse(argv);
    if (o.help) {
      stdout.write(usage);
      return 0;
    }
    if (!isOp(o.op)) throw usageError(o.op ? '未知的操作：' + o.op : '缺少操作');
    const op = o.op,
      { json, help, id, agent: requestedAgent, ...fields } = o;
    if (!id) throw usageError(op === 'send' ? '缺少聊天 ID' : op === 'withdraw' ? '缺少草稿 ID' : '缺少消息 ID');
    const drafts = op === 'reply' || op === 'send';
    if (!drafts && fields.text !== undefined) throw usageError('--text 只用于 reply 和 send');
    if (!drafts && fields.mentions !== undefined) throw usageError('--mention 只用于 reply 和 send');
    if (!drafts && fields.files?.some((f) => f.kind === 'image')) throw usageError('--image 只用于 reply 和 send');
    if (!drafts && fields.files !== undefined) throw usageError('--file 只用于 reply 和 send');
    if (!drafts && fields.docAccess !== undefined) throw usageError('--doc-access 只用于 reply 和 send');
    if (fields.docAccess !== undefined && fields.docAccess !== 'view' && fields.docAccess !== 'edit')
      throw usageError('--doc-access 只能是 view 或 edit');
    if (drafts && fields.text === undefined) throw usageError(op + ' 需要 --text');
    const who = await locate(env, requestedAgent);
    const target = op === 'send' ? { chatId: id } : op === 'withdraw' ? { draftId: id } : { messageId: id };
    const { docAccess } = fields,
      carried = {
        ...(fields.files && { attachments: attachments(fields.files) }),
        ...(docAccess && { docAccess: docAccess as 'view' | 'edit' }),
      };
    const body: MessageRequest = {
      ...target,
      ...(drafts && { text: fields.text, mentions: fields.mentions ?? [], ...carried }),
    };
    const r = await send(clientSocket(env), op, body, who);
    const text =
      'input' in r
        ? `已放进话题：${sourceLine(r.input.body, Date.now())}`
        : op === 'withdraw'
          ? `已撤回草稿 ${short(r.delivery.id)}，卡片上写着「Agent 已撤回」`
          : r.judging
            ? '已提交。助手会判断直接发出还是交给所有者确认，结果会通知你。'
            : `已发出确认卡片，草稿 ID ${short(r.delivery.id)}，所有者点「发送」后才会发出`;
    stdout.write((json ? JSON.stringify(r, null, 2) : text) + '\n');
    return 0;
  } catch (e) {
    stderr.write(`norn message: ${e.message}\n${e.usage ? usage : ''}`);
    return e.usage ? 2 : 1;
  }
}
