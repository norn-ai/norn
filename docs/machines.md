# 机器和客户端

Bridge 要在一台机器上做任何事——开话题、起停 Agent、读写文件、调用本机服务——都要经那台机器上运行的客户端。机器在管理台里添加和改名的操作见 [部署和配置](setup.md)。这份文档写客户端能替 Bridge 做哪些操作、客户端和控制面之间的连接协议、以及建立在这条连接上的两个跨机器能力：`norn call`（调用某台机器上的本机服务）和跨机器调用 Agent。

## 怎么用

- 调用一个机器上的服务：`norn call <服务名> <方法> <路径> [JSON | @文件] [--url-query <名>=<值>]... [-H '<名>: <值>']... [-o <文件>]`，列出当前能用的服务用 `norn call --list`。机器可以把某个服务的调用包装成更短的命令，见下面「给一个服务放一个短命令」。
- 调用另一台机器上的 Agent：在目标里写 `<目标>@<机器名称>`，例如 `herdr agent call reviewer@machine-a ...`；列出所有机器上的 Agent 用 `herdr agent list --network`。
- 这两个命令都由 Herdr 转给本机的 Bridge 客户端，客户端把请求交给控制面，控制面按机器名称转发，细节见下面对应的两节。

## 机器上的服务（`norn call`）

一台机器的客户端可以把本机的 HTTP 服务按名字提供给所有机器上的 Agent 调用。Agent 的请求先到自己机器的客户端，再到控制面，由控制面转给提供这个服务的机器的客户端；这个客户端用配置里的 token 向本机服务发出请求，把回答带回去。服务的地址和 token 只在提供它的机器的客户端配置里，不会离开那台机器，也不会出现在控制面、日志、错误或 Agent 的环境里。

### 配置

提供服务的机器在 `client.json` 里加 `services`，名字到 `{url, token, methods?, headers?}`：

| 字段 | 说明 |
| --- | --- |
| 名字 | 匹配 `[a-z][a-z0-9-]{0,31}` |
| `url` | 本机（`127.0.0.1`、`[::1]` 或 `localhost`）上服务的 http(s) 地址；它的路径是服务的根路径，不带查询参数和 `#` |
| `token` | 作为 `Authorization: Bearer <token>` 发给服务 |
| `methods` | 允许 Agent 使用的 HTTP 方法，默认 `["GET","HEAD"]` |
| `headers` | 允许 Agent 传的请求头的小写名字，默认没有；`authorization`、`host`、`content-type` 等由客户端自己设置的头不能列入 |

例如：

```json
{"services": {"notes": {"url": "http://127.0.0.1:8081/v1", "token": "<服务的 token>", "methods": ["GET", "POST"], "headers": ["x-lang"]}}}
```

### 路由

客户端连上控制面时在 hello 里报出服务名（只有名字）。控制面把调用转给在线、已启用、报了这个名字的机器；两台机器报同一个名字是配置错误，控制面记一条错误日志，并拒绝对这个名字的调用，直到只剩一台。调用不经过话题，也不碰任务：任何机器上客户端已连接的 Agent 都可以调用，服务能做什么由提供它的机器的配置和服务自己的 token 决定。

### 命令

`norn call <服务> <方法> <路径> [JSON | @文件] [--url-query <名>=<值>]... [-H '<名>: <值>']... [-o <文件>]`，`norn call --list` 列出服务名。

- 路径相对服务的根路径，可以带查询字符串；路径 `/` 就是服务的根地址本身，不会多出结尾的 `/`（根是 `http://127.0.0.1:8081/v1` 时 `/` 请求的是 `/v1`）。
- POST、PUT、PATCH 带 JSON 请求体，没有时发 `{}`。
- 回答的文本原样打印；不是文本的回答必须用 `-o` 写到文件。

退出码：

| 情况 | 退出码 |
| --- | --- |
| HTTP 状态低于 400 | 0 |
| HTTP 状态 400 以上（打印错误内容） | 1 |
| 用法错误 | 2 |
| Bridge 这边的失败（客户端没连上、没有这个服务、方法或请求头不被允许、服务没有响应，标准错误里写一行原因） | 1 |

所有选项和报错处理由 `norn call --help` 写全。

### 提供服务的客户端的限制

- 方法必须在这个服务的 `methods` 里，请求头必须在它的 `headers` 里，其余请求头由客户端自己构造。
- 路径必须以 `/` 开头，不能含 scheme、以 `//` 开头、含反斜杠、`?` 或 `#`，不能有 `.` 或 `..` 段（包括百分号编码和再次编码的写法），拼出的 URL 必须仍在服务的根路径之下；不合格的在发出任何请求之前拒绝。
- 重定向不跟随，原样当作回答；token 只会发给配置的地址。
- 回答超过 20 MB 时拒绝并说明。
- 一次请求最多 45 秒（控制面等 50 秒，命令等 60 秒），服务的 25 秒左右的长轮询可以通过。

### 给一个服务放一个短命令

机器可以在 PATH 上放一个包装脚本，把某个服务的调用写短。例如给上面的 `notes` 服务放 `~/.local/bin/notes`：

```sh
#!/bin/sh
exec norn call notes "$@"
```

这样 Agent 写 `notes GET /items --url-query 'q=中文'`，与 `norn call notes GET /items --url-query 'q=中文'` 相同。包装脚本也可以把环境变量转成请求头，例如在 `exec` 前把 `$NOTES_LANG` 用 `-H "x-lang: $NOTES_LANG"` 传给服务（该头要在服务的 `headers` 里）。`norn call` 本身是 `norn` 的子命令，装好 `norn` 的包装脚本就能用，不用单独装。

## 跨机器调用 Agent

每台机器的运行时只管自己机器上的 Agent。一台机器上的 Agent 要调用、读取、启动另一台机器上的 Agent（目标写作 `<目标>@<机器名称>`，例如 `herdr agent call reviewer@machine-a ...`），或者列出所有机器上的 Agent（`herdr agent list --network`）时，Herdr 把请求交给它的 relay，也就是这台机器的 Bridge 客户端；客户端交给控制面，控制面按机器名称转给目标机器的客户端，由它交给那台机器的 Herdr。同一台机器上的调用不经过 Bridge。

Herdr 这一侧的命令和协议见 Herdr 文档 `socket-api` 的「Agents on other machines」。控制面只负责按名称转发，不碰机器；只有客户端和运行时打交道：运行时用 `network` 接入这个网络，Herdr 运行时的实现是 `runtimes/herdr/relay.ts`，`machines/network.ts` 是控制面这一侧。没有 `network` 的运行时不参加跨机器调用，其他功能不受影响。

### 注册

客户端连上控制面、从 hello 的回答拿到机器名称之后，Herdr 运行时按自己的 `settings.session` 连接本机 Herdr 的 JSON API，发 `server.relay.register`（`machine` 是 Bridge 里的机器名称），注册为这个 Herdr server 的 relay；注册在这条连接断开之前一直有效。

socket 的位置和 `herdr --session <session>` 找的一样（session 取自 `runtime.settings.session`）：在 `$XDG_CONFIG_HOME/herdr/`（没有设置时 `~/.config/herdr/`）下，session 是 `default` 时为 `herdr.sock`，其他为 `sessions/<session>/herdr.sock`；`XDG_CONFIG_HOME` 和 `HOME` 取自客户端启动时拿到的登录 shell 环境（见 [部署和配置](setup.md) 的「客户端运行命令的环境」），所以客户端和 Herdr server 要用同一份设置（见 [部署和配置](setup.md) 的「启动」）。

