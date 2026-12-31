# norn

norn 让人和编程 Agent 在飞书的话题里一起干活。你在飞书里发一条消息，norn 在你的某台开发机上启动一个 Agent（Claude Code、Codex 或 Antigravity），把消息交给它；Agent 在那台机器上读代码、跑命令、改文件，回复发回同一个话题。你在话题里接着说，它接着做。

它适合这样的人：手上有几台开发机，同时推进好几件事，希望在飞书里就能把活交出去、看进展、做决定，而不是守在终端前。

## 能做什么

- **在飞书里给 Agent 派活。** 群聊或私聊里的一条消息就是一个任务，norn 为它开一个话题，选好项目和 Agent，在项目的工作目录（通常是这个话题自己的 Git worktree）里启动 Agent。话题里的后续消息都交给同一个 Agent。
- **私聊管家。** 你和机器人的私聊里常驻一个 Agent。小事它直接查、直接回答；要动手的事它另开话题交给合适的 Agent，那个话题结束或卡住时再告诉你结果。它每天换一个新会话，换之前写一段交接。
- **Agent 以你的身份发消息，但要你点头。** Agent 查到问题原因、需要同事配合时，可以起草一条以你的名义发出的回复，你在卡片上确认后才发出。
- **定时和自动触发的任务。** 每天几点、每个工作日、每 5 分钟，或者群里有别的机器人发消息时，自动启动 Agent 做一件事，例如巡检告警、整理日报。
- **团队知识库。** Agent 在干活前查、在发现被确认的事实或被纠正的做法时写，知识跟着项目走，不靠每个 Agent 自己记。
- **Skill 平台。** 部署、排障、团队约定这类做法作为 skill 存在 norn 里，常用的预先装到每台机器，其余的 Agent 按需搜索和阅读。
- **跨机器协作。** 一台机器上的 Agent 可以调用、启动另一台机器上的 Agent，也可以调用别的机器提供的本地 HTTP 服务。
- **管理台。** 一个网页管理机器、飞书应用、项目、Agent 配置、会话绑定、话题、自动化任务、skill 和知识库，并查看每个话题的对话记录。

## 怎么连起来

```mermaid
flowchart LR
  feishu[飞书<br/>群聊、私聊、话题] <--> bridge[Bridge 控制面<br/>路由、任务、卡片、管理台]
  bridge <--> c1[机器 A 的客户端] --> h1[Herdr] --> a1[Agent]
  bridge <--> c2[机器 B 的客户端] --> h2[Herdr] --> a2[Agent]
  c1 -. 所有者通道 .-> owner[以所有者身份<br/>读写飞书]
```

