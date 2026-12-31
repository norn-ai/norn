# 外部插件

本文是[第一版接口](../server/plugin-api.ts)的草案。下文描述约定的行为，当前版本还不能安装插件。

插件是所有者单独安装的一份代码。它可以接收已发生的事件，在操作前补充文字或拒绝操作，调用 norn 的动作，提供自己的命令和 HTTP 接口，并维护自己的设置和数据。每个插件由一个独立的 Node.js 进程运行。控制面和插件之间只传 JSON 数据，调用都是异步的。

只安装可信的代码。进程隔离能让控制面在插件崩溃或死循环时继续工作。两者使用同一个系统账号，没有权限隔离，安装插件等同于授予控制面访问权限。插件只在自己的数据目录写记录，通过公开动作访问 norn，不加载控制面的类，不读写它的状态文件或数据库。

## 写一个插件

例如要让 Agent 和所有者都能查看安装后打开过多少个话题，可以在一个空目录里放两个文件。先写清单 `plugin.json`。

```json
{
  "apiVersion": 1,
  "name": "topic-counter",
  "entry": "index.mjs",
  "commands": ["count-topics"],
  "http": [{ "prefix": "topic-count", "auth": "bearer" }],
  "events": ["topic.opened"]
}
```

入口 `index.mjs` 默认导出一个异步函数。这个例子按话题去重，统计自安装以来接到过打开事件的不同话题数。相同事件交两次也只算一次。

```js
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

export default async function start({ dataDir }) {
  const db = new DatabaseSync(join(dataDir, 'count.db'));
  db.exec('CREATE TABLE IF NOT EXISTS seen (topicId TEXT PRIMARY KEY)');
  const count = () => db.prepare('SELECT count(*) AS count FROM seen').get();
  return {
    async event(event) {
      if (event.type === 'topic.opened') {
        db.prepare('INSERT OR IGNORE INTO seen VALUES (?)').run(event.topicId);
      }
    },
    async command({ argv, caller }) {
      if (argv.includes('--help') || argv.includes('-h')) {
        return { exitCode: 0, text: 'norn count-topics [--json]', result: null };
      }
      if (!caller?.privateOutput) return { exitCode: 1, text: '只能在所有者单聊中查看。' };
      const result = count();
      return { exitCode: 0, text: String(result.count), result };
    },
    async http({ method, path }) {
      if (method === 'GET' && path === '/api/topic-count') return { status: 200, body: count() };
      return { status: 404, body: { error: '接口不存在' } };
    },
    async stop() {
      db.close();
    },
  };
}
```

入口也会收到 `actions`。例如 `await actions['GET /api/settings']()` 返回本插件的 `{settings}`。用到一项设置时读当时的 `value`。定时器由插件自己设置，进程退出前要保存下次检查需要的数据。把长时间的工作写入本地队列后就可以结束事件处理。进程可能突然退出，不能等到 `stop` 才保存记录。

## 安装、查看、更新和卸载