Herdr 的 live handoff 会换掉 server 进程、断开这条连接，这是正常情况：客户端 1 秒后重新注册。连不上（socket 不存在、server 没有运行）或者 Herdr 拒绝注册（例如另一个 relay 还占着，`relay_already_registered`；还不支持 relay 的旧版 Herdr）时，客户端在日志里写明原因，等待时间每次加倍，最长 30 秒，一直重试。

Herdr 不接受机器名称（`invalid_machine_name`）时，客户端只记一行日志、不再重试，这台机器不参加跨机器调用，直到在管理台改名。客户端和控制面断开期间注册照样保持。这时 Herdr 交来的请求先等客户端重新连上控制面，最多等 30 秒，连上了照常转发，等不到才回答 offline（「本机的 Bridge 客户端没有连上控制面」）。部署时先重启客户端、再重启控制面，中间有几秒客户端连不上控制面，以前这几秒里的跨机器调用会被当作对方机器离线；Herdr 等 relay 的回答没有时限，所以等待只让调用方多花一点时间。

### 请求

Herdr 交来的 `forward`，客户端交给控制面（`forward`），控制面转给目标机器的客户端（`runRequest`），后者在一条新的 JSON API 连接上把请求原样发给本机 Herdr，读回一行回答，原样带回；多个请求可以同时进行，回答按完成的先后返回。

请求不排队：

| 情况 | 回答 |
| --- | --- |
| Bridge 不认识目标机器 | `unknown_machine` |
| 目标机器已停用（管理台的「断开」）或者客户端不在线 | `offline`（原因写在 `message` 里，Herdr 把它附在错误信息后面） |
| 发起请求的机器自己已停用 | `offline` |
| 请求进行中任何一边的客户端和控制面断开，或者目标机器的 Herdr 没有回答就关闭了连接（例如正在 live handoff） | 立即回答 `offline` |

### 请求的时限

Bridge 不用固定的短超时截断还在正常进行的请求，而是按请求自己写的时限：

- 请求带时限时（`agent start --cwd` 的 `timeout_ms`、`agent prompt --wait --timeout` 的 `wait.timeout_ms`），是这个时限再加 1 分钟，让 Herdr 自己的超时先回答。
- `agent prompt --wait` 不带时限时最多一天（在本机它会一直等到 Agent 停下）。
- 其他请求在正常工作的 Herdr 上立即回答，最多 5 分钟。
- 任何情况都不超过一天；到时目标机器的客户端断开和 Herdr 的连接，回答 offline。

各段连接是否还活着靠已有的心跳判断（控制面每 15 秒 ping 一次客户端，客户端连续 45 秒收不到消息就重连），连接一断就结束请求，不等时限。

### 列出所有 Agent

Herdr 的 `list_agents`，控制面每次都去问每台机器：对每台启用、客户端在线的机器，请它的客户端经运行时列出本机的 Agent（`networkAgents`，Herdr 运行时执行 `herdr agent list`），同时问，每台最多 8 秒（控制面再多等 5 秒，见下面「Bridge 到客户端的请求」）；到时没有回答、或者运行时不参加 Agent 网络的机器不列出。每个 Agent 多一个 `machine` 字段。发出请求的机器的 relay 等控制面的回答最多 15 秒。

### 调用通知

被调用的 Agent 一轮结束、等待确认或者离开时，它所在机器的 Herdr 把通知交给 relay（`notice`），客户端交给控制面，控制面交给调用方机器的客户端（`deliverNotice`），后者用 `agent.deliver_call_notice` 交给本机 Herdr，Herdr 等调用方空闲时把通知打进它的 pane。

调用方的 Herdr 回答之后（成功或者错误都算；错误说明这条通知永远送不到，例如 pane 已经关了，控制面记一条错误日志），控制面才让客户端回答 `accepted`。调用方机器已停用、客户端不在线，或者客户端连不上本机 Herdr 时，控制面把通知存进状态文件（`state.json` 的 `notices`），同样回答 `accepted`；控制面重启后通知还在。

客户端重连、运行时就绪或机器重新启用时，控制面按顺序补发通知。遇到失败先停下，只有仍有积压的机器安排退避重试和一天到期清理。网络转发、列表和通知只要求机器已启用且客户端在线。

控制面不认识调用方机器时回答 `unknown_machine`，Herdr 丢弃这条通知；客户端连不上控制面时回答 offline，Herdr 10 秒后重发。通知至少送达一次：送到之后、回答 `accepted` 之前连接断开时，Herdr 会重发，调用方可能收到两次同一条通知；Bridge 不去重。

### 权限

和 `norn call` 一样不另加权限：任何连着的机器上的 Agent 都能调用、读取、启动和回答其他机器上的 Agent，这些机器本来就能互相 SSH。

## 实现

### 机器上的操作

Bridge 在机器上做的事都经那台机器的客户端完成，客户端的方法是固定的几种（`machines/machine.ts`；运行时的操作另外由 `machines/runtime-client.ts` 转给运行时），没有「执行任意命令」这种方法，运行哪个程序由方法本身决定，Bridge 只给参数。这让 Bridge 能要求的事情有明确的范围，但不是防范控制面被攻破的边界：运行时能往 Agent 的终端里输入命令，git 的参数（例如 `-c`）也能让 git 执行命令，客户端信任它连上的控制面。

方法：

| 方法 | 用途 |
| --- | --- |
| `storeFile`、`removeDirectory` | 写入和删除附件，见 [话题](topics.md) 的「图片和文件」 |
| `inspectDirectory` | 判断路径是不是 git 仓库的根，是的话返回它的 origin 地址，升级迁移用 |
| `prepareWorkspace`、`removeWorkspace`、`describeRepos` | 项目的话题目录和仓库描述；每个方法的参数和语义写在 `machines/link.ts`；开话题、换设置、继续做和清理调用前两个，见 [话题](topics.md) 的「开话题」 |
| `readTranscript` | 按 Agent 类型、会话 ID 和启动目录读取本机 Agent 对话记录文件末尾的最近条目，供管理台「会话」页经控制面只读接口 `GET /api/topics/detail` 展示（后台会话的对话经 `GET /api/asks/detail`），也供 `norn task history` 读别的 Agent 的对话（见 [任务](tasks.md)）；见 `machines/transcript.ts` 和 `topics/topic-detail.ts` |
| `placeSkills` | 放置 skill，见 [Skill](skills.md) 的「放置 skill」 |
| `stockSkill` | 把一个 skill 放进存放目录：Agent 用 `norn skill read` 读的，或者对齐时缺的、变了的 |
| `compareSkills`、`pruneSkills` | 对齐存放目录，见 [Skill](skills.md) 的「和平台对齐」 |
| `prepareRelease` | 从控制面准备一个发布版并检查它能加载，不切换，见 [发布和更新](releases.md) 的「更新」 |

Bridge 给的路径是绝对路径或 `~/` 开头，`~/` 由客户端按它所在机器的 home 展开。运行命令的方法返回原始结果（退出码、标准输出和标准错误的最后 2000 个字符），解析运行时的错误码（`agent_blocked`、`agent_not_ready`、`dirty_worktree_requires_force` 等）、决定什么时候做什么，都只在 Bridge 里（`machines/operations.ts` 的 `operations`、`topics/topics.ts`、`capabilities/task-routing.ts`）。

### 运行时协议 23