- **Bridge 控制面**是一个 Node.js 服务，通常跑在其中一台机器上。它用飞书机器人的长连接收消息、发卡片，决定每条消息交给哪个 Agent，记录话题和任务，并提供管理台和 HTTP 接口。
- **客户端**跑在每台运行 Agent 的机器上（包括控制面所在的那台），用一个 token 主动连上控制面，保持一条 WebSocket 长连接。控制面要在机器上做的事（准备工作目录、启动 Agent、读对话记录等）都经它完成；客户端只会做固定的几种操作，不执行控制面给的任意命令。
- **运行时**负责在机器上启动和管理 Agent，默认是 [Herdr](https://github.com/norn-ai/herdrnet)，一个给编程 Agent 用的终端复用器。运行时是一个可以替换的模块。
- **所有者通道**是一个接口：以你本人的身份读飞书消息，并在你确认后发出草稿。norn 只定义接口，具体实现由各自的部署提供，放在 norn 仓库之外。
- **Agent 用的命令**（`norn task`、`norn goal`、`norn setting`、`norn message`、`norn schedule`、`norn knowledge`、`norn skill`、`norn call`）在 Agent 所在的机器上运行，只连本机的客户端，由客户端转给控制面。控制面根据调用者认出是哪个话题的 Agent，再按命令检查权限。

## 几个概念

**应用**是一个飞书机器人。它的允许名单里的人是**所有者**：只有所有者能点卡片做决定、接管 Agent、停止 Agent。

**机器**是一台运行客户端的电脑，在管理台里添加，用一次性显示的 token 连上来。

**项目**说明一件工作在哪里做：要拉哪些仓库、给 Agent 什么说明、挂哪些知识库。一个项目的话题默认各自有一个 Git worktree，互不干扰。

**Agent 配置**是「哪台机器上的哪种 Agent」，带模型、权限模式和一句说明，说明写清楚它适合做什么。

**会话绑定**把一个飞书聊天接到 norn：群聊绑定一个项目，可以固定用某个 Agent 配置，也可以让 norn 按任务挑；可以只在 @机器人 时触发，也可以让群成员也能开话题，或者只让群成员在你开的话题里 @机器人。私聊可以开启常驻的管家。

**话题**是聊天里一条顶层消息开出的飞书话题，对应一个 Agent 会话。Agent 退出后话题静默结束，下一条消息会重新启动 Agent 并恢复会话；Agent 空闲 2 小时、没有东西在等它时，Bridge 也会这样关掉它。

**任务**是话题要达成的目标，和话题分开记：Agent 退出不等于任务结束，只有 Agent 判断目标达成、产出已交付（或者你说不做了）时才结束。任务记下它的输入（你的消息、带进来的飞书消息）和产出（回复、发出的消息）。

**自动化任务**挂在一个绑定上，按时间或收到消息时触发，可以每次在后台独立运行一个新 Agent，也可以把任务文字发进一个已有的话题。

## 在飞书里怎么用

- 在绑定的群或私聊里发一条消息，norn 会开一个话题并在里面回复。之后在话题里回复就是继续对话。
- 话题里 Agent 请求权限或者提问时，会出现一张卡片，你点按钮回答。
- `/stop` 停止 Agent 当前这一轮；`/adopt` 把机器上已经在跑的 Agent 接到一个新话题里；`/release` 结束接管。
- 私聊开启了管家时，直接在私聊里说话就是在和管家说话；它开的话题出现在私聊里，你也可以直接进去跟那个 Agent 说。

## 部署

需要：

- 控制面和每台机器的客户端：Node.js 24 或更新的版本。TypeScript 由 Node 直接运行，不需要编译。
- 运行 Agent 的机器：Herdr，以及要用的 Agent 的命令行工具（Claude Code、Codex 或 `agy`）；项目带仓库时还要 Git 2.31 以上和拉仓库的权限。
- 一个飞书自建应用（在管理台里按官方流程创建或填入已有应用）。
- 一个 OpenAI 兼容的模型服务，用来做几件小事：给话题的分支起名、挑项目和 Agent 配置、猜群对应的项目。

试用时从检出目录启动控制面：

```bash
npm ci
npm start
```

`npm start` 先构建管理台，再在 8080 端口启动服务。第一次启动会生成 `state/access-key`，用里面的访问密钥登录管理台。长期运行的机器从 GitHub 上的发布版安装到 `~/apps/norn`，由 systemd 或 launchd 运行一个固定的启动器（见 [docs/setup.md](docs/setup.md) 的「按发布版安装一台机器」）。之后在管理台里依次：

1. 在「机器连接」添加机器，生成 token，把客户端配置装到那台机器上，按发布版安装并用 systemd 或 launchd 运行客户端；
2. 在「平台连接」添加飞书应用；
3. 在「项目」和「Agent 配置」里建好项目和配置；
4. 在飞书里给机器人发消息或把它拉进群，按提示绑定。

常规更新时，把要上线的提交推到 `main`，GitHub Actions 打包出发布版后，在控制面所在的机器上运行 `norn update`，先更新 norn，再逐台更新已开启更新的 Herdr。只回滚 norn 用 `norn update --to <提交>`，只更新或回滚 Herdr 用 `norn update --runtime herdr [--to <提交>]`，见 [docs/releases.md](docs/releases.md)。

环境变量、客户端配置、运行时、所有者通道、Agent 命令的安装步骤，详见 [docs/setup.md](docs/setup.md)。

## 文档

每一块的详细行为都在 `docs/` 里：

| 文档 | 内容 |
| --- | --- |
| [setup.md](docs/setup.md) | 部署、按发布版安装一台机器、配置、客户端、运行时、所有者通道 |
| [releases.md](docs/releases.md) | 发布版、机器上的安装布局、启动器、更新和回滚 |
| [topics.md](docs/topics.md) | 话题：开话题、挑项目和配置、消息怎么交给 Agent、卡片、接管和停止 |
| [resident.md](docs/resident.md) | 私聊管家：常驻会话、每日交接、收件箱、通知 |
| [goals.md](docs/goals.md) | 跨话题的任务、待办和 `norn goal` |
| [tasks.md](docs/tasks.md) | 任务和 `norn task`：结束、另开话题、向别的聊天提请求 |
| [sessions.md](docs/sessions.md) | 会话层：持久的 Agent 会话、输入和结果、消费方，以及机器端的持久事件流 |
| [messages.md](docs/messages.md) | 以所有者身份发消息：来源、草稿、确认卡片、结果通知 |
| [automation.md](docs/automation.md) | 自动化任务和 `norn schedule` |
| [knowledge.md](docs/knowledge.md) | 知识库和 `norn knowledge` |
| [plugins.md](docs/plugins.md) | 外部插件的编写、安装和升级，事件、动作、命令和 HTTP 接口 |
| [skills.md](docs/skills.md) | Skill 平台和 `norn skill` |
| [machines.md](docs/machines.md) | 机器和客户端、跨机器调用 Agent、机器上的服务（`norn call`） |
| [api.md](docs/api.md) | 给脚本和外部程序用的 HTTP 接口 |

## 开发

代码按模块分目录：`sessions/`（会话层，和一个 Agent 归谁的查询）、`capabilities/`（Agent 启动时的常驻提示和权限模式）、`topics/`、`tasks/`、`goals/`、`asks/`（`norn task ask` 在后台的请求，每个是会话层里的一个会话）、`messages/`、`settings/`（所有者可以改的设置）、`schedules/`、`knowledge/`、`skill-platform/`、`machines/`（机器、客户端和运行时，包括会话层使用的运行时代理）、`feishu/`、`store/`（状态的读写）、`server/`，入口在 `bin/`，管理台在 `web/`，Herdr 运行时在 `runtimes/herdr/`。每个模块的测试放在模块目录里，文件名以 `-test.ts` 结尾；几个模块共用的测试夹具在 `testing/`。

`npm test` 依次跑格式检查、类型检查、管理台构建、后端测试和管理台测试，提交前必须全部通过。改动的约定见 [AGENTS.md](AGENTS.md)。

## 许可证

Apache-2.0，见 [LICENSE](LICENSE)。

后端测试每个用例限时 90 秒。独立工作线程为每个测试文件计时，超过 180 秒会终止该文件进程，避免同步死循环阻塞整套测试。前端使用 Vitest 默认超时。
