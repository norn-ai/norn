# 外部插件

[第一版接口的完整类型](../plugin-host/api.ts)独立于 norn 的内部模块。清单中的 `apiVersion` 填 `1`。

插件是所有者单独安装的一份代码。它可以接收已发生的事件，在一轮开始前或命令成功后补充文字，调用 norn 的动作，提供自己的命令和 HTTP 接口，并维护自己的设置和数据。每个插件由一个独立的 Node.js 进程运行。控制面和插件之间只传 JSON 数据，调用都是异步的。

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

入口也会收到 `actions`。启动时可以用 `api` 读取已生效的配置。新清单的设置在启动成功后才登记，写请求和输入动作也从这时起可用。例如 `await actions.api({method: 'GET', path: '/api/settings'})` 返回 `{status, body}`，在 `body.settings` 中按来源和键查找设置。用到一项设置时读当时的 `value`。定时器由插件自己设置，进程退出前要保存下次检查需要的数据。把长时间的工作写入本地队列后就可以结束事件处理。进程可能突然退出，不能等到 `stop` 才保存记录。

## 安装、查看、更新和卸载

用控制面的访问密钥调用以下接口，鉴权方式见 [HTTP 接口](api.md)。安装包与 [skill 导入](api.md#skill-的管理接口)一样，`files` 的键是包内相对路径，值是文件字节的 base64。包中要有根目录的 `plugin.json`、入口和它需要的全部依赖。控制面不会执行安装脚本。

| 接口 | 请求 | 成功时的结果 |
| --- | --- | --- |
| `POST /api/plugins/import` | `{name, files}` | 返回 `PluginInfo`，首次安装即启用。同名时整包更新并重新加载。 |
| `GET /api/plugins` | 无 | `{plugins: PluginInfo[]}`，每项含清单、开关、运行状态、读取位置和最近的错误、跳过记录。 |
| `GET /api/plugins/read?name=topic-counter` | 无 | `{name, files}`，可在更新前备份和比对。数据目录不在包里。 |
| `POST /api/plugins/remove` | `{name}` | `{ok: true}`，停用并移除包、登记和开关。保留数据目录。 |

在示例目录里运行以下命令。环境变量 `NORN_URL` 指向控制面，`NORN_KEY` 由安装者提供。安装包解码后最多 32 MiB。

```sh
node --input-type=module <<'JS'
import { readFileSync } from 'node:fs';

const files = Object.fromEntries(
  ['plugin.json', 'index.mjs'].map((name) => [name, readFileSync(name).toString('base64')]),
);
const response = await fetch(new URL('/api/plugins/import', process.env.NORN_URL), {
  method: 'POST',
  headers: { authorization: 'Bearer ' + process.env.NORN_KEY, 'content-type': 'application/json' },
  body: JSON.stringify({ name: 'topic-counter', files }),
  signal: AbortSignal.timeout(30000),
});
console.log(await response.json());
if (!response.ok) process.exitCode = 1;
JS
```

用列表确认 `running` 为真，之后在所有者单聊的话题中运行 `norn count-topics --json`。

- 包名和清单的 `name` 必须一致。名称和命令按设置键的字符规则命名，包名最多 57 个字符，给开关键留出前缀。入口和文件路径必须在包内。版本不认识、路径或清单无效、声明缺少处理函数时拒绝加载。同一接口版本只增加可选能力，已有字段含义不变。
- 两个命令不能同名，两个 HTTP 前缀不能覆盖同一路径，已有的内置名称也受保护。HTTP 前缀按完整路径段匹配，例如 `topic-count` 匹配 `/api/topic-count` 和它的子路径，不匹配 `/api/topic-counter`。设置来源和设置键不能占用别的登记。验证失败时保留原版。
- norn 自动在[设置](api.md#设置)里登记 `plugin-topic-counter`，取值为 `on` 和 `off`。清单的 `settings` 写现有的 `{key, name, about, values, default}` 数组，`source` 是包名。新增开关只改这个数组。内置模块也能用同样的命令和设置登记方式。
- 关掉时立即停止接收新请求和新动作，取消拦截，撤回还在排队的输入，再停止进程。数据、设置值和已经收下的输入凭据保留。关闭期间不积累新的普通事件。已经接受的输入仍要结算，重新启用后可读到结果。重新启用时用当前状态核对自己的记录。
- 更新会保留原开关值、数据目录和读取位置。停用期间上传新版，等到重新启用时才启动和检查入口。norn 保留上一版。新版从未成功启动过时，启动失败才会自动回退并报告。已启动过的版本可能更新了数据格式，之后启动失败只报告和重试。包的回退不会回滚插件写过的数据，插件需要让上一版仍能读到启动期间的数据。数据目录随控制面的 `state` 备份。更新或卸载无需重启控制面，不中断正在进行的会话。

## 命令和 HTTP 请求怎样到达插件

`norn --help` 列出已安装插件的命令并标出已停用的命令，控制面不可达时只显示内置命令。机器上的命令入口遇到插件命令时，统一转发名称和原始 `argv`。例如 `norn count-topics --json` 交给 `command` 的是 `name: 'count-topics'` 和 `argv: ['--json']`。空参数、重复选项、空格、顺序和 `--选项=值` 的写法都保留。机器按现有方式定位 Agent，支持 `--agent 值` 和 `--agent=值`，身份单独传递。命令入口和机器客户端都不维护插件名称或子命令清单。引入通用转发时升级一次机器协议，以后加名称、子命令、参数或返回字段都不升版本。

插件返回 `{exitCode: 0, text, result}`，普通输出用 `text`，`--json` 用完整的 `result`。插件命令的附注写到标准错误，标准输出仍是完整结果。失败返回 `{exitCode, text}`，拒绝或运行错误用 1，用法错误用 2。只有帮助请求允许没有会话，这时 `caller` 为 `null`。插件应只返回用法，不能把帮助请求视作所有者授权。身份由 norn 判定，不能用参数里的话题 ID 声明自己的权限。

| `caller` 字段 | 插件可以据此判断什么 |
| --- | --- |
| `session`、`kind` | 实际执行命令的会话，以及它属于话题、后台会话、自动化任务运行还是接口运行。 |
| `topicId` | 话题本身或沿后台提问和交办关系追溯到的最初话题。后来追加消息的人不改变归属。找不到时省略。 |
| `turnSender`、`actingMember` | `owner` 表示已确认的所有者发言。混合发言、排队或待确认的成员消息按 `member` 处理。仅有待确认的所有者消息是 `pending`，无明确发言是 `unknown`。后两者都不能作为授权。续写和无法确认发送人时仍能判断是否在替成员做事。后台会话按来源话题判断。 |
| `inDirectChat`、`privateOutput` | 前者说明所在聊天，独立运行按绑定判断。后者检查回复的全部去向，包括嵌套转交。即使群里只有所有者能提问，回复会到群里也为假。 |

HTTP 前缀的 `auth` 设为 `bearer` 时只接受访问密钥，`authorized` 也接受管理台登录，沿用原有跨站请求检查。norn 鉴权后传 `{method, path, body?}`，路径保留查询串，凭证不转交。插件返回 `{status, body}`，业务错误和成功结果都原样返回。加子路径或 JSON 字段只改插件。

## 事件、拦截和出错时的行为

| 事件 | 什么时候收到 |
| --- | --- |
| `topic.opened` | 新建话题记录时。由会话命令开出时带调用方信息。 |
| `topic.closed` | 话题转为关闭状态时。 |
| `message.received` | 已绑定聊天里应用收到的每条消息，包括 norn 不处理的消息。按应用和消息 ID 去重。已发布的去重键至少保留七天，启动和每日清理时跳过仍待路由的消息。只有归入话题时才有 `topicId`。同时提供聊天、正文、可用的发送人和引用关系。内部生成的输入在记入任务时带上 `source`。 |
| `message.recorded` | 消息首次记为话题输入时，带 `topicId`、`messageId` 和记录的 `role`（`owner`、`member`、`agent`、`bridge` 或 `schedule`）。等待会话启动的消息可能稍后才记入，直接执行的控制命令不会记入。 |
| `ref.delivered` | 链接的持有方收到外部事件时。后台会话持有的链接用最初来源话题的 `topicId`。 |
| `turn.ended` | 一轮结束时，包含结果、错误和可用的最终回复。 |
| `input.failed` | 输入未能交给 Agent 处理时，含原因。 |

`turn.ended` 和 `input.failed` 的 `session`、`kind` 与 `PluginCaller` 一致，标明实际会话及其类型。话题当前会话（`topic`）带本话题的 `topicId`，后台会话（`ask`）能追溯到来源时带最初的话题 ID。定时任务运行（`schedule`）和接口运行（`run`）没有话题 ID。

**事件按提交顺序处理。** 从首次启用开始，`tasks.db` 为每个插件保留独立的读取位置。`cursor` 是稳定的事件编号，允许有间隔。`at` 是发生时间，单位为毫秒。插件把这个编号与自己的改动一起提交。处理函数成功返回后 norn 才推进位置，控制面在两次提交之间退出时会重交同一编号。订阅了整类事件又是输入提交方时也只记一个事件。

事件与来源变更必须一起持久化。SQLite 记录在同一事务写入事件。话题和链接目前另存于 `state.json`，单独在保存后再发事件会漏。norn 在同一次原子保存中写入带稳定编号的待转交事件，再按序去重写入 `tasks.db`，完成前不能让后续变更越过它。遇到 SQLite 写锁时，保存立即返回，norn 定时重试已保存的部分，插件命令和 HTTP 请求在各自的时限内等待补交。重启时先补交未转交的记录。这个要求也适用于关闭话题和送达链接。

**只有一个拦截点 `note`。** 输入将开始一轮时，`when` 为 `turn`。一条 norn 命令成功后，`when` 为 `command`。返回 `{note}` 给 Agent 补充文字，原话和对话预览保持不变。每次触发调用一次，不重放。命令附注的 `name` 是命令名，`op` 是内置操作名或插件命令的 `run`，`result` 是原始结果。没有会话身份的命令不会触发附注。计算调用方信息出错时，norn 记下错误，内置命令照常执行并略过附注，需要会话身份的插件命令则拒绝执行。插件可以并行回答，附注按插件名排序拼接，共用 1 秒时限。未运行、超时、抛错或回答无效时略过，原操作照常完成。

**故障只影响相应的插件。** 控制面同步登记清单和订阅，后台启动插件进程，不等进程就绪才监听。不合格的包单独标记为 `invalid: true`，清单只保留名称，`lastError` 说明原因，所有者会收到通知。入口有 10 秒启动，正常停止最多等 5 秒。进程退出、事件处理超时或进程未响应存活检查时，控制面重启进程，接着上次的位置交付。控制面每 10 秒检查一次存活状态，等候回答最多 10 秒。连续退出时首次通知所有者，稳定运行一分钟后重新计数。插件的标准输出和标准错误按行进入控制面日志，每行带包名，最多保留 2000 个字符。事件每次最多处理 30 秒，超时、异常或处理中崩溃计为失败。前四次失败后分别等待约 1、2、5、10 秒，同一插件后续事件按序等待。关停和换版可立即打断等待。连续 5 次失败后持久记录插件名、编号和原因，通知所有者，再跳过这一条。正常停机和换版不计失败。

命令和 HTTP 请求在启动或换版期间等待就绪，回退后由仍提供原接口的上一版接手。再等本插件处理完请求到达前已提交的订阅事件，避免新话题先查到空的归属。所有等待和处理共 30 秒。已停用或已启动失败的插件立即拒绝请求。请求可以并发，超时或失联不自动重试。附注、命令和 HTTP 请求超时只放弃这次回答，进程会继续运行，已经提交的更改不会撤销。插件不可用时命令报错，已登记但暂时不可用的接口返回 503，超时返回 504，未登记的路径返回 404。动作通过异步请求执行。独立动作没有先后保证，依赖前一次结果时要等待它完成。

`actions.api({method, path, body})` 在控制面内按访问密钥权限调用[现有 JSON 接口](api.md)，不向插件传递密钥。路径以 `/api/` 开头，可以包含查询串。HTTP 出错也返回 `{status, body}`。登录、下载和头像等非业务 JSON 路径不适用。不要在事件处理函数内等待自己提供的 HTTP 接口，该请求会等这条事件完成。

## 交给会话的输入

用 `actions.send` 传 `{id, text}` 和一个目标。指定 `session` 只交给这一个会话，`topicId` 交给话题当前的会话，`bindingId` 使用聊天配置的会话，必要时启动它。关闭的话题不会被重新打开。norn 在接收时检查目标、可见范围和交付条件，和写入收件箱一起完成。插件输入不算所有者发言。只有插件输入的一轮失败时，同一个错误在成功之前只通知一次。有人参与的一轮照常说明，后续自动重试也计入这次通知。

- `onlyWhenIdle: true` 要求机器可达、会话空闲、无交接、审批或其他输入在等。空闲退出后能恢复的会话也算空闲。不满足就立即拒绝，不排队。何时再试由插件决定。
- `ownerOnly: true` 要求回复只到所有者。norn 追溯所有回复路径，无法确认也拒绝。排队期间权限变化，在交给 Agent 前重新核对，不再符合的撤回。
- 接受后返回 `{created, session, topicId?, acceptedAt, privateOutput}`。同一插件名下，同一个 ID 只接收一次，跨重启、换版和撤回都有效。重发同一请求返回原凭据和 `created: false`。拒绝不占 ID。超时不代表拒绝，按相同 ID 重发原请求。
- `withdraw({inputs})` 按排队顺序返回实际收回的 ID。正在交、已经交给 Agent 或已经结算的输入收不回。重复撤回不产生新结果。
- 即使没有订阅，提交输入的插件也通过 `event` 收到最终的 `turn.ended` 或 `input.failed`。前者区分完成、取消、无法确认和上游错误，带可用的最终回复。后者沿用[会话层](sessions.md#输入和结果)的失败原因，撤回对应 `withdrawn`。一轮可合并多个输入，`inputs` 只列本插件的原始 ID。插件必须提供事件处理函数才能提交输入。

| `send` 拒绝码 | 原因 |
| --- | --- |
| `invalid_params`、`id_conflict` | 参数无效，或同一 ID 已用来交另一份请求。 |
| `session_not_found`、`unknown_topic`、`unknown_binding` | 找不到指定的会话、话题或绑定。 |
| `closed`、`topic_not_live` | 会话已关闭，或话题不可接收，包括已经报告结束。 |
| `starting`、`machine_offline` | 绑定的会话还在启动，或机器停用、离线、运行时不可达。 |
| `busy`、`pending` | 正在工作或交接，或有输入、请求、回答等待处理。 |
| `private_output_required` | 回复可能到群里，或去向无法核实。 |

## 新增功能时要改哪些文件

插件增加命令时，以下七处都无需修改。[换版测试](../plugin-host/install-test.ts)保持同一台机器的客户端在线，只换插件包，给清单增加一个命令和一项设置。原客户端能执行新命令并读到修改后的设置。norn 的代码和协议版本保持不变。

| 原来要改的模块 | 已有的通用接口 |
| --- | --- |
| `machines` | 所有插件共用一种转发请求，名称和参数是数据。 |
| `releases` | 命令入口统一转发，无需为每个插件导入模块。 |
| `asks` | 后台调用的 `caller.topicId` 已追溯到最初话题。 |
| `tasks` | `topic.opened`、`note`（`when: "command"`）和 `privateOutput` 覆盖继承、结束提示和回复去向。 |
| `topics` | `GET /api/topics/activity` 提供活动时间和近期消息。 |
| `schedules` | `caller.kind` 和 `inDirectChat` 标明独立运行及其聊天。 |
| `server` | 清单登记名称、入口和设置，插件使用自己的数据目录。 |

## 用途和接口

### 1. 跨话题的任务

安装这个插件后，用 `norn goal --help` 查看命令，网页经 `/api/goals` 读写。清单登记 `goal`、只接受访问密钥的 `goals` 前缀和跟进选项。插件按调用方判断权限，在自己的数据库保存归属、待办、链接和历史。修改记录的字段、命令和提醒间隔只需更换插件包。

插件用 `topic.opened` 继承派出方的归属，用 `topic.closed` 取消负责关系。它从 `message.recorded` 收集所有者输入，从 `ref.delivered` 收集链接动态，只把 `kind` 为 `topic` 的非静默 `turn.ended` 算作话题进展，按需用 `api` 读位置、近期消息和待确认项。它在本地决定何时用 `send` 交付私密输入，凭 `turn.ended` 和 `input.failed` 确认结果，停用跟进时用 `withdraw` 撤回排队的输入。成功运行 `norn task end` 后，`note` 提示尚未完成的事项。

### 2. 一轮开始时附上待办

只用 `note`（`when: "turn"`）。插件按 `topicId` 查自己的库，仅列原话题提出、仍在等所有者的待办。根据 `openedByOwner`、`sender`、`text` 和 `plugin` 排除成员发起、斜杠命令和自己提交的输入。把所有者原话中能唯一匹配的已答问题略去，返回 `{note}`。无需事件和动作。

### 3. 在运行命令前查阅知识条目

第一版保留 norn 内置的知识库规则。命令与条目的对应关系已经是可编辑的数据。插件无需订阅事件或调用动作，命令成功后的 `note` 也不参与运行前的检查。

### 4. 同事在群里答复后送回会话

插件通过自己的命令把等待答复的 `caller.session`、应用、群和原消息 ID 保存到本地。收到 `message.received` 后核对发送人、`chatId`、`replyToMessageId` 或线程归属，把答复作为引文，用消息和目标组成稳定 ID，调用 `send`。只能给所有者看的内容加 `ownerOnly`。通过 `turn.ended` 或 `input.failed` 核对结果。无需拦截点。能否收到群里没有 @ 机器人的消息取决于应用的权限。群主消息流里没有 `topicId` 的答复也可以按群和引用关系匹配。其他来源可经插件自己的 HTTP 接口接收。

### 5. 给新消息选择话题

插件从自己的消息源读取新消息，也能订阅 `message.received`。以下请求都走 `api`。用 `GET /api/settings` 读取发送模式，`GET /api/topics/context` 列出可接收摘要的话题，带 `topicId` 读取单个话题的来源和草稿。需要 Agent 判断时用 `POST /api/runs` 提交并保存 ID，之后用 `GET /api/runs/<id>` 取结果。按话题和消息批次生成稳定的 `key`，用 `POST /api/topics/digest` 交 `{topicId, key, text}`。沿用原有的来源说明、群成员限制、去重和撤回规则。只限所有者的材料用带 `ownerOnly` 的 `send`。摘要以 HTTP 回答为准，`send` 的结果通过事件送回。无需拦截点。