读取指定日志返回 `journal_failed` 时，只暂停对应进程的事件流。交接完成后，`handoff_error` 只保留作历史诊断，当前故障以 `journal.error` 为准。全局查询失败或日志交接未就绪时，客户端报告运行时不可用，恢复前不再推送流末尾。

客户端加载 `runtime.module` 的默认工厂。模块声明 `name`、定位字段 `fields` 和可选的 `network`。握手取得机器 ID、连接代次和首次初始化许可后，客户端调用 `open` 打开本机持久记录。连接断开后仍继续收集事件。控制面已有游标时，丢失本机记录会阻止恢复。

- `start` 和 `attach` 带持久的操作 ID。接管使用绑定到实例的选择值，`displayRef` 仅供显示。放弃的操作由 `cancelOperation` 核对后清理。启动参数在机器上准备，启动总预算为 150 秒。
- `deliver`、`answer`、`interrupt`、`close` 和 `detach` 按进程 ID 操作。会话按机器和进程共同识别持有者。
- 每代连接只有一个 `runtimeEvents` 读者。请求的 `after` 确认上次提交的位置。响应带前驱位置，按序最多 100 条、编码后以 8 MiB 为批量上限，首条超过该值仍单独交付，超过帧容量则在原位置交付事件过大的缺口。可用 `retry` 重试暂停的进程日志，等待上限 25 秒。空批继续等待。断连或 `cancelEvents` 释放等待。
- 首次连接时客户端通过 `runtimeStatus` 发送快照和流末尾，发生变化或故障时再推送。重新启用、手动刷新和接管使用 `processes`，预览按需使用 `latestReply`。管理台分别显示连接、运行时故障和各集成缺少的能力。只有恢复完成的机器参与启动。
- 命令仅把模块声明的定位字段或显式引用交给本机用户专用的 socket。常驻客户端执行 `caller`，把结果放在与业务正文分开的字段。Herdr 使用 `HERDR_PANE_ID` 和 `HERDR_SESSION`。实例失效、认领冲突、正在接管或服务不可达都会拒绝请求。正文中的身份无效。

默认 Herdr 适配器通过本机 socket 启动隐藏工作区中的 Agent，参数由 `runtimes/herdr/launch.ts` 生成。

  - Codex 的参数里固定有 `--no-daemon --dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust -c tools.experimental_request_user_input.enabled=false`：
    - `--no-daemon` 让 Codex 在话题 pane 里运行，而不是连到共享的后台服务（后台服务里的 hook 带的是启动它的那个 pane 的 Herdr 环境变量，session、回复和审批都会报到错误的 pane）。
    - `--dangerously-bypass-approvals-and-sandbox` 让 Codex 不设沙箱、不要求批准（Bridge 启动的 Codex 的审批只能在飞书卡片里回答，Codex 对等不到回答的审批会自己放弃，所以让它不经沙箱和审批运行，这样 `norn schedule` 也能一直连上本机的客户端，见 [自动化任务](automation.md) 的「安装」）。
    - `-c tools.experimental_request_user_input.enabled=false` 关掉 Codex 在终端里提问的工具（开着时模型一调用它，Codex 就弹出一个问题面板、自己继续运行，运行时只能把 Agent 报成阻塞，问题本身到不了话题里；关掉以后模型把问题写进回复，由 Bridge 照常转发；一样留着的一次性通知工具 `send_message_to_user_async` 不受影响）。
    - `--dangerously-bypass-hook-trust` 让 Codex 不经确认就运行 `~/.codex/hooks.json` 里启用的 hook（hooks.json 里有新增或改动的 hook 时，例如 Herdr 更新了它的集成之后，Codex 启动时停在「Hooks need review」界面等人确认，飞书话题回答不了这个界面，话题就一直不能就绪；在 Codex 0.159.2 上实测；这些 hook 是所有者自己的）。
  - Herdr 原样传递只含字母、数字和 `@%_+=:,./-` 的参数，这些参数不需要加引号。
Herdr 遇到不存在的 `--cwd` 会退回 home 目录，所以话题的工作目录一定是 `prepareWorkspace` 返回的、已经存在的目录；保存绑定时不创建目录。

### 客户端连接

客户端（`machines/client.ts`，`bin/bridge-client.ts` 运行它）用 Node.js 自带的 WebSocket 连接 `/api/client`，token 放在 `Authorization: Bearer <token>` 里；控制面用 `ws` 库接受连接（`machines/clients.ts`），升级请求同样要求 Host 在允许范围内。

连接上传 JSON 文本帧（`machines/link.ts`），两个方向都可以同时有多个请求：请求是 `{id, method, params}`，回答带同一个 `id` 和 `result` 或者 `error: {message, code}`，两边各自给自己的请求编号，带 `method` 的帧是对方的请求，不带的是对自己请求的回答。不在对方方法集合里的请求得到 `unknown_method` 错误，客户端没有「执行任意命令」这种方法；每个请求有超时，连接断开时进行中的请求立即失败。

#### 握手

连上后客户端发 `hello`，带上协议版本、主机名、服务名、所有者通道名、运行时的名称、它运行的发布版和在这台机器上没能运行起来的发布版（见 [发布和更新](releases.md)）。控制面先按 token 重新找一次机器（升级之后 token 可能刚被重新生成），再比较协议版本：相同时登记这条连接，回答机器的 ID、名称、连接代次 `generation`、是否允许创建本机运行时数据库的 `create`、心跳间隔（15 秒）和控制面运行的发布版，客户端的发布版和它不同时客户端切换过去；不同时以关闭码断开，在机器上记下原因和客户端报告的发布版，原因变化时记一条日志，客户端再经不随版本变化的发布版接口跟上控制面。10 秒内没有 `hello` 的连接被断开。

#### 拒绝和断开

拒绝和断开都用 WebSocket 的关闭码和一句原因，而不是 HTTP 错误码，因为客户端看不到升级失败的原因：

| 关闭码 | 原因 |
| --- | --- |
| 4001 | token 无效、token 已重新生成或者机器已移除 |
| 4002 | 版本不一致 |
| 4003 | Host 不允许 |
| 4004 | 被同一台机器的新连接替换 |
| 4005 | 没有及时握手 |
| 4006 | 机器的名称已修改（客户端重连后从 hello 的回答拿到新的名称，运行时按它重新加入跨机器调用的网络） |

#### 存活

控制面每个心跳间隔向每个客户端发一次 `ping` 请求，下一个间隔内没有回答就断开；客户端连续三个心跳间隔没有收到任何消息，就放弃这条连接重新连接。重连在断开或连接失败后 1 秒开始，每次加倍，最长 30 秒，握手成功后从 1 秒重新算；被拒绝时也照样重试。

#### 替换

同一台机器的第二个连接握手成功后替换前一个，前一个以 4004 断开，它的客户端退出、不再重连。新的优先，是为了让重启的客户端立即接替还没有超时的旧连接；旧的退出而不是马上重连，是为了让配置了同一个 token 的两个客户端不会不停地互相顶替。客户端的服务在任何退出之后都会再启动它（见 [部署和配置](setup.md) 的「客户端的 systemd 服务」），所以手动运行的客户端顶掉服务里的那个之后，几秒后又被服务再启动的那个顶掉；两台机器配置了同一个 token 时，两边每隔几秒轮流顶掉对方，这是配置错误，管理台的日志里看得出来。

#### 本机命令的 socket