用控制面的访问密钥调用以下接口，鉴权方式见 [HTTP 接口](api.md)。安装包与 [skill 导入](api.md#skill-的管理接口)一样，`files` 的键是包内相对路径，值是文件字节的 base64。包中要有根目录的 `plugin.json`、入口和它需要的全部依赖。控制面不会执行安装脚本。

| 接口 | 请求 | 成功时的结果 |
| --- | --- | --- |
| `POST /api/plugins/import` | `{name, files}` | 返回 `PluginInfo`，首次安装即启用。同名时整包更新并重新加载。 |
| `GET /api/plugins` | 无 | `{plugins: PluginInfo[]}`，每项含清单、开关、运行状态、读取位置和最近的错误、跳过记录。 |
| `GET /api/plugins/read?name=topic-counter` | 无 | `{name, files}`，可在更新前备份和比对。数据目录不在包里。 |
| `POST /api/plugins/remove` | `{name}` | `{ok: true}`，停用并移除包、登记和开关。保留数据目录。 |

例如将示例目录下两个文件分别编码，按 `{"name":"topic-counter","files":{"plugin.json":"…","index.mjs":"…"}}` 上传。用列表确认 `running` 为真，之后在所有者单聊的话题中运行 `norn count-topics --json`。

- 包名和清单的 `name` 必须一致。名称和命令按设置键的字符规则命名，包名最多 57 个字符，给开关键留出前缀。入口和文件路径必须在包内。版本不认识、路径或清单无效、声明缺少处理函数时拒绝加载。同一接口版本只增加可选能力，已有字段含义不变。
- 两个命令不能同名，两个 HTTP 前缀不能覆盖同一路径，已有的内置名称也受保护。HTTP 前缀按完整路径段匹配，例如 `topic-count` 匹配 `/api/topic-count` 和它的子路径，不匹配 `/api/topic-counter`。设置来源和设置键不能占用别的登记。验证失败时保留原版。
- norn 自动在[设置](api.md#设置)里登记 `plugin-topic-counter`，取值为 `on` 和 `off`。清单的 `settings` 写现有的 `{key, name, about, values, default}` 数组，`source` 是包名。新增开关只改这个数组。内置模块也能用同样的命令和设置登记方式。
- 关掉时立即停止接收新请求和新动作，取消拦截和匹配条件，撤回还在排队的输入，再停止进程。数据、设置值和已经收下的输入凭据保留。关闭期间不积累新的普通事件。已经接受的输入仍要结算，重新启用后可读到结果。重新启用时用当前状态核对自己的记录。
- 更新会保留原开关值、数据目录和读取位置。norn 保留上一版，新版启动失败时恢复上一版的包、登记和开关并报告。包的回退不会回滚插件写过的数据，插件需要让上一版仍能读到启动期间的数据。数据目录随控制面的 `state` 备份。更新或卸载无需重启控制面，不中断正在进行的会话。

## 命令和 HTTP 请求怎样到达插件

机器上的命令入口遇到插件命令时，统一转发名称和原始 `argv`。例如 `norn count-topics --json` 交给 `command` 的是 `name: 'count-topics'` 和 `argv: ['--json']`。空参数、重复选项、空格、顺序和 `--选项=值` 的写法都保留。机器只负责按现有方式定位 Agent，身份单独传递。命令入口和机器客户端都不维护插件名称或子命令清单。引入通用转发时升级一次机器协议，以后加名称、子命令、参数或返回字段都不升版本。

插件返回 `{exitCode: 0, text, result}`，普通输出用 `text`，`--json` 用完整的 `result`。失败返回 `{exitCode, text}`，拒绝或运行错误用 1，用法错误用 2。只有帮助请求允许没有会话，这时 `caller` 为 `null`，不能执行动作。身份由 norn 判定，不能用参数里的话题 ID 声明自己的权限。

| `caller` 字段 | 插件可以据此判断什么 |
| --- | --- |
| `session`、`kind` | 实际执行命令的会话，以及它属于话题、后台会话、自动化任务运行还是接口运行。 |
| `topicId` | 话题本身或沿后台提问和交办关系追溯到的最初话题。后来追加消息的人不改变归属。找不到时省略。 |
| `turnSender`、`actingMember` | `owner` 表示已确认的所有者发言。混合发言、排队或待确认的成员消息按 `member` 处理。仅有待确认的所有者消息是 `pending`，无明确发言是 `unknown`。后两者都不能作为授权。续写和无法确认发送人时仍能判断是否在替成员做事。后台会话按来源话题判断。 |
| `inDirectChat`、`privateOutput` | 前者说明所在聊天，独立运行按绑定判断。后者检查回复的全部去向，包括嵌套转交。即使群里只有所有者能提问，回复会到群里也为假。 |

HTTP 前缀的 `auth` 设为 `bearer` 时只接受访问密钥，`authorized` 也接受管理台登录，沿用原有跨站请求检查。norn 鉴权后传 `{method, path, body?}`，路径保留查询串，凭证不转交。插件返回 `{status, body}`，业务错误和成功结果都原样返回。加子路径或 JSON 字段只改插件。

## 事件、拦截和出错时的行为

**事件按提交顺序处理。** 从首次启用开始，`tasks.db` 为每个插件保留独立的读取位置。`cursor` 是稳定的事件编号，允许有间隔。`at` 是发生时间，单位为毫秒。插件把这个编号与自己的改动一起提交。处理函数成功返回后 norn 才推进位置，控制面在两次提交之间退出时会重交同一编号。订阅了整类事件又是输入提交方时也只记一个事件。

事件与来源变更必须一起持久化。SQLite 记录在同一事务写入事件。话题和链接目前另存于 `state.json`，单独在保存后再发事件会漏。需要在同一次原子保存中写入带稳定编号的待转交事件，再按序去重写入 `tasks.db`，完成前不能让后续变更越过它。启动时先完成未转交的记录。这个要求也适用于关闭话题和送达链接。

**拦截点只影响眼前的操作。** 每次触发调用一次，不重放。多个插件按名称排序，附注依次拼接，拒绝或通知取第一个有效决定。时限由参与同一次操作的全部插件共享。插件停用、崩溃、超时、抛错或回答无效时放行，迟到的回答丢弃。插件不能通过超时撤销已经完成的操作。

| 拦截点 | 时限和结果 |
| --- | --- |
| `beforeTurn` | 1 秒。在输入将开始一轮时补充 `note`，只给 Agent，原话、记录和对话预览不变。 |
| `beforeCommandResult` | 1 秒。在成功的 norn 命令返回前补充 `note`。命令已经生效，不能拒绝或改写结果。 |
| `beforeNotice` | 1 秒。含本插件输入的一轮失败时可提供通知文字和去重键。成功一轮或换键后重新通知，有人参与时仍给出解释。群里只写错误类别。 |
| `beforeCommand` | 机器先按 `commandWatch` 下发的条件匹配。仅命中时进入 `checkCommand` 和 `stopCommand`，从识别调用方开始共 4 秒。 |

**故障只影响相应的插件。** 入口有 10 秒启动，正常停止最多等 5 秒。进程崩溃或无响应时由控制面重启，接着上次的位置交付。事件每次最多处理 30 秒，超时、异常或处理中崩溃计为失败。连续 5 次失败后持久记录插件名、编号和原因，通知所有者，再跳过这一条。正常停机和换版不计失败。

命令和 HTTP 请求先等本插件处理完请求到达前已提交的订阅事件，避免新话题先查到空的归属。等待和处理共 30 秒。请求可以并发，超时或失联不自动重试。插件不可用时命令报错，已登记但暂时不可用的接口返回 503，超时返回 504，未登记的路径返回 404。一次动作最多 10 秒，也受所在回调剩余时间限制。独立动作没有先后保证，依赖前一次结果时要等待它完成。

## 交给会话的输入

用 `actions.send` 传 `{id, text}` 和一个目标。指定 `session` 只交给这一个会话，`topicId` 交给话题当前的会话，`bindingId` 使用聊天配置的会话，必要时启动它。关闭的话题不会被重新打开。norn 在接收时检查目标、可见范围和交付条件，和写入收件箱一起完成。插件输入不算所有者发言。

- `onlyWhenIdle: true` 要求机器可达、会话空闲、无交接、审批或其他输入在等。空闲退出后能恢复的会话也算空闲。不满足就立即拒绝，不排队。何时再试由插件决定。
- `ownerOnly: true` 要求回复只到所有者。norn 追溯所有回复路径，无法确认也拒绝。排队期间权限变化，在交给 Agent 前重新核对，不再符合的撤回。
- 接受后返回 `{created, session, topicId?, acceptedAt, privateOutput}`。同一插件名下，同一个 ID 只接收一次，跨重启、换版和撤回都有效。重发同一请求返回原凭据和 `created: false`。拒绝不占 ID。超时不代表拒绝，可以用 `inputAcceptedAt({id})` 核对，或按相同 ID 重发原请求。
- `withdraw({inputs})` 按排队顺序返回实际收回的 ID。正在交、已经交给 Agent 或已经结算的输入收不回。重复撤回不产生新结果。
- 即使没有订阅，提交输入的插件也通过 `event` 收到最终的 `turn.ended` 或 `failed`。前者区分完成、取消、无法确认和上游错误，带可用的最终回复。后者沿用[会话层](sessions.md#输入和结果)的失败原因，撤回对应 `withdrawn`。一轮可合并多个输入，`inputs` 只列本插件的原始 ID。插件必须提供事件处理函数才能提交输入。

| `send` 拒绝码 | 原因 |
| --- | --- |
| `invalid_params`、`id_conflict` | 参数无效，或同一 ID 已用来交另一份请求。 |
| `session_not_found`、`unknown_topic`、`unknown_binding` | 找不到指定的会话、话题或绑定。 |
| `closed`、`topic_not_live` | 会话已关闭，或话题不可接收，包括已经报告结束。 |
| `starting`、`machine_offline` | 绑定的会话还在启动，或机器停用、离线、运行时不可达。 |
| `busy`、`pending` | 正在工作或交接，或有输入、请求、回答等待处理。 |
| `private_output_required` | 回复可能到群里，或去向无法核实。 |

## 新增功能时要改哪些文件

以新增 `norn goal` 的提交 `3e6d720` 为例，通用接口可用后，以下七处都无需随这个命令再改。检验时可只更新示例插件，给清单增加一个命令和一项设置，改入口读取这个设置。原机器客户端应能执行新命令，控制面显示新设置，norn 的提交和机器协议版本保持不变。

| 原来要改的模块 | 已有的通用接口 |
| --- | --- |
| `machines` | 所有插件共用一种转发请求，名称和参数是数据。 |
| `releases` | 命令入口统一转发，无需为每个插件导入模块。 |
| `asks` | 后台调用的 `caller.topicId` 已追溯到最初话题。 |
| `tasks` | `topic.opened`、`beforeCommandResult` 和 `privateOutput` 覆盖继承、结束提示和回复去向。 |
| `topics` | `topics({since, limit, offset})` 提供活动时间和近期消息。 |
| `schedules` | `caller.kind` 和 `inDirectChat` 标明独立运行及其聊天。 |
| `server` | 清单登记名称、入口和设置，插件使用自己的数据目录。 |

## 用五个用途检验接口

### 1. 跨话题的任务

插件登记命令 `goal` 和只接受访问密钥的 HTTP 前缀 `goals`。沿用 [norn goal](goals.md) 和 [GET /api/goals 及其写接口](api.md#跨话题的任务) 的字段、状态码和路径，包含 `todos/done` 的条件更新和 409。插件自己的库记录任务、待办、负责关系、操作历史和变化。新增待办字段、调整时间或新增命令只改插件。norn 不发布任务变化事件。

| 现有依赖 | 插件怎样完成原来的工作 |
| --- | --- |
| `command.ts` 的 socket、`sender`、`locate` 和输出，`agent-goals.ts` 的 `Commands` | 清单和 `command` 收到原始参数及可信调用方。解析、帮助、权限规则和显示文字都在插件内。 |
| `topicOf`、`askOf`、`originTopic`、`inDirectChat` | 用 `caller.kind`、`session`、`topicId` 和 `inDirectChat`。后台只能操作来源话题所属的任务，独立运行按实际绑定判断。 |
| `turnSender`、`actingMember`、`ownerTurn`、`retryOwner` | 用同名调用方事实。指定或取消负责要求本人在单聊话题明确发言且回复私密。待确认时提示稍后重试，写入时在插件事务里核对待办和任务。 |
| `privateOutput`、`replyFollowers`、`topicOfConsumer` 和后台链查询 | norn 给出 `privateOutput`。插件据此隐藏其他话题待办和单聊信息，交付私密输入还须用 `ownerOnly`。 |
| `find`、`chats.of`、`residentSessions.holds`、`topicsOf`、`current`、`directBindings`、`hasResident` | `GET /api/state` 的 `bindings` 和 `topics` 保留应用、聊天类型、启用状态、创建时间和原有配置。插件按原规则计算归属，区分实际作决定的会话与来源话题。 |
| `TopicViews.activity`、`recentMessages`、`places` 和 `FeishuLinks.cached` | `topics({since, limit, offset})` 返回近期话题和消息，`topics({topicIds})` 批量取缓存位置、链接和最后一条消息。插件合入任务名称和会话标签。 |
| `ApiPending.list` 和待确认项的后台追溯 | `GET /api/pending` 保留 `items` 和 `missing`，动作结果为每项补充能确定的来源 `topicId`。插件读取时合并，决定仍走原接口。 |
| `AgentTasks.hooks.opened`、`endNote` | `topic.opened` 携带开话题的一方，覆盖 `open` 和带聊天的 `ask`。插件按派出方当时的归属继承。`beforeCommandResult` 在 `task end` 成功时附上可见的未完成项。 |
| `Topics.onActivity`、`finalReply`、`isSilentReply` | `message.received` 取所有者原话，`turn.ended` 取最终回复及截断标志，完整静默回复不计变化。`topic.closed` 取消负责关系，重开不恢复。 |
| `TaskRefs.onDelivered`、`holderOf` 和后台来源 | `ref.delivered` 带原链接、送达时间和来源话题，后台链接也能归入正确的话题。 |
| `ready`、话题队列、`sessionOf`、在线检查、结束报告和待回复检查 | 插件定时核对归属，向负责话题用 `topicId`，向单聊常驻 Agent 用 `bindingId`，都以 `onlyWhenIdle` 和 `ownerOnly` 调用 `send`。 |
| `sessions.send`、`inputAcceptedAt`、`Topics.withdraw` | 使用收件凭据、`inputAcceptedAt` 和 `withdraw`。先在本地记录准备交的 ID，重启后核对接收时间，避免把未送达误算为已送达。 |
| `failWake` 和 `onActivity` 同步返回的重试标记 | `turn.ended` 和 `failed` 驱动恢复变化和安排重试，主动停止不重试。`beforeNotice` 按本地输入记录决定提示内容和去重键，避免依赖事件处理的快慢。 |
| `store.ts`、`values.ts`、`wakes.ts` 的 SQLite、UUID、参数校验，`wake-text.ts`、`waiting-note.ts` 的单行格式和静默标记 | 在 `dataDir` 用 Node.js 的 SQLite 和 UUID，插件自己校验并编写文字，遵守现有的 `[[NORN_SILENT]]` 约定。`wake-times.ts` 只用本地数据。 |
| 控制面接线、周期调用、设置和日志 | `PluginEntry` 启动插件自己的定时器，`stop` 清理。自动开关控制整个插件。若要保留单独暂停常驻 Agent 跟进的能力，由清单声明独立选项，经 `GET /api/settings` 读取。插件记录诊断，故障由宿主报告。 |

整体迁移时先停止旧写入，从数据库副本导入任务记录到插件目录，核对条数和内容，再安装插件。保留旧表供回滚，不导入旧的提醒节奏。迁移期间命令和网页暂不可用。首次启用的时段和总览由插件决定。插件的命令说明随插件交付，部署时并入使用说明。

### 2. 一轮开始时附上待办

只用 `beforeTurn`。插件按 `topicId` 查自己的库，仅列原话题提出、仍在等所有者的待办。根据 `openedByOwner`、`sender`、`text` 和 `plugin` 排除成员发起、斜杠命令和自己提交的输入。把所有者原话中能唯一匹配的已答问题略去，返回 `{note}`。无需事件和动作。

### 3. 执行命令前先读知识条目

只用 `beforeCommand` 和两个读取动作。`commandWatch` 分页读 `GET /api/knowledge/entries` 的有效条目，把 `commands` 转成 `{id, words}`。机器每 20 秒刷新，等待上限 3 秒，按[现有分词规则](knowledge.md#命令怎么写怎么算匹配)在本地匹配，未命中不访问控制面。命中只传调用方、上下文和去重后的 ID，命令原文留在机器上。

`checkCommand` 用当前会话的 `norn knowledge read` 核对可见性和版本，返回 `{stops}`，不记已读。`stopCommand` 再核对一次，串行判断并记录会话、上下文、条目版本和时间，返回 `{reason}`。条目失效、不可访问或已经读过时不拦。用 `actor` 写入拦截记录，登记 `knowledge/stops` 子路径可保留原查询接口。没有事件订阅。最后一次回答在途中丢失时，可能已经记录已读。

### 4. 同事在群里答复后送回会话

插件通过自己的命令把等待答复的 `caller.session`、应用、群和原消息 ID 保存到本地。收到 `message.received` 后核对发送人、`chatId`、`replyToMessageId` 或线程归属，把答复作为引文，用消息和目标组成稳定 ID，调用 `send`。只能给所有者看的内容加 `ownerOnly`。通过 `turn.ended` 或 `failed` 核对结果。无需拦截点。只能处理 norn 实际能收到的消息，其他来源可经插件自己的 HTTP 接口接收。

### 5. 给新消息选择话题

插件从自己的消息源读取新消息，也能订阅 `message.received`。用 `GET /api/settings` 读取发送模式，`GET /api/topics/context` 列出可接收摘要的话题，带 `topicId` 读取单个话题的来源和草稿。需要 Agent 判断时用 `POST /api/runs` 提交并保存 ID，之后用 `GET /api/runs/<id>` 取结果。按话题和消息批次生成稳定的 `key`，用 `POST /api/topics/digest` 交 `{topicId, key, text}`。沿用原有的来源说明、群成员限制、去重和撤回规则。只限所有者的材料用带 `ownerOnly` 的 `send`。交付结果同样由 `turn.ended` 或 `failed` 送回，无需拦截点。