客户端还在本机打开一个 Unix socket（`~/.local/state/herdr-bridge/client.sock`，环境变量 `BRIDGE_CLIENT_SOCKET` 可以另外指定路径），接收这台机器上 `norn schedule`、`norn skill`、`norn message`、`norn task`、`norn call` 和 `norn knowledge` 的请求，经客户端连接转给 Bridge：命令不直接连 Bridge，只连本机的客户端。

socket 的创建：所在目录不存在时以权限 0700 创建，socket 本身权限 0600；客户端启动时先删除之前的客户端留下的文件；打不开时（例如路径超过 socket 路径的长度上限）只在日志里记一行，客户端照常连接 Bridge，只是这台机器上这些命令用不了。

请求怎么走：

- 命令向本机客户端发 JSON，客户端不看请求内容，把 `{op, body}` 作为对应资源的请求经客户端连接转给控制面，由 Bridge 按连接所属的机器调用处理这类请求的模块。
- 客户端回答 200 和结果，Bridge 拒绝时回答 400 和 `{error}`；客户端没有连上 Bridge 时立即回答 503 和「本机的 Bridge 客户端没有连上控制面」。
- 客户端等 Bridge 回答最多 60 秒，超时回答「控制面 60 秒内没有回答」；命令等客户端最多 65 秒，多出的 5 秒留给客户端的超时回答，所以 Agent 看到的等待时间和以前直接连 Bridge 时一样是 60 秒。
- socket 不存在或者没有进程在听时，命令提示「连不上本机的 Bridge 客户端」；没有权限连接时提示可能是 Agent 的沙箱不允许连接。

请求和响应默认最多 100000 个字符；`norn message` 的请求带着草稿的图片和文件，放宽到最多 72 MiB 个字符，经连接转发给控制面时仍在控制面一帧 100 MiB 的上限以内。

为什么用 Unix socket：只有和客户端同一用户的进程能连，它不在网络上，浏览器也发不了请求，所以不需要另发密钥，机器的身份由客户端的 token 保证。比较过的其他做法：

- 在网络上开放接口：不发密钥的话，网络上的任何人都能列出任务文字、暂停和删除定时任务、往话题里发卡片；发密钥又要解决怎么交给三种 Agent。
- 让 Agent 把请求写进 Herdr 的 pane 信息、由控制面定时读取（未采用）：命令拿不到同步的结果，还要 Herdr 新增功能。
- 以前的做法：Bridge 在状态目录里打开 `agent.sock`，别的机器上的 Agent 经 ssh 到 Bridge 主机上调用。机器名由调用方用 `--machine` 自己填，没有保证，还依赖从数据面机器 ssh 回控制面的凭据。

客户端被同一台机器的新客户端替换时，用 `process.exit` 直接退出，不关闭这个 socket：关闭会按路径删除 socket 文件，而新客户端可能在同一台机器上、已经在这个路径上打开了自己的 socket。

#### 客户端到 Bridge 的请求

握手之后客户端可以调用 Bridge 的 `schedules`（转发 `norn schedule` 的请求，见上面「本机命令的 socket」，以及 [自动化任务](automation.md) 的「`norn schedule` 的请求」）和 `skills`（转发 `norn skill` 的读请求，`{op, body}`，Bridge 只回答 `list`、`search` 和 `read`，见 [Skill](skills.md)），以及跨机器调用的 `forward`、`listAgents` 和 `notice`（见上面「跨机器调用 Agent」）。

Bridge 按这条连接在登记里找到机器，交给处理函数的是状态里这台机器当前的记录，不读请求里写的机器；握手之前的请求得到「客户端还没有完成握手」，机器已被移除时得到「机器连接不存在」。协议版本不一致的客户端会被拒绝，管理台显示「客户端被拒绝」和原因，而不是显示在线、这台机器上的命令却用不了（见下面「这些机器侧方法随着功能一个个加上」）。

#### Bridge 到客户端的请求

Bridge 在机器上的操作（见上面「机器上的操作」）都是对那台机器客户端的请求（`Clients.call`）。每个请求带上这次操作的超时：

| 操作 | 超时 |
| --- | --- |
| 默认 | 12 秒 |
| `start`（含本机准备） | 150 秒 |
| 写附件 | 60 秒 |
| 准备和删除话题的工作目录 | 10 分钟 |
| `runtimeEvents` | 25 秒 |

客户端运行的命令在自己的进程组里，到时客户端向整个进程组发 SIGKILL，连同它启动的子进程（例如 `git fetch` 的远程助手）一起结束，回答超时；Bridge 比这个超时多等 5 秒，留给客户端的超时回答，客户端一直不回答时 Bridge 自己按超时处理。机器没有在线的客户端时请求立即失败（错误码 `client_offline`，「机器 <名称> 离线：它的 Bridge 客户端没有连上」），不等超时；请求进行中连接断开时请求立即失败，命令在客户端那边照样受超时限制。本机事件提交后触发展示更新，管理台可按需查询健康状态和未接管的终端。空闲时不定时检查快照或健康状态。暂停的进程仍归原会话持有。单条日志故障和各类别能力缺失不阻断其他进程读取或恢复。控制面空闲时不发列表请求。

这些机器侧方法随着功能一个个加上，每加一批就提升一次协议版本；版本不一致的客户端在握手阶段就会被拒绝（见上面「拒绝和断开」的 4002）。按发布版安装的机器由控制面带着一起更新，被拒绝的客户端也会自己跟上控制面的发布版（见 [发布和更新](releases.md)）；协议 19 及更早的客户端没有这个能力，只能手动更新。每个版本具体加上了什么、旧客户端会怎样，见 `machines/link.ts` 里 `protocol` 变量上方的注释。

那份注释里没有写全的两处细节：版本 5 把项目和 Agent 配置迁到新的机器侧方法时，去掉了旧的 `mkdir`、`git`、`exists`；版本 6 的 `describeRepos` 不再运行模型，改为返回各仓库的 README，形状是 `{readmes:[{name,text}]}`。

#### token

token 是 32 字节随机数的 base64url，状态文件里的机器只保存它的 SHA-256 摘要 `tokenHash`，`/api/state` 不返回摘要，只返回 `hasToken`。重新生成 token 替换摘要，并以 4001 断开正在连接的客户端；移除机器同样断开它的客户端。

## 机器端持久运行时

默认模块通过 `runtimes/herdr/durable-runtime.ts` 维护本机进程、来源位置和事件。控制面只消费已提交的事件，展示列表不参与轮次判断。

### 操作和来源

启动和接管都先把工作目录开头的 `~/` 展开为本机用户的主目录。路径不存在或不是目录时返回 `start_failed`，不会启动或认领终端。启动参数、登记和启动事件使用同一展开路径。

机器为每次启动或接管生成进程 ID，先持久记录调用方的操作 ID。重试要传原操作 ID。启动复用本机的启动参数准备逻辑，以保存的完整随机名称找回丢失回答的启动，再核对终端 ID、种类、原生对话和日志绑定。接管只认领尚未开启远程回答的 Agent。取消启动会关闭本次创建的实例，接管失败只释放本次认领。投递、回答、按键、关闭和设置远程回答统一用 `agent.control`，传入预期的 `terminal_id`、操作名和原参数。返回 `instance_mismatch` 时原实例已消失，不再尝试无条件操作。此检查只识别终端替换，同一终端内前台进程变化还要靠日志绑定核验。

新建对话在首条输入前调用 `agent.events.open`，传 `start=process`，省略 `session_id`。Herdr 持久化实例和起始边界，本机把日志绑定、进程状态和启动事件一起提交后才允许投递。会话 ID 可以在首条输入后才出现，首次确认时保存并发布一次 `resume`。恢复已有对话必须传入会话 ID，接管还要用 `start=takeover` 排除旧记录。缺少必要的 ID 会报 `session_required`。启动遇到 `history_conflict` 返回 `start_failed`，关闭本次创建的终端或解除本次接管。已运行进程发现旧历史时停止投递，报告暂停。现有日志消失时禁止重新初始化。

预检分别显示全局 `ready` 和各类 `integrations[cli].ready`。切换检查按共享能力和对应种类的结果决定是否允许，全局 `ready=false` 不会让不支持 agy 的机器同时禁用 Claude 和 Codex。Herdr 要在本次日志线程中读回完成记录，且同类所有流均无暂停，才会标记该类就绪。重启、交接和等待首条记录都会影响这一指标。启动和接管只检查日志可用性、所选种类的公开正文和结算声明，以及整类故障。其他终端的状态由各自读者处理。

首次建库允许 `journal_not_open`。此时 Claude 和 agy 仍声明 `complete_paused`，必须在打开日志后再次核实第二代结算能力，才能完成登记。已建库的服务若只声明进展模式，仍拒绝对应种类的新启动。

Claude 和 agy 支持状态结算时声明 `complete=status`、`final=turn.ended.final` 和 `tools=false`，省略 `complete_paused`。Claude 的取消依据是 `interrupted_message_and_idle`，agy 的是 `canceled_step_and_idle`。两者都支持空闲确认和下一条输入触发的结算。回复的 `source_id` 第五项为 null，轮末记录的第五项为轮次 ID。`final` 只引用本轮此前回复的完整 `source_id`，不重复发布正文。Codex 仍以 `task_complete` 对应完成，以 `turn_aborted` 对应取消。

Claude 和 agy 的预检报告在 `info.integrations` 原样列出 `continuation`、`background` 和 `end_reasons`。这些字段不参与启动准入。空闲确认使用 `status_idle`。下一条输入到达时，`next_input` 可以结束已证实完成或取消的轮次。无法证实结果或发生隔离时，以 `reason=unconfirmed`、`final=null` 终止，证据为 `next_input` 或 `isolated`。该轮输入只结算一次。

`turn.ended.backgroundPending` 原样保留 `background_pending`，表示结算时是否有后台工作证据。系统续写有独立轮次 ID，首尾事件的 `continuesTurnId` 保留来源的 `continues_turn_id`，可直接引用更早的轮次或前一次续写。续写不继承父轮次的投递。首尾事件均可同时携带接续关系和投递。一条投递属于哪一轮，运行时按投递的先后和敲入时间推断（见下面「本机记录与恢复」），不读边界事件里的原生输入 ID（`inputs`）：Herdr 把提示原样敲进终端，Agent 的记录里没有能认出某次投递的东西。以前 Herdr 给普通提示加 Agent 可见的 `[h:0000000001] ` 前缀，在边界上用 `prompt_ids` 认回它，norn 到 ad87d5b 为止靠它配对投递；可前缀只证明文字写进了终端，不证明 Agent 收下了它，而且 Claude 工作中收下的提示，记录里常常根本没有它，所以两边都不再用它。agy 在后台命令结束前已确认 Stop、随后收到新回复时，可以用 `evidence=background_stop` 结束前一轮。

Claude 和 agy 的日志还可以按需带两种记录：一轮的根 `turn.started`（`turn_started`）和每次工具调用的开始和结束（`tool_calls`）。Herdr 只给开流时要了它们的日志发布，并在 `agent.events.info` 的 `integrations.<种类>.features` 里按种类列出能发布哪些，`tools` 仍是 `false`。每次开流（启动、接管、重启或交接后的重开、换流）时，适配器要它能读而当时的 Herdr 对这个种类列出的那些，记在进程登记的 `features` 里；Herdr 没有列出时开流不带 `features`，日志和以前一样。所以先部署 norn 不受影响，之后 Herdr 热交接到列出这些记录的版本时，每个进程在交接后的重开里要上它们。没有这两种记录时，Claude 和 agy 一轮的第一条记录是它的第一段文字：2026-12-22 切换之后，先调工具的一轮在话题里几分钟看不到开始（一次 1 分 46 秒），工具调用不显示，回复的归属要等到轮末。

根 `turn.started` 在对话记录出现开始新一轮的提示时发布，`turn_id` 是这条提示记录的 ID，没有 `continues_turn_id`，排在同一条输入结束的前一轮的 `turn.ended` 之后。运行时用它开始这一轮，按下面的规则认领投递，发布 `turn.started`：`deliveries` 列出这一轮开始时认领的全部投递，`input` 是其中第一条。之后这一轮的回复直接带 `deliveries`，轮末照常结算。同一轮的其他记录（例如 hook）先到、已经开始了这一轮时，开始时的认领在那时做，根 `turn.started` 只再认领这期间敲入的投递，不再发布一次开始；这一轮已经结束之后才到的根 `turn.started` 什么也不改变。没有要 `turn_started` 的日志里出现不带 `continues_turn_id` 的 `turn.started`，仍按 `invalid_event` 暂停。工具调用记录和其他来源的 `tool` 形状相同（调用 ID、工具名、阶段和结果状态），不含输入和输出内容。来源去重按来源标识进行，标识相同而内容不同时按 `source_conflict` 停止这条流，所以同一次调用的开始和结束的来源标识必须不同。

每段回复提交时都带 `deliveries`，列出这一段发表时这一轮已经认领的投递，空数组表示没有对应的受管投递。

准入前检查 `control=agent.control`、`max_wait_ms` 至少为 25000 和 `wait_while_paused=true`。首次开流建库后再核对第 2 代持久日志能力。遇到 `loading` 时释放操作队列，退避后沿用同一操作 ID 继续登记。热交接后按原终端 ID 核验进程。交接中断或释放未确认时，前后台都按各读取页的 `continuity_verified` 单独恢复。未核验的流退避重读，其他流照常运行，也可新启动。出现缺口仍须读完终止记录。全局日志错误只识别 `journal_not_open`、`journal_missing`、`journal_changed` 和 `journal_invalid`，单次请求的错误不会暂停其他流。

接管时若 Herdr 返回 `instance_conflict`，表示已有实例占用该进程和会话。本机可能丢失了 `runtime.db` 中的登记，也可能有先前的流尚未关闭。保存 `start_failed` 和冲突原因，释放本次取得的远程回答权限。重试同一操作只返回原失败结果，不重新开流。

放开 Agent 时，先补读已发布的记录，关闭原终端的远程回答，再补读期间新增的记录。本机持久保存剩余投递、日志 ID 和待关流状态，停止接受新投递。用原日志 ID 和进程 ID 调用 `agent.events.close`，核对返回的日志、实例和 `closed=true`。关流可能同时发布此前保留的已验证回复，因此继续按原游标补读到 `exited`，先交回复，再以 `detached` 结束所有未结算投递。主动关流产生的缺口也标为 `detached`，不表示终端里的 Agent 退出。已因游标故障暂停的流保留缺口，不越过故障确认。关流失败返回 `runtime_unreachable`，重试和重启恢复只操作原日志，绝不重复释放终端权限。成功后可以用新的操作 ID 再次接管同一个 Agent。

仅当 Herdr 还没有打开过日志、本机也未绑定日志时，允许 Claude 和 agy 在首次开流前只声明进度能力。开流后立即重新检查结算能力；缺少时启动失败并清理进程。

首次采样前的 `not_sampled` 按 `recovery=retry` 等待。健康或挂起的流仍受重复实例检查保护，已关闭或发生永久源故障的流允许新实例登记。

已登记的进程从挂起恢复时，终端可能先于日志线程更新。重开原日志返回 `instance_conflict` 或 `binding_mismatch` 时，重新读取原流，按 `recovery` 等待或要求重新绑定。本次不交输入，不更换实例。Herdr 核验恢复的进程和文件后可以推进 `epoch`。只有原日志、实例及其余绑定字段仍然一致时才接受推进，并通过 `agent.control` 恢复挂起时清除的远程回答权限。同一代关闭的权限不自动重开。

接管不为原来的工作创建本地轮次。只有未退出、无缺口的末页返回 `paused=null` 后才能交输入，空页也有效。等待 `waiting_for_idle` 时仍可回答待答请求。`agent_busy` 表示输入未写入，返回 `busy` 并重新等待读取确认，调用方可以沿用同一投递 ID。普通轮次是否空闲仍需核对本地轮次、请求和终端状态。

每个进程独立调用 `agent.events` 并传 `wait_ms=25000`。上页的 `paused` 非空时，长等待原样传入 `wait_while_paused`，否则省略。等待期间不占用操作队列。空页沿用原游标续等，暂停原因改变或解除也能唤醒读取。前台补读更新了游标或暂停状态后，忽略旧等待的结果。恢复时共享一次全局查询，按 `server_instance` 核验交接，逐页检查日志身份、连续序号和确认范围。正常续等、投递、确认和关闭都不依赖全局状态发布。断开控制面后仍采集，停止时断开等待连接。

所有进程的已核验回复先于 `exited` 提交。已确认完成或取消时，先接受证据为 `exit` 的状态结算。绑定改变时，旧流的 `exited` 带 `binding_changed`，保留缺口。退出一次性终止该进程全部未结算的投递，包括续写中已并入和仍排队的输入。即使没有 `turnId` 也不再等待 `turn.ended`。列表仅用于归属，已结算的输入不会重复终止。读取器尚未建立时按退出来源键核对会话，只有会话尚未绑定时允许空会话键。开流后才上报的会话可从退出键补录，绑定与退出在同一事务中提交。补读不完整或排除了尾部时先报告缺口，再报告退出。

恢复按进程进行。启动请求发出前保存 90 秒期限。回答丢失时按完整随机名称核对，期限内尚无实例时保留操作并返回暂时不可用。超时或取消后返回 `start_failed`，保留清理意图并定期核对快照，只关闭对应的迟到实例。到原启动期限之后 90 秒仍未找到实例，记录放弃时间并停止查询。操作 ID 保留原失败结果。已认领但尚无日志的实例消失时保存 `start_failed` 和 `gone_before_registration`，不发布启动或退出。已有日志则保留读者。移动 pane 后按终端 ID 更新操作目标。收到 `instance_mismatch` 或确认终端消失后，停止投递并继续补读，等待 Herdr 发出 `exited`。等待满 25 秒后仍读到空的末页，则先报告 `exit_timeout` 缺口再结束。带缺口的退出页先提交已核验的回复，再报告缺口和退出。

权限请求详情和接管时的保留回复分别通过 `agent.requests` 和 `agent.replies` 读取。这两个方法的 `target` 使用当前窗格 ID。收到结果后再核对终端和会话身份，避免窗格复用时读取其他进程的内容。回答仍通过 `agent.control` 限定终端。

日志状态通过机器事件流中的 `journal` 事件传递，`reason` 为诊断码，`recovery` 表示恢复方式。健康进程重试不会虚构恢复事件。机器报告 Herdr 断开连接时（见本节最后「Herdr 断开连接」），通过 `runtimeStatus.unavailableMs` 带上从上次成功联系 Herdr 起已经过去的毫秒数，客户端在当前 WebSocket 连接上原样转发这个时长，控制面将其计入 30 秒宽限。

- `paused` 表示需要核对的故障。读取页报告的 `invalid_record`、`oversized_record`、`session_mismatch` 等故障仅阻止对应进程的投递，读者继续从已提交位置等待，来源恢复时自动解除。身份或连续性核验失败时，修复后调用本机 `DurableRuntime.retry(process)`。即使缺口只出现在链路上，本机也会核验日志和实例，恢复后报告 `resumed`。暂停期间仍可关闭或解除认领。
- `gap` 表示来源可能有缺失。已知起点时携带 `gapFromByte`，上界未知。
- 读取页的 `paused` 用于诊断和长等待。`recovery=next_turn` 允许新输入解除隔离。`retry` 等待重新采样，`new_binding` 需要核对绑定，绑定变化或 `new_binding`（含带缺口的末页）会先停止远程回答、关闭旧流并确认已提交的末页，然后以新的实例 ID 和当前会话 ID 在同一终端按 `start=process` 开流。新实例 ID 在调用前落盘，断线后沿用。核实进程身份后恢复远程回答，旧轮未结算输入记为无法确认。如果新流再次在同一处报告同一种故障，保留新流并通知等待中的会话，避免反复重开和重复报告缺口。永久拒绝仅暂停此进程，继续核对它是否退出。未知类别发一次通知并等待新状态。隔离时只按日志里的 `turn.ended` 结算一次，不根据暂停标记清空投递。Codex 隔离轮末的 `unconfirmed` 和 `isolated` 对应无结论，缺省的 `final` 映射为 `null`。
- 日志线程返回的可重试错误和暂时不可用状态由后台读者退避重试，不写入持久暂停。前台操作可以重新发起，投递必须沿用原输入 ID。

本机提交时，每条事件连同 `process`、`at` 和 `cursor` 的 UTF-8 JSON 最多为 1 MiB。超限时保留正文、工具名称、请求预览或选项的前缀，设置 `truncated` 和 `displayTruncated`，保留来源提供的 `sourceTruncated`。请求内容不全时应在终端核对。Herdr 的工具 `result` 是状态值，事件不含命令输出。若标识或列表本身过长，事件另带 `metadataTruncated`，消费方不能用缩短的标识做关联。来源去重仍使用完整记录。

回复只来自经过归属和公开性核验的文件事件。进展立即入流，轮末原样保留 `reason`、`evidence` 和结论回复的来源标识 `final`，无结论为 null。适配器不根据空闲、按键、工具结果或单条 hook 宣布轮末。日志事件分别保留来源、观察和提交的 Unix 毫秒时间，缺失为 null。按序号读取，按来源标识去重，时间不参与两者。读到已完整排空的 `exited` 时关闭待答请求并结束进程，允许没有轮末和退出原因。普通日志只报告进程 ID 和故障类别。

### 本机记录与恢复

默认文件为 `~/.local/state/herdr-bridge/runtimes/<隔离键>/runtime.db`。隔离键是本机持久 UUID 与 Herdr session 组成的 JSON 数组的 SHA-256。UUID 保存在同级根目录的 `local-id`，备份时保留整个 `runtimes` 目录。目录权限为 0700，文件为 0600。首次建库必须显式指定创建，重开时缺库、空库、权限异常或文件被替换都会停止运行。

断开控制面时可以省略 `address` 和 `machine` 重开原库。提供身份时，打开过程会核对 `metadata` 的控制面地址和机器 ID。身份变更时停止连接并核实新旧归属。确认要迁移后，在停止其他写者的情况下，以原身份打开 `RuntimeStore`，调用 `store.rebind(previous, next)`，再关闭并以新身份重开。两个参数均为含 `address` 和 `machine` 的对象。仅从未绑定过的本机库首次绑定时传 `previous=null`。旧身份不匹配时事务失败，原有读者、游标和事件均保留。此方法供本机集成使用，目前没有面向用户的迁移命令。

Node 内置 SQLite 独占写入，使用回滚日志和 `synchronous=EXTRA`。在独占锁模式下，提交时清零回滚日志头部并同步文件，日志文件保留。SIGKILL 测试只能验证操作系统已接收写入且进程重启后可恢复，不能证明断电持久性。表 `metadata` 保存机器流和来源库身份，`processes` 保存操作、实例绑定、对话、轮次、请求、清理意图和来源位置，`deliveries` 以进程和输入 ID 去重，`sources` 保存日志位置、原始标识及内容摘要，`events` 按事务提交顺序保存派生事件。游标包含机器流 ID 和序号。从 6A 的轮询运行时切换过来时，冻结和导入进程的记录存在 `cutover` 表里；切换在每台机器上都做完了，打开时删掉这张表。到 ad87d5b 为止还有两张表：`native_inputs` 按进程记录已经配过的原生输入 ID，`pending_replies` 按进程和回复序号保存等边界的回复。每台机器都已经用后来的发布版打开过自己的库、结算了里面的东西，控制面也不再读它们代表的事件，所以打开时直接删掉这两张表，不补任何事件。

- 每轮最多保留 64 条未结算投递，ID 列表的 UTF-8 JSON 最多 256 KiB。轮末可能携带两份 ID，因此在敲入前对超限请求返回 `busy`。即使来源标识需要截断，本机投递 ID 仍完整保留。
- 投递前在同一事务中保存 `sending` 和外层请求 ID，成功后提交 `delivered`。本机 socket 在写请求前连接失败时，按请求 ID 找回预留，用同一事务撤销投递和预留，返回 `runtime_unreachable`，允许用原投递 ID 重试。Herdr 明确拒绝提示词（`agent_busy`、`server_unavailable`）时也撤销预留。开始写请求后若结果不明，保存 `unknown`，崩溃遗留的 `sending` 也转为 `unknown`。核对原投递返回 `delivered=false, reason=uncertain`，只等事件，不再输入。
- 投递不等 Agent 空闲：Agent 正在处理一轮时也马上敲入，和有人在终端里打字一样，由 Agent 自己的队列决定并进这一轮还是之后再处理。只有以 `/` 开头的文字在有正在处理的轮次、待结算的投递或 Herdr 报 `working` 时返回 `busy`：Agent 只在两轮之间执行命令，命令单独结算（见下面）时不能结束一个还在收回复的轮次。在等请求或终端被挡住时返回 `waiting`。2026-12-22 之前，没有 `intoRunningTurn` 选项的投递遇到工作中的 Agent 一律返回 `busy`；那天一个 Claude Agent 在后台任务的通知之间一直没有停下来，Herdr 一直报它在工作，转给它的回复和后面的消息等了半个多小时。这个选项随之去掉，协议版本不变（见 `machines/link.ts` 的历史说明）。
- 一条投递属于哪一轮，按投递的先后和敲入时间推断。敲入时 Agent 有打开的一轮或续写、还有没结算的投递，或者 Herdr 报 `working`，就是工作中敲入，记下敲入时间。一轮的开始时间是它根 `turn.started` 的来源时间；没有根 `turn.started` 的一轮（Codex，或者没要 `turn_started` 的日志）用它第一条记录的来源时间。认领一条投递，就是把它算进这一轮：它出现在这一轮之后回复的 `deliveries` 和这一轮 `turn.ended` 的 `input` 或 `joined` 里，随这一轮结算。
  - 根轮开始时（根 `turn.started`，没有它时是这一轮的第一条记录）认领还没被认领的所有投递：空闲时敲入的全部，加上工作中敲入、敲入时间不晚于这一轮开始的。按投递先后排，第一条是 `input`。
  - 工作中敲入、还没被认领的投递，在当时打开的一轮里第一段来源时间不早于它敲入时间的回复处并进这一轮。Claude 把工作中敲入的提示大多作为附件并进这一轮（`queued_command`），Herdr 不读这种附件，所以记录里没有它；这一轮在它敲入之后写的回复回答了它，它随这一轮结算，等回答的消费方拿到这一轮的最终回复。在这一轮最后一段回复之后敲入的，这一轮不算它，留给下一个根轮或安静计时。
  - 续写（带 `continuesTurnId`，Agent 在后台工作结束后自己开始的一轮）开始时不认领任何投递，只有敲入时间不早于它开始的投递能按上一条并进它。之前敲入、还没被认领的投递留给下一个根轮：它属于 Agent 为它开始的那一轮，不属于后台工作的汇报。
  - 时间不知道时按能认领算。由此，结算一条投递的那一轮，它的回复写在这条投递敲入之后。

  所有者定了 norn 不依赖「哪一轮回答了哪条输入」，接受这样推断会错的几种情况：Claude 把工作中敲入的提示放到后面单独一轮处理、而当前这一轮在它敲入之后又写了回复时，它随当前这一轮结算；一条不开新轮的命令（例如 `/compact`）还没被安静计时结算、后面又来了一条输入时，两条一起由后一条开始的一轮认领；有人在隐藏的 pane 里直接打字开始一轮时，这一轮认领还在等的投递。
- 日志没要 `turn_started` 时（现在只有 Codex），以 `/` 开头的投递敲入后立即按 `unconfirmed` 结算，证据为 `command`：没有根 `turn.started`，做完过一轮的 Agent 又不开始安静计时，没有别的东西能结算一条不开新轮的命令。它只在 Agent 空闲时敲入，所以不会结束一个还在进行的轮次。要了 `turn_started` 时，命令和别的投递一样，由它开始的一轮认领，或者由安静计时结算。
- 输入敲进终端不一定开始一轮：忙着的 CLI 可能把它留到下一轮，在 pane 里按的键也可能吞掉提交它的回车，文字留在输入框里。2026-12-22 有人在一个后台会话的 pane 里连按几次 Esc，正在敲入的一批输入停在输入框里，没有开始一轮，会话之后的输入排了一个小时。所以没被认领的投递，只有读到末页、没有正在处理的轮次或请求、日志允许输入且 Agent 空闲时才开始计时。工作中敲入的投递也参加：在一轮最后一段回复之后敲入、之后再没有一轮时，没有别的东西能结算它。空闲指 Herdr 报 `idle`，并且没有在等的请求。日志要了 `turn_started` 时 `done` 也算：Herdr 把做完一轮、pane 还没有人看过的空闲 Agent 报成 `done`，Bridge 启动的 Agent 都在隐藏的工作区里，做完第一轮之后一直是 `done`，只认 `idle` 的话后台会话的 Agent 从不开始计时，上面那次的输入就一直算在一轮里。只在要了 `turn_started` 时才算，是因为 `done` 不能证明 Agent 没有在做敲进去的输入，而没有根 `turn.started` 时，一轮的第一条记录是它的第一段文字，可能在 Agent 开始做之后很久才到：2026-12-22 一个 agy 的日志 85 秒没有记录，Herdr 报它 `done`，计时把它正在做的输入按 `unconfirmed` 结算了。根 `turn.started` 在提示出现后大约一秒内到，安静 30 秒还没有一轮开始，就说明确实没有开始。没有要这项记录的日志里，做完过一轮的隐藏 Agent 不开始计时，被吞掉回车的输入一直算在一轮里，要等有人到 pane 里处理。连续空闲至少 30 秒后，在下一次采样重新核对日志末尾，仍没被认领的投递一起按 `unconfirmed` 结算一次，证据为 `unmatched`。采样跟着每次 25 秒的长等待，所以从敲入到结算最多大约 80 秒。新事件、忙碌状态和新投递会重置计时。释放等待不删除投递 ID 的去重记录。
- 结算之后不再提交一次这条输入。Herdr 只给出屏幕上的文字，Claude 把超过两行的粘贴显示成 `[Pasted text #N +M lines]`，看不出输入框里是不是正好还是这条输入；按 Esc 还可能把更早的一条消息放回输入框，或者有人在里面留了草稿，这时再按回车，提交的是别的内容，而且收不回来。只报告结果则可以由人补救：输入框里留着草稿时，Herdr 拒绝敲入下一条输入（`agent_busy`），会话层持续被拒满 30 秒后告诉所有者一次去发出或清空它（见 [会话层](sessions.md) 的「敲进终端却没有开始的输入」）。
- 一页的连续位置、去重、进程变化和事件在同一事务提交，随后才发 `agent.ack`。最后一次确认未完成也会补发。重复原始标识不重复发布，内容冲突、序号断裂或身份变化会停止相应流及新投递。磁盘写满时停止写入，保留现场供恢复。
- 当前阶段保留机器流全部记录，不主动注销 Herdr 读者。不要以删除数据库或跳到末尾的方式恢复。


### 复核与变异测试

在仓库根目录运行 `node testing/herdr-mutations.mjs`。脚本中的 `checks` 是按十一条约束排列的可执行清单，依次记录文件、原代码、替换内容和应当失败的测试名。空替换表示删除。脚本在独立临时副本里逐项运行，未匹配目标或指定测试未失败都会报错。先用 `npm test` 确认未修改的基线通过。

命令的调用方识别独立于启动队列，最多等待 5 秒。只有 `norn task agents` 和 `norn task history` 可以在普通 shell 或其他 Herdr session 中以无调用方身份读取。显式指定的失效引用、映射冲突、定位头错误和识别超时都会被拒绝。列表里暂时没有会话记录的进程按无人持有展示。

接管卡片分别保存终端实例和预览回复位置。显示标题的倒计时或新增回复不影响选择。接管时核对终端和会话，将预览之后、登记期间保留的回复与启动记录一并提交，话题先发预览再读后续事件。启动的权限模式仅传给 Claude。回答请求之前校验决定、消息和问题答案的形状。

缺少集成、只有进展事件、平台无法验证文件归属或缺少所需版本能力时，启动返回 `kind_unsupported` 并说明缺项。只有可恢复的集成故障返回 `kind_unavailable`。

#### Herdr 断开连接

只有 Herdr 确实连不上时，机器才报告运行时不可用（`runtimeStatus` 带 `error`，文字是「norn 客户端与 herdr 断开连接」），控制面因此暂停这台机器的调度（见 [会话层](sessions.md) 的「机器和运行时不可用」）。确实连不上是指下面几种情况：

- Herdr 的 socket 上没有人在听，或者 Herdr 没有回答就关掉了连接（热交接就是这样关掉还没回答的请求的）；
- Herdr 的日志正在热交接（`agent.events.info` 的 `journal.transfer` 是 `in_progress`）；
- Herdr 连续一分钟只回答自己的失败或者没有按时回答，而且回答不了一次 `ping`。

Herdr 自己回答的失败不算连不上，包括 `server_unavailable`（Herdr 给自己的应用 5 秒回答一个请求，超过就这样回答）、全局的 `journal_failed`、`writer_lock_stalled`、`journal_checking`，以及请求超时、回答不是 JSON 对象。2026-12-23 一台机器上一次很大的测试跑满了磁盘，Herdr 读日志超过了 5 秒，对长等待回答 `server_unavailable`；那时机器把每个这样的回答都当成断线，控制面把那台机器上 214 个会话都记成运行时不可用，告诉了每个话题和提请求的 Agent，而实际上投递一直成功，Agent 一直在工作，事件只是晚到一两分钟。

所以现在遇到这些失败时，读者照常退避重试，前台操作照常报 `runtime_unreachable` 给调用方，机器只记下从什么时候起 Herdr 一直没有成功回答。满一分钟（`troubleWindowMs`）时，下一个失败的请求先向 Herdr 发一次 `ping`，等最多 5 秒（`probeTimeoutMs`）：Herdr 的 socket 线程自己回答 `ping`，不经过应用，也不读磁盘，所以服务器还在时，即使读日志在超时，它也马上回答，这时重新计一分钟；没有回答才报告断开连接。Herdr 任何一次成功回答都清掉这个计时。一分钟是一次最长的正常读取（长等待 25 秒，加上应用回答的 5 秒）的两倍，一次慢的读取不会引出 `ping`；Herdr 自己认定写入卡住要 10 秒，热交接几秒就完成。真的挂住的服务器大约一分钟后发现，报告时带的 `unavailableMs` 已经超过 30 秒，控制面马上按宽限已满处理。长等待开始 30 秒还没有任何回答时，机器从这次读取开始时算起，不等它 37 秒的传输超时。

服务器在，日志却一直读不回来也是故障：写入卡住（`writer_lock_stalled`）、日志一直在检查（`journal_checking`）时，Herdr 照样回答 `ping`、列出 Agent，提示也可能照样敲进去，但事件一条都回不来，会话会一直显示在工作，没有人知道。所以机器另外记着从什么时候起 Herdr 只回答自己的失败、而且没有一次日志读取成功（`agent.events` 这类读取回来一次就清掉）。满一分钟、而且这期间 Herdr 回答过别的请求或者回答了 `ping` 时，机器报告一次「herdr 的事件流没有推进（<Herdr 最近一次的失败>）」，`runtimeStatus` 带 `journal`（这个失败），控制面按事件流停止推进暂停这台机器（`journal_stalled`，见 [会话层](sessions.md) 的「机器和运行时不可用」），不说成断开连接。日志读取再成功一次才报告恢复，别的请求成功不算。Herdr 断开连接的报告优先：它连不上时报告断开，回来以后日志重新计一分钟。

Herdr 回答了自己的失败或者没有按时回答之后，机器不再相信它还是原来那个服务器：下一页日志之前先重新问一次它是哪个服务器、哪份日志（`agent.events.info`），这期间 Herdr 重启了也能发现。报告之后，到 Herdr 再成功回答一次为止（事件流没有推进的，到日志读取成功一次为止），机器不再报告，也不发布事件流的新位置；回答以后报告一次恢复。客户端只在运行时这样报告，或者运行时打不开时，才告诉控制面运行时不可用。客户端记着运行时最后一次说的状态，和控制面的每一个新连接都先说一次，直到运行时说恢复：控制面在客户端连上、说清楚之前都把这台机器算作离线，以前只在运行时报告的那个连接上说一次，Herdr 在控制面重启或者连接断过一次期间一直断开时，控制面就一直以为是客户端和控制面断开了连接，告诉所有者的原因也就错了。列出 Agent（`processes`）失败时，快照等 5 秒再试，控制面不会因此认为运行时不可用：以前这里失败也报不可用，而 Herdr 回答慢时，每次事件流前进都要列一次 Agent。单个流的暂停留在该进程，健康时不定时查询。

批次为 RPC 信封保留 1024 字节。超过帧预算的事件在原位置报告 `event_too_large`，保留能安全传送的 `turnId` 和 `deliveries`。会话状态的 `journalReason` 提供缺口或暂停的具体原因。

