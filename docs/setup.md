# 部署和配置

Bridge 是 norn 的控制面：它经每台机器上的 Bridge 客户端连接那台机器的运行时（默认是 Herdr），把飞书聊天路由到运行时里的 Agent。每个飞书话题对应运行时里的一个 Agent 会话，细节见 [话题](topics.md)。这份文档讲怎么把 Bridge 和客户端跑起来、需要配置什么：依赖、启动控制面、按发布版安装一台机器（服务、launchd）、环境变量、模型服务、机器上的客户端（配置、运行命令的环境、代理）、所有者通道、Agent 命令的包装脚本、飞书应用、状态目录、管理台，以及目前支持的消息和卡片类型。安装之后怎样更新和回滚，见 [发布和更新](releases.md)。

## 依赖

Bridge 和每台机器上的客户端都需要 Node.js 24+。运行 Agent 的机器需要安装运行时，默认的运行时是 Herdr（别的运行时模块见下面「机器上的客户端」），以及 Agent 配置所选 Agent 的命令行工具（Claude Code、Codex 或 Antigravity CLI `agy`）。项目带仓库时，那台机器还需要 Git 2.31+ 和拉取仓库的权限；起分支名和在私聊里挑项目还需要在那台机器上已登录的 Claude Code CLI，见 [话题](topics.md)。

默认运行时 Herdr 的设置：每台机器上的 Bridge 客户端必须与那台机器的 Herdr server 使用同一用户和相同的 `HOME`、`XDG_CONFIG_HOME`。`herdr --session <name>` 按 `$XDG_CONFIG_HOME/herdr/sessions/<name>/herdr.sock` 查找 server，未设置 `XDG_CONFIG_HOME` 时使用 `$HOME/.config/herdr/sessions/<name>/herdr.sock`。

客户端运行 Herdr 用的是用户的 shell 作为登录 shell 设置的环境（见下面「客户端运行命令的环境」），所以 `XDG_CONFIG_HOME` 要么不设置，要么设置在登录 shell 会读的配置里，例如 zsh 的 `~/.zshenv` 或 `~/.zprofile`、bash 的 `~/.profile`。

## 启动控制面

```bash
cd norn
npm ci
npm start
```

`npm start` 先用 Vite 构建管理台（输出到 `web/dist/`），构建失败则不会启动。从源码运行时使用 `npm ci`，不要加 `--omit=dev`，构建工具在开发依赖中。Bridge 目录需要可写。前端未构建时 `/` 与 `/connect` 返回 503。这样从检出目录运行的控制面和客户端适合开发和试用，它们从不自己更新；长期运行的机器按下面「按发布版安装一台机器」安装。

打开 `http://localhost:8080`。首次启动生成 `state/access-key`，使用该文件中的访问密钥登录。状态目录包含应用凭证和会话配置，不应提交到 Git。

## 按发布版安装一台机器

长期运行的每台机器（控制面所在的机器，和每台运行 Agent 的机器）都装成 [发布和更新](releases.md) 里的布局：`~/apps/norn` 下有各个发布版的 `versions/<ID>`、指向正在运行的那个的 `current`、发布版的安装包 `assets/`，以及启动器 `launcher.mts`；控制面的状态目录是 `~/apps/norn/state`。服务运行的是启动器，之后的更新由 `norn update` 完成，不需要再登录机器。下面是第一次安装的步骤，`<ID>` 是发布版的 ID（GitHub 上 release `norn-<ID>` 的那 12 位），Node.js 路径换成这台机器上装的 24.x（怎样查见下面「客户端的 systemd 服务」）。

1. 取发布版的安装包和它的 SHA-256。控制面所在的机器从 GitHub 取：

   ```bash
   ID=<发布版 ID>
   mkdir -p ~/norn-download && cd ~/norn-download
   curl -fLO "https://github.com/norn-ai/norn/releases/download/norn-$ID/norn-$ID.tar.gz"
   curl -fLO "https://github.com/norn-ai/norn/releases/download/norn-$ID/norn-$ID.tar.gz.sha256"
   sha256sum -c "norn-$ID.tar.gz.sha256"   # macOS 上是 shasum -a 256 -c
   ```

   已经有客户端 token 的机器也可以从控制面取控制面正在运行的发布版，不需要访问 GitHub：

   ```bash
   CP=http://<控制面地址>:8080/api/client/release
   TOKEN=<这台机器的 token>
   curl -fsS -H "Authorization: Bearer $TOKEN" "$CP"   # 回答 {"id": "<ID>", "sha256": "<SHA-256>"}
   curl -fsS -H "Authorization: Bearer $TOKEN" -o "norn-$ID.tar.gz" "$CP/$ID"
   echo "<SHA-256>  norn-$ID.tar.gz" > "norn-$ID.tar.gz.sha256"
   sha256sum -c "norn-$ID.tar.gz.sha256"
   ```

2. 解开，建好布局，检查它能在这台机器上加载：

   ```bash
   mkdir -p ~/apps/norn/versions/"$ID" ~/apps/norn/assets
   tar -xzf "norn-$ID.tar.gz" -C ~/apps/norn/versions/"$ID"
   cp "norn-$ID.tar.gz" "norn-$ID.tar.gz.sha256" ~/apps/norn/assets/
   ln -sfn "versions/$ID" ~/apps/norn/current
   cp ~/apps/norn/versions/"$ID"/releases/launcher.mts ~/apps/norn/launcher.mts
   node ~/apps/norn/current/bin/bridge-client.ts --check   # 控制面所在的机器再检查 bin/bridge-server.ts --check
   ```

   控制面要有它正在运行的发布版的安装包（`assets/` 里），客户端才能从它取；其他机器留着也无妨。启动器装好以后不随发布版更新，只有它本身变了才需要在每台机器上重新复制（见 [发布和更新](releases.md) 的「启动器」）。

3. 控制面所在的机器：用 systemd 用户服务运行控制面，保存为 `~/.config/systemd/user/herdr-bridge.service`（服务名沿用以前的）：

   ```ini
   [Unit]
   Description=norn control plane
   After=network-online.target

   [Service]
   WorkingDirectory=%h/apps/norn
   ExecStart=%h/.local/share/fnm/node-versions/v24.13.0/installation/bin/node %h/apps/norn/launcher.mts server
   EnvironmentFile=-%h/apps/norn/state/model.env
   Restart=always
   RestartSec=2

   [Install]
   WantedBy=default.target
   ```

   `PORT`、`BRIDGE_URL`、`BRIDGE_HOSTS` 这类设置写在 `~/.config/systemd/user/herdr-bridge.service.d/` 下的 drop-in 里（`[Service]` 里加 `Environment=...`）；不需要设置 `BRIDGE_STATE`，按发布版安装的控制面默认用 `~/apps/norn/state`。`Restart=always` 让服务在任何退出之后都再启动：控制面切换发布版正是以退出完成的，`RestartSec=2` 让切换只停两秒。控制面要能访问 `github.com` 和 GitHub 下载 release 时跳转到的存储地址（不用 GitHub API）；只能经代理访问时，在 drop-in 里设置 `BRIDGE_GITHUB_PROXY`，例如 `Environment=BRIDGE_GITHUB_PROXY=http://proxy.example:3128`。这样只有访问 GitHub 的请求经这个代理：找最新的发布版、读 `.sha256`、下载安装包，以及下载跳转到存储地址的那一次。不要用 `https_proxy` 加 `NODE_USE_ENV_PROXY=1`：这个开关作用于整个控制面进程，飞书 SDK 的 HTTP 和 WebSocket 连接、模型服务的请求也会全部经代理。

4. 每台运行 Agent 的机器（包括控制面所在的那台）：用 systemd 用户服务或者 launchd 运行客户端，见下面「客户端的 systemd 服务」和「macOS 上的 launchd」。客户端启动时会写好 `norn` 命令的包装脚本 `~/.local/bin/norn`，不用手写（见下面「Agent 命令的包装脚本」）。

5. Linux 上执行 `systemctl --user daemon-reload && systemctl --user enable --now <服务名>`（macOS 上见 launchd 一节），看日志确认启动器运行了这个发布版、客户端连上了控制面，`~/.local/bin/norn` 已经写好。

## 环境变量

| 环境变量 | 默认值 | 用途 |
| --- | --- | --- |
| `PORT` | `8080` | HTTP 端口 |
| `BIND` | `0.0.0.0` | 监听地址 |
| `BRIDGE_HOSTS` | 空 | 允许访问的额外域名或 IP，逗号分隔，不含端口 |
| `BRIDGE_STATE` | `state` | 状态目录 |
| `BRIDGE_URL` | 空 | 管理台对外地址，例如 `http://host:8080`，生成客户端配置时作为控制面地址，也是「收到外部事件时」触发的自动化任务的接收地址的开头（`<BRIDGE_URL>/hooks/<任务 ID>`）。只能是 http(s) 地址，不带路径、查询参数和 `#`，末尾的 `/` 会去掉；格式不对时 Bridge 不会启动 |
| `BRIDGE_RELEASE_REPO` | `norn-ai/norn` | 更新时从哪个 GitHub 仓库的 release 取发布版（见 [发布和更新](releases.md)），给 fork 用 |
| `BRIDGE_GITHUB_URL` | `https://github.com` | GitHub 的地址，更新时从这里的 release 页面和下载地址取发布版，给测试和 GitHub Enterprise 用 |
| `BRIDGE_GITHUB_PROXY` | 空 | 访问 GitHub 用的代理，http(s) 地址，例如 `http://proxy.example:3128`。只有更新时访问 GitHub 的请求（包括下载跳转到存储地址的那一次）经它，控制面的其他请求照常直连；为空时访问 GitHub 也直连。不是 http(s) 地址时 Bridge 不会启动：Node.js 会不声不响地绕过它用不了的代理地址。需要 Node.js 24.5 或更新的版本 |

默认允许 localhost、127.0.0.1 和当前主机名访问。通过其他地址访问时配置 `BRIDGE_HOSTS`；`BRIDGE_URL` 中的主机名也需要在允许范围内。当前管理台采用单用户密钥登录；公网部署需要 HTTPS 反向代理。

外部系统往自动化任务的接收地址交事件（见 [自动化任务](automation.md) 的「收到外部事件时」）时，发送方要能访问到控制面的这个地址：控制面在内网或者开发机上时，很多线上系统和第三方平台的回调访问不到它，这时由能访问到控制面的程序转交。发送方用的主机名同样要在允许的 Host 里。没有设置 `BRIDGE_URL` 时，接收地址只有路径 `/hooks/<任务 ID>`，发送方用控制面的地址加上它。

## 设置

环境变量只在控制面启动时读一次，改了要重启。所有者会在使用中打开或关掉的功能做成设置：值存在控制面，改了立即生效，重启后还在。

一项设置有一个键、一个名称、一段说明、至少两个取值（每个取值有一个给人看的名称）和一个默认值。取值只能从列出的里面选，没有数字和自由填写的设置，也没有按应用或按群的设置。

- **什么时候生效**：用到设置的代码每次都现读，不留启动时的值，所以改动从下一次用到它时起作用。
- **存什么**：只存被改过的值，连同改的时间和改的人。没有改过的设置跟着默认值走，以后的发布版改了默认值，它也跟着变。改成现在的值不算改动。
- **不认识的值**：存着的值对应的设置不存在，或者设置不再允许这个值时，它不起作用，按默认值算，控制面照常启动。
- **日志**：每次改动写一条日志（类别「设置」），写明哪一项、从什么改成什么、谁改的。

norn 自己的设置：

| 键 | 名称 | 取值 | 默认 | 作用 |
| --- | --- | --- | --- | --- |
| `official-send` | 经飞书官方接口发送 | `on`、`off` | `on` | 打开时，所有者确认过的草稿在话题所在的应用有所有者登录时经飞书官方接口发送，飞书会标明由哪个应用发送。关闭后所有草稿都经所有者通道发送，和没有登录时一样。登录本身保留，重新打开后照常使用。见 [以所有者身份发消息](messages.md) 的「走哪条路」 |
| `agent-prefix` | 消息开头加【Agent 消息】 | `on`、`off` | `on` | 打开时，经所有者通道发送的消息以「【Agent 消息】」开头，收到的人能看出是 Agent 起草的；关闭后只发正文。经飞书官方接口发送的消息两种情况都不加，因为飞书已经标明由哪个应用发送。见 [以所有者身份发消息](messages.md) 的「发送时的前缀」 |
| `resident-goals` | 常驻 Agent 推进任务 | `on`、`off` | `off` | 打开后，所有者单聊里的常驻 Agent 推进没有指定负责会话的任务。有新问题等所有者时优先叫醒，其他变化至少间隔 5 分钟，没有进展时逐次延长。每天 10:00 给它一次总览，10:00 到 22:00 之间首次启用时立即给。22:00 到次日 9:00 照常叫醒，提醒它只在有急事时通知所有者。关闭后不再叫醒它，还没交给它的那次撤回，指定了负责会话的任务照常。见 [跨话题的任务](goals.md) 的「常驻 Agent 负责其余的任务」 |
| `knowledge-before-command` | 运行命令前先看知识条目 | `on`、`off` | `off` | 打开时，Agent 要运行知识条目写明的命令，会先被拦下一次并看到条目的内容，再运行就放行；同一个会话里，同一条目 4 小时内只拦一次。只对打开之后启动或者重新启动的 Agent 生效。关闭后不再拦下任何命令，之后启动的 Agent 也不带这个 hook。见 [知识库](knowledge.md) 的「运行命令前先看条目」 |

`official-send` 和 `agent-prefix` 的改动只影响还没有开始发送的草稿。等所有者确认的卡片上写的发送方式或者正文开头因此变了时，点「发送」不会按新的样子直接发出，而是先换成新卡片，由所有者看过再点一次；已经发出一部分、或者可能已经发出的草稿按原来的样子发完。

`agent-prefix` 代替了以前的环境变量 `BRIDGE_AGENT_MESSAGE_PREFIX`，控制面不再读它。以前把它设成 `off` 的部署，更新以后前缀会重新加上，要把这项设置关掉；drop-in 里的那一行可以删掉，除非还要回滚到没有设置的发布版。

### 在哪里改

所有者在和机器人的单聊里对 Agent 说要打开或关掉什么，Agent 用 `norn setting list` 找到对应的那一项，用 `norn setting set <键> <取值>` 改，再告诉所有者原来的值和现在的值。这和让一个话题负责任务（`norn goal lead`）是同一条规则（`topics/owner-turn.ts`）：只有所有者单聊里的话题、在所有者亲自提出要求的那一轮才能改，话题的回复也不能还转给群里的话题。群里的话题、有群成员参与的一轮、后台会话和自动化任务的运行都不能改，命令会说缺什么。`norn setting list` 会列出这个部署用了哪些功能，所以只能在回复不会到群里的会话里用：单聊里的话题、它的后台会话，和挂在这个单聊上的自动化任务。

也可以在管理台的「工作配置 / 设置」页直接查看和切换每一项，不弹确认，改动立即生效；Agent 用不了时（例如额度用完、机器断线）可以直接在这里改。

脚本用访问密钥调用 `POST /api/settings/set`（见 [HTTP 接口](api.md) 的「设置」）。

### 外部程序的设置

和 norn 配合的外部程序也可以把自己的开关登记到这里，这样所有者在同一个地方改，程序不用自己存、也不用重启。例如一个同步日历的程序，来源叫 `calendar`：它启动时用 `POST /api/settings/define` 交出自己的全部设置，每次要用时用 `GET /api/settings` 读现在的值（见 [HTTP 接口](api.md) 的「设置」）。

- 再次登记会整个替换这个来源之前的登记。还在、而且取值仍然允许的设置保留改过的值；其他改过的值删掉，以后重新登记同一个键时从默认值开始。
- 登记要么全部生效，要么全部不生效：有一项不对，之前的登记原样保留。
- 来源不能叫 `norn`，键不能和 norn 的或者别的来源的设置相同。以后的发布版给 norn 加了一项设置，键和某个外部程序已经登记的一样时，以 norn 的为准：外部程序的那一项不再列出，它的值也不会用在 norn 的这一项上；这个程序要换一个键重新登记。

## 外部插件

插件由控制面所在机器运行。它与控制面有相同的系统权限，只安装自己信任的包。先按[插件示例](plugins.md#写一个插件)准备清单、入口和依赖，用访问密钥调用 [插件管理接口](api.md#插件管理接口)上传。控制面不下载依赖，不需要在每台机器上部署插件，也无需重启服务。

1. 调用 `GET /api/plugins`，检查名称、`enabled` 和 `running`。客户端连上后，`norn --help` 会列出可用的插件命令。
2. 在设置中用 `plugin-<包名>` 停用或启用。额外的选项也在这里，来源是包名。停用会撤回排队的输入，保留设置值和数据。
3. 换版前用 `GET /api/plugins/read?name=<包名>` 备份程序。另行备份状态目录，其中 `plugins/<包名>/data/` 存放插件自己的数据，`tasks.db` 保存包、事件、交付进度和输入凭据。使用一致的数据库备份，保留同一时刻的 `state.json`。上传同名新包即可替换。启动失败时检查插件列表中的 `lastError` 和控制面日志。

通用命令转发从机器协议 25 开始。协议 24 的客户端收到关闭码 4002，仍能通过原有发布版 HTTP 接口跟随控制面更新。之后插件新增命令、参数和设置无需升级客户端。

## 模型服务

Bridge 用一个便宜的模型做几件小事：给话题的分支起名、私聊话题挑项目、给话题和定时任务的运行挑 Agent 配置（这三件是同一次调用；群聊的绑定固定了配置时不挑配置）、在绑定卡片上猜群的项目、从项目仓库的 README 写一句项目描述。它们由控制面直接调用一个 OpenAI 兼容的服务，所有机器用同一个，和机器上的 Claude 配置无关。服务由控制面进程的三个环境变量配置：

| 环境变量 | 用途 |
| --- | --- |
| `BRIDGE_MODEL_BASE_URL` | 服务的地址，到 `/chat/completions` 之前，例如 `http://127.0.0.1:18080/v1` |
| `BRIDGE_MODEL_API_KEY` | 密钥，作为 `Authorization: Bearer` 发送 |
| `BRIDGE_MODEL_NAME` | 请求里的 `model` |
| `BRIDGE_MODEL_REASONING_EFFORT` | 可选，请求里的 `reasoning_effort`，不设时是 `minimal`；设成空值就不发送，给不接受这个参数的模型用 |

请求是 `POST <地址>/chat/completions`，请求体 `{model, reasoning_effort, messages:[{role:'user',content:提示词}]}`。这些回答只有一行，先思考的模型要 10 到 20 秒，`minimal` 让它不思考（2026-11-09 用 seed-evolving-auto 实测：`minimal` 约 2 秒，`low` 约 11 秒）。回答取 `choices[0].message.content`(`reasoning_content` 忽略),20 秒超时，用 Node.js 自带的 `fetch`。

三项缺一项、请求失败、超时、返回非 2xx 或没有文字，都当作这次调用失败，调用方各自退回：分支用随机名，私聊话题在一个空目录里开始，Agent 配置用默认的那套，绑定卡片不预选项目，项目描述留空；原因记在日志里，日志、错误信息、状态文件和 `/api/state` 里都没有密钥。

部署时把三项写进状态目录里的 `state/model.env`（权限 600，不提交到 Git），每行一项：

```
BRIDGE_MODEL_BASE_URL=http://127.0.0.1:18080/v1
BRIDGE_MODEL_API_KEY=<密钥>
BRIDGE_MODEL_NAME=<模型名>
```

控制面的 systemd 用户服务（`herdr-bridge`）的 `[Service]` 里有一行 `EnvironmentFile=-%h/apps/norn/state/model.env`（见上面「按发布版安装一台机器」；开头的 `-` 让文件不存在时服务照常启动，只是没有模型服务）。改了这个文件要重启服务。

## 机器上的客户端

每台运行 Agent 的机器（包括 Bridge 所在的这台）运行一个 Bridge 客户端 `bin/bridge-client.ts`，由启动器运行（见上面「按发布版安装一台机器」）。客户端用这台机器自己的 token 主动连接 Bridge 的 HTTP 端口（WebSocket，路径 `/api/client`），保持一条长连接，断开后自己重连，并跟着控制面运行的发布版更新自己（见 [发布和更新](releases.md)）。客户端只用 Node.js 自带的模块，机器上有 Node.js 24 就能运行，不需要 `npm install`，也不需要构建管理台。唯一的例外是压缩超过 10 MB 的图片（见 [话题](topics.md) 的「Agent 在回复里发图」）：它在第一次用到时才加载 `pngjs` 和 `jpeg-js`，发布版自带；不是从发布版运行、没有 `node_modules` 的客户端只是发不出这样的图，其他功能不受影响。

Bridge 在机器上做的每件事（调用 Herdr CLI、建目录、写入和删除附件、准备和删除话题的工作目录、准备 Agent 的启动、起分支名和挑项目、放置 skill）都经这条连接交给客户端，由客户端在本机完成，见 [机器和客户端](machines.md)的「机器上的操作」。Bridge 自己不执行 ssh，也不在本机直接操作机器，所以 Bridge 所在的这台机器同样要装客户端。

客户端还在本机打开一个 Unix socket，把这台机器上 `norn schedule`、`norn skill`、`norn message`、`norn task`、`norn goal`、`norn setting`、`norn call` 和 `norn knowledge` 的请求转给 Bridge。socket 的位置、权限、字符上限和请求怎么走，见 [机器和客户端](machines.md) 的「本机命令的 socket」；这几个命令各自的行为分别见 [自动化任务](automation.md)、[以所有者身份发消息](messages.md)、[Skill 平台](skills.md)和 [知识库](knowledge.md)。

客户端也注册为本机 Herdr server 的 relay，把 Herdr 交给它的跨机器请求和调用通知经这条连接转给 Bridge，见 [机器和客户端](machines.md)的「跨机器调用 Agent」。

安装步骤：

1. 在管理台的「机器连接」页选中机器，在详情顶栏点「生成 token」，确认后对话框显示这台机器的客户端配置：

   ```json
   {
     "url": "ws://<Bridge 的地址>:8080/api/client",
     "token": "<token>"
   }
   ```

   配置只显示这一次，Bridge 只保存 token 的 SHA-256 摘要。`url` 取 `BRIDGE_URL`，没有配置时取浏览器打开管理台用的地址，https 对应 `wss://`。这台机器访问 Bridge 要用别的地址时（例如只能用 IP），把 `url` 改成那个地址；它的主机名或 IP 要在 Bridge 允许的 Host 范围内（见上面的 `BRIDGE_HOSTS`），否则 Bridge 以「不允许的 Host」拒绝连接。配置丢了就点「重新生成 token」：旧 token 立即失效，正在用它连接的客户端被断开。

2. 在那台机器上把配置保存为 `~/.config/herdr-bridge/client.json`，权限 600（`chmod 600`）。文件里有 token，其他用户能读到它时客户端拒绝启动。位置可以用环境变量 `BRIDGE_CLIENT_CONFIG` 另外指定；设置了 `XDG_CONFIG_HOME` 时默认位置在它下面。

   运行这台机器上 Agent 的是配置里的 `runtime` 项：`module` 是运行时模块文件的绝对路径或 `~/` 开头的路径（`~/` 是这台机器的 home 目录），`settings` 是原样交给模块的对象，两项都可以省略；整个 `runtime` 省略时用自带的 Herdr 运行时（`runtimes/herdr/`）。

   Herdr 运行时的 `settings.bin` 是 Herdr 程序的路径，默认 `~/.local/bin/herdr`，装在别处时写绝对路径或 `~/` 开头的路径；`session` 是它连接的 Herdr session，默认 `default`，例如 `"runtime": {"settings": {"bin": "~/bin/herdr", "session": "work"}}`。Herdr 的路径和 session 只写在这台机器自己的配置里，管理台不再设置 session。

   `runtime.settings.update` 是布尔值，默认 `false`。确认这台机器只运行一个 Herdr 会话、`bin` 是可替换的普通文件且与运行中的服务一致后，可在原有设置中加上 `"update": true`。保留原来的 `bin` 和 `session`。重新启动 norn 客户端读取配置，保持 Herdr 服务运行。依赖和首次启用步骤见[运行时更新](releases.md#运行时更新)。

   配置里旧的顶层 `herdr` 项已经不用，客户端遇到它拒绝启动，并说明怎样改成 `runtime.settings.bin`。

3. 用 systemd 用户服务运行客户端（macOS 见下面「macOS 上的 launchd」）。

### 客户端的 systemd 服务

保存为 `~/.config/systemd/user/herdr-bridge-client.service`（服务名沿用以前的）：

```ini
[Unit]
Description=norn client
After=network-online.target

[Service]
ExecStart=%h/.local/share/fnm/node-versions/v24.13.0/installation/bin/node %h/apps/norn/launcher.mts client
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
```

systemd 不读 shell 的配置，用 fnm 安装的 Node.js 不在服务的 PATH 上，所以 `ExecStart` 写 Node.js 的绝对路径（`%h` 是 home 目录），版本号换成这台机器上装的 24.x。`fnm exec --using=24 -- node -e 'console.log(process.execPath)'` 可以查到这个路径；不要用 `fnm env` 设置的 `fnm_multishells` 下的路径，那是某一次 shell 会话的临时链接。启动器用同一个 Node.js 运行发布版的入口，准备发布版时的 `--check` 也用它检查。

`Restart=always` 让服务在任何退出之后都再启动：客户端切换发布版时以状态 0 退出，启动器试运行失败时以状态 1 退出，都要再启动。然后执行 `systemctl --user daemon-reload && systemctl --user enable --now herdr-bridge-client`；退出登录后也要运行时，执行一次 `loginctl enable-linger`。日志在 `journalctl --user -u herdr-bridge-client`，启动器的日志以 `norn-launcher:` 开头。

### macOS 上的 launchd

保存为 `~/Library/LaunchAgents/dev.herdr.bridge-client.plist`（Label 沿用以前的）。launchd 不展开 `~` 和 `$HOME`，路径都写绝对路径，`<用户名>` 换成这台 Mac 的用户名，Node.js 路径换成这台机器上装的 24.x：

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>dev.herdr.bridge-client</string>
  <key>ProgramArguments</key>
  <array>
    <string>/Users/<用户名>/.local/share/fnm/node-versions/v24.13.0/installation/bin/node</string>
    <string>/Users/<用户名>/apps/norn/launcher.mts</string>
    <string>client</string>
  </array>
  <key>WorkingDirectory</key>
  <string>/Users/<用户名>/apps/norn</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>/Users/<用户名>/Library/Logs/herdr-bridge/client.log</string>
  <key>StandardErrorPath</key>
  <string>/Users/<用户名>/Library/Logs/herdr-bridge/client.log</string>
</dict>
</plist>
```

`KeepAlive` 为 true 时 launchd 在任何退出之后都再启动它，和 systemd 的 `Restart=always` 一样；`ThrottleInterval` 是两次启动之间至少隔的秒数。日志目录要先建好（`mkdir -p ~/Library/Logs/herdr-bridge`）。加载：`launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/dev.herdr.bridge-client.plist`；改了 plist 之后先 `launchctl bootout gui/$(id -u)/dev.herdr.bridge-client` 再加载；手动重启客户端：`launchctl kickstart -k gui/$(id -u)/dev.herdr.bridge-client`（`norn client update` 也是这样重启的）。

客户端直接连接 `url` 里的地址，不经过 `http_proxy`、`https_proxy` 这类变量设置的代理：Node.js 24 自带的 WebSocket 默认不读这些变量。设置了 `NODE_USE_ENV_PROXY=1` 或者 `--use-env-proxy`（让 Node.js 使用这些变量）时，客户端拒绝启动。

读不到配置文件、配置文件权限不对或者内容无效时，客户端以状态 1 退出，服务隔几秒再启动它。同一台机器的另一个客户端连上 Bridge 时，旧的那个以状态 0 退出、不再重连；服务在任何退出之后都再启动它，再启动的客户端又顶掉新的那个，见 [机器和客户端](machines.md)的「客户端连接」。

所以不要为了试一下而在已经运行着客户端的机器上再运行 `bin/bridge-client.ts`：它会顶掉正在运行的那个，几秒后服务再启动的客户端又把它顶掉，中间这台机器的连接断一下。两台机器配置了同一个 token 时，两边的服务会这样一直轮流顶掉对方，管理台的日志里每隔几秒有一条「替换了之前的连接」，这是配置错误。`bin/bridge-client.ts --help`（或 `-h`）只打印用法，`--check` 只加载客户端的代码（准备发布版时用，见 [发布和更新](releases.md)），带其他任何参数时打印用法错误并以状态 2 退出；这几种情况都不读配置文件、不连接 Bridge。只有不带参数时它才连接。

客户端和 Bridge 的协议版本不同时 Bridge 拒绝连接，管理台的机器卡片显示「客户端被拒绝」和原因。按发布版安装的客户端会跟着控制面运行的发布版更新自己，被拒绝时也会（见 [发布和更新](releases.md)），所以更新只需要在控制面所在的机器上运行 `norn update`。token 不对、Host 不在允许范围内时 Bridge 不知道是哪台机器，原因只出现在客户端的日志里。

## 客户端运行命令的环境

systemd 不读 shell 的配置，服务的 PATH 里通常没有 `~/.local/bin`，也没有 fnm、nvm 这类工具加的目录，按服务自己的 PATH 有时找不到 `git`。客户端启动时用用户的 shell(`$SHELL`，没有时取 passwd 里登记的 shell)作为登录 shell、不带终端运行一次 Node.js，参数固定（`<shell> -l -c 'exec "$@"' sh <node> -e <打印环境的代码>`，不拼接命令字符串），取得这个 shell 设置好的环境；之后 Herdr 和 git 都在这份环境里直接运行，不经过 shell，参数原样传递。

zsh 读 `~/.zshenv` 和 `~/.zprofile`，bash 读 `~/.bash_profile` 或 `~/.profile`，所以 unit 文件里不写 PATH，`git` 要在这些文件设置的 PATH 上。用登录方式，是因为 bash 不以登录方式运行时一个启动文件都不读：以前 Bridge 经 SSH 执行命令时，sshd 用的是非登录的 `<shell> -c`,zsh 读 `~/.zshenv` 就够了；登录 shell 是 bash 的机器，`git` 以前只能靠 Bridge 服务自己的 PATH 找到，现在从 `~/.profile` 取。

这份环境去掉所有 `HERDR_*` 变量（否则 Herdr 和 Agent 的 hook 会把状态报到启动客户端的那个 pane 上），也去掉 shell 给自己设置的 `PWD`、`OLDPWD`、`SHLVL` 和 `_`。shell 的启动文件打印的内容不影响结果：Node.js 在一个 NUL 字符之后才输出环境，客户端只读这之后的部分。

环境只在客户端启动时取一次，改了 `~/.zshenv` 之后要重启客户端（`systemctl --user restart herdr-bridge-client`）。shell 运行失败或者 10 秒内没有结束时，客户端在日志里记一行原因，命令改用客户端自己的环境（同样去掉 `HERDR_*`）运行：配置里的 Herdr 按路径照样能找到，只在 shell 的 PATH 上才有的程序（例如 `git`）找不到，clone 和 worktree 会失败。

比较过的做法：每条命令都经 `<shell> -c` 执行，环境总是最新的，但每条命令都多启动一次 shell，shell 启动文件打印的内容还会混进 Herdr 输出的 JSON；在 unit 文件里写死 PATH，每台机器要单独维护一份，而且会和 shell 的配置不一致；不用登录方式，登录 shell 是 bash 的机器拿不到任何 PATH。

## 所有者通道

Bridge 以所有者身份读飞书消息和聊天，都经一个「所有者通道」接口完成。以所有者身份发消息也经它，除非话题所在的应用有所有者登录、设置 `official-send` 打开、可以用飞书的官方接口（见 [以所有者身份发消息](messages.md)的「走哪条路」）。Bridge 本身不含任何具体实现。接口的定义在 `machines/owner-channel.ts`，通道有一个名字（`name`），以及这些方法：

- 读一条消息（`message`）、读一个聊天（`chat`）；
- 带 @ 的文字消息在幂等键（`clientId`）下发送或引用回复（`send`、`reply`，回复可以发进话题）；
- 发图片（`image`，同一个 `clientId` 只发一次）；
- 发文件（`file`，不幂等，每次调用都会再发一次，所以发送进度由 Bridge 的 outbox 记录）；
- 可选的给聊天开放文档权限（`docAccess`），以及给不经通道发出的消息开放文档权限（`docAccessAt`）：按聊天和精确到毫秒的发送时间找到所有者自己的那一条，找不到或者不止一条时拒绝。没有 `docAccessAt` 时，要开放文档权限的草稿都经通道发出，见 [以所有者身份发消息](messages.md)的「文档权限」。

出错用带 `code` 的错误：

| 错误码 | 含义 |
| --- | --- |
| `channel_unreachable` | 没有连上、超时，或者通道不能确定消息发没发出去：发送可能已经发出也可能没有。错误信息是具体的原因（例如登录过期），和 `channel_refused` 的一样给 Agent 和所有者看；只知道没有响应时留空，或者写「<通道名> 没有响应」 |
| `channel_refused` | 通道回答了错误，发送肯定没有发出去；错误信息是给 Agent 和所有者看的说明，不含凭据 |
| `invalid_params` | 传给通道方法的参数不符合 `machines/owner-channel.ts` 里对应方法的参数定义，由通道的模块自己抛出 |
| `channel_unconfigured` | 由客户端回答，表示这台机器没有配置所有者通道 |

聊天 ID、消息 ID 和用户 ID 是通道自己的 ID，与机器人开放平台的 `oc_…`、`om_…` 不是同一套，Bridge 只把它们当数据保存。

聊天和消息还有几个可选的字段，Bridge 靠它们找到官方接口里的同一个聊天和同一条消息。通道不给时，发到那里的草稿照旧经通道发出：

| 字段 | 含义 |
| --- | --- |
| `openChatId` | 这个聊天在开放平台上的 ID（`oc_…`） |
| `topicGroup` | 群里的每条消息都开一个话题时为 true |
| `root` | 消息是话题里的回复时，话题第一条消息的 ID 和发送时间：`{messageId, at}` |
| `own` | 这条消息是不是所有者自己发的。确认卡片靠它写明回复会 @ 谁；它和官方接口给出的发送人矛盾时，草稿经通道发出 |
| `sender.bot` | 发送人是不是机器人。官方接口没法 @ 机器人，经它回复机器人的消息时只引用、不 @；没有说明时按人处理，查不到发送人的草稿经通道发出 |

`at` 和 `root.at` 要精确到毫秒：两边的消息靠发送时间对上。

`message` 和 `chat` 的参数带 `officialIds: true` 时，才要为 `openChatId` 和 `root` 另发请求去查。Bridge 只在话题所在的应用有有效的所有者登录、设置 `official-send` 又打开时带上它；不带时，通道只做读取本身要做的请求，手上已经有的可以照样给出。以前的通道模块不认识这个参数，照旧回答。

通道是一个模块文件，由所在机器的客户端按自己的配置加载。模块的默认导出是一个函数，参数是配置里的 `settings`，返回（或异步返回）一个实现了上述接口的对象；模块只引用 `machines/owner-channel.ts` 的类型，运行时不依赖 Bridge 的任何文件，可以放在 Bridge 仓库之外。在那台机器的 `~/.config/herdr-bridge/client.json` 里加一项：

```json
"ownerChannel": {"module": "/绝对路径/channel.ts", "settings": {…}}
```

`module` 是模块文件的绝对路径，或者以 `~/` 开头的路径；`settings` 是任意对象，原样交给模块，可以省略。`settings` 里的凭据只写在这个文件里（配置文件权限仍是 600），控制面的配置和日志、Herdr、Agent 以及客户端运行的程序的环境里都没有它。

通道名只能是小写字母、数字和连字符，字母开头，最多 32 个字符；Bridge 把通道读来的消息记为任务的来源，引用写成 `<通道名>:<消息 ID>`，通道改名后，旧的引用就认不出来了。客户端启动时导入模块并创建通道，模块读不到、没有默认导出函数、通道缺 `name` 或缺方法时，客户端在日志里写明原因并以状态 1 退出。没有这一项的机器不提供所有者通道，它的客户端对所有者通道的请求回答 `channel_unconfigured`。

客户端连接控制面的握手里带上通道名（`ownerChannel`），通道有 `docAccessAt` 时也说明（`docAccessAt: true`）。控制面把所有者通道的请求发给「已启用、客户端在线、握手里带了通道名」的那一台机器；没有这样的机器时，来源读取、起草和发送分别给出「没有机器配置所有者通道」，有两台以上时给出「所有者通道同时由 … 提供，配置有误」并在日志里记一行，都不会改走机器人身份发送。通道名在控制面进程里记到下一次握手之前，所以提供通道的机器暂时离线时，已有来源的引用仍然认得出。控制面不需要为此设置环境变量；换一台机器提供通道，只要在新机器的 `client.json` 加上这一项、在旧机器上去掉。

## Agent 命令的包装脚本

给 Agent 用的 `task`、`message`、`schedule`、`skill`、`knowledge` 和 `call`，以及运维用的 `update`，都是 `norn` 的子命令，经每台机器上的 `~/.local/bin/norn` 这一个包装脚本运行。这个脚本由按发布版安装的客户端生成和维护，不用手写。客户端每次启动时检查它：

- 文件不存在时，客户端写出它，权限 755；没有 `~/.local/bin` 时先建这个目录。
- 文件带下面的标记行，但内容和客户端要写的不同时，客户端重写它。写的时候先写临时文件再改名，Agent 不会运行到写了一半的脚本。
- 文件不带标记行时，那是另外写的，客户端不动它，只在日志里记一行。要自己维护这个文件，删掉标记行就行。
- 从仓库检出直接运行的客户端（开发时、测试里）不碰这个文件：它不在安装目录里，脚本没有可以指向的发布版。

写出的脚本是这样的，第二行就是标记行，客户端只认这一整行：

```sh
#!/bin/sh
# 由 norn 客户端生成和维护，改动会被覆盖；要自己维护这个文件，删掉这一行。
exec '<node>' '<安装目录>/current/bin/norn.ts' "$@"
```

`<node>` 是客户端自己用的 Node.js（`process.execPath`），也就是客户端的服务里写的那个；`<安装目录>` 是客户端所在的安装目录，通常是 `~/apps/norn`（见上面「按发布版安装一台机器」）。两个路径都放在单引号里，路径里有空格、引号或 `$` 也原样传给 Node.js。

脚本运行 `current` 指向的发布版里的命令，所以更新和回滚之后命令跟着换，脚本不用重写；回滚到还不维护脚本的旧发布版时，脚本照常能用，每个发布版里都有 `bin/norn.ts`。Node.js 换了路径（例如升级）之后，把客户端的服务改成新的路径并重启，客户端启动时就把脚本里的路径也改过来。

以前按这份文档手写的脚本没有标记行，客户端不会改它。要交给客户端维护，给它加上标记行，或者删掉这个文件，客户端下次启动时就会重写。客户端不改 PATH：`~/.local/bin` 要在 Agent 所在 shell 的 PATH 上。

## 机器连接

在「机器连接」页点列表标题右侧的 `+` 添加机器，只填名称；保存后直接进入生成 token 的对话框，按上面「机器上的客户端」把配置装到那台机器上。机器名称不能和别的机器重复，只能由 1 到 64 个英文字母、数字、`-`、`_` 或 `.` 组成（Herdr 对 relay 机器名的要求），否则保存时被拒绝：其他机器上的 Agent 用 `<Agent>@<机器名称>` 指明这台机器上的 Agent，见 [机器和客户端](machines.md)的「跨机器调用 Agent」。

改了名称之后，Bridge 以关闭码 4006 断开这台机器的客户端，客户端重新连上，从 hello 的回答拿到新的名称，运行时按新的名称重新加入跨机器调用的网络（Herdr 运行时重新注册 relay）。已有的机器不做迁移：升级前名称重复或者不合规则的，先在管理台改名。

机器是否在线就是它的客户端是否连着：列表项与详情的「基本配置」里显示「客户端在线」和客户端所在的主机名，没有连着时显示「客户端离线」，协议版本不一致时显示「客户端被拒绝」和原因。客户端在线时，客户端在连接建立和运行时有变化时上报状态，控制面在重新启用机器或从故障恢复时主动查询，详情里显示 Herdr 的状态（已连接，或者连接失败和原因）、运行中的 Agent 数量以及 Agent 列表；客户端不在线时 Herdr 状态显示「离线」。

「断开」让 Bridge 停止使用这台机器：暂停读取事件，不再在上面开话题、发消息、接管 Agent 或者接受 `norn schedule` 的请求，客户端照样连着，Herdr 里的 Agent 继续运行；「连接」恢复。保留这个开关，是为了不用登录那台机器、停掉客户端，就能在管理台让 Bridge 暂时不碰它。改名和移除需要先断开，生成和重新生成 token 不需要。

新话题没有可用机器时，Bridge 提示稍后重发。已有会话在机器离线期间保留输入。断线持续 30 秒且有未完成的工作时，所有者收到一次提示。客户端重连后，控制面从已保存的游标补读事件，再继续交付输入。

## 飞书应用

在「平台连接」页点击添加飞书，在官方页面新建或选择已有应用。确认后自动保存凭证并建立长连接。新应用创建者自动加入允许名单；也支持手动填写已有应用凭证。连接成功和验证凭证后，应用名称和头像以飞书机器人为准。

### 检查和申请权限

新建应用时只申请「收发消息」这一组应用身份权限（`tenant`）。在管理台「平台连接」页打开应用详情时，「权限」区块会自动查询「收发消息」和「以你的身份发送」两组权限，列出缺少的权限名，点击「申请权限」后会弹出二维码和「在飞书打开」确认链接（也可直接调用[权限接口](api.md#飞书应用权限和所有者登录)）。关闭弹窗不会取消流程，等待期间该行显示「等待确认」，点开可回到弹窗；点击「取消」才停止等待。确认后控制面会重新查询生效情况，全部开通时自动刷新列表；仍有权限未开通时提示「已提交申请，等管理员审批」，审批后点击「重新检查」即可。

创建应用和申请权限的链接只接受 `open.feishu.cn`、`open.larksuite.com` 和 `open.larkoffice.com`，登录链接还可以是对应的 `accounts` 域名，其他链接按出错处理。自定义域名支持查询权限，在线申请和登录仅支持飞书和 Lark 官方域名，管理台会禁用对应按钮并提示在开发者后台操作。

补权限不会更改事件和回调订阅，应用的连接也不受影响。如果飞书返回的密钥与保存的不同，控制面等这个应用之前提出的操作完成后保存新密钥，已启用的应用断开后用新密钥重新连接，连不上时按下面「连接和重试」的规则重试。如果这时应用已经移除、换了 App ID 或开放平台域名，或者申请已经取消，新密钥不保存。移除应用、更换 App ID 或切换开放平台域名会取消进行中的权限申请，只改允许名单或密钥不会。自定义域名支持查询权限，在线申请和登录仅支持飞书和 Lark 官方域名。

手动添加应用时，请配置下列机器人权限、事件和回调。

- 发送消息（`im:message:send_as_bot`）、接收单聊消息（`im:message.p2p_msg:readonly`）和群内提及（`im:message.group_at_msg:readonly`），以及读取机器人基本信息（`application:bot.basic_info:read`）；
- 读取消息、下载消息里图片和文件的权限（`im:message:readonly`，已有 `im:message` 也可以）；
- 发送和删除消息表情回复的权限（`im:message.reactions:write_only`）；
- 上传图片的权限（`im:resource`）：Agent 在回复里写的图片（见 [话题](topics.md) 的「Agent 在回复里发图」）由机器人上传到飞书。没有它时上传被飞书拒绝，卡片里原来写图片的地方换成「[图片未能发送：应用缺少权限 im:resource，请所有者在飞书开发者后台开通并发布新版本]」，其余内容照常发出；
- 斜杠命令的读写权限（`application:app_slash_command:read`、`application:app_slash_command:write`）；
- 读取群名称的权限（`im:chat:readonly`）；
- 要用「收到消息时」触发的自动化任务（见 [自动化任务](automation.md)），或者让群里别的机器人 @ 机器人开话题、在话题里说话（见 [话题](topics.md) 的「谁能说话」），还需要「获取群组中用户和机器人消息」（`im:message.group_msg.include_bot:read`）：没有它，飞书不把别的机器人在群里发的消息推给应用，这类任务永远不会触发，别的机器人的 @ 也收不到。「获取群组中所有消息」（`im:message.group_msg`）只含用户的消息，不够；
- 消息事件 `im.message.receive_v1` 和群信息变更事件 `im.chat.updated_v1`（群改名后绑定跟着改名），通过长连接接收事件；
- 审批与提问卡片还需要订阅卡片回调 `card.action.trigger`（在开放平台「事件与回调」的回调配置中选择长连接接收），然后发布应用。

发送和更新卡片使用发消息的权限（`im:message:send_as_bot`），不需要另加权限。COT（见 [话题](topics.md)的「执行过程」）接口的文档没有写所需权限，Bridge 按发消息的权限使用；如果实测需要别的权限，COT 创建会失败并退回表情，日志里有飞书返回的错误码。

官方接入流程已订阅卡片回调和群信息变更事件，并申请斜杠命令的读写权限、`im:resource`、`im:message:readonly`、`im:chat:readonly` 和 `im:message.group_msg.include_bot:read`（这一项在有的租户里要管理员审批，批下来之前「收到消息时」的任务不会触发）；已有应用可以按组补权限，事件和回调仍需在开发者后台订阅并发布。缺少 `im:message:readonly` 时图片和文件下载失败，话题里会提示，读不到话题里的其他消息（读话题用同一个权限），消息不带上下文发给 Agent，日志里有一行原因；缺少 `im:chat:readonly` 时读不到群名，绑定保持原名（建绑定卡片上的群聊叫「群聊」），连接日志里有一条说明；按「新群的默认设置」自动绑定时同样读不到群名，建出来的绑定也叫「群聊」。

检查按身份区分权限。同一身份下已满足操作要求的权限不会重复申请。例如，应用身份的 `im:message` 同时满足发送消息、更新卡片、读消息和操作表情的要求，`im:chat` 可以代替 `im:chat:readonly`。只有飞书文档写明 Bridge 用到的每个接口都接受的权限才算满足，其余按缺少处理，所以有的权限可能多报一项，申请后即可消除。例如 `im:message.history:readonly` 能下载文件和列出历史消息，但读取单条消息的接口没有列出它，`im:chat:read` 能读群名称，但读不到群成员，两者都不能代替上面列出的权限。检查结果只反映已开通的权限，无法确认机器人能力、订阅配置或实际可访问的聊天范围。

### 所有者登录

「以你的身份发送」需要单独申请下列用户身份权限（`user`）。登录以后，这个应用的话题里由你确认的草稿改经飞书的官方接口发出，飞书会标明消息由这个应用发送（见 [以所有者身份发消息](messages.md)的「走哪条路」）。取消登录后恢复成都经所有者通道发出。

- `im:message` 和 `im:message.send_as_user` 用于以你的身份发送和回复消息。
- `im:message.group_msg:get_as_user` 和 `im:message.p2p_msg:get_as_user` 用于在群聊和单聊中定位消息。
- `im:chat.members:read` 用于查找群成员。
- `offline_access` 用于在你离线时续期。

权限开通后，在应用详情的「以你的身份发送」区块点击「登录」（或调用[登录接口](api.md#飞书应用权限和所有者登录)）生成二维码和确认链接，在飞书或 Lark 确认。未开通「以你的身份发送」权限组时「登录」按钮不可点。登录后管理台显示授权账号、登录时间和「有效，自动续期」（不显示每 2 小时自动续期的访问凭证到期时间）；失效时显示原因并提供「重新登录」；点击「退出登录」经确认后删除本地凭证并请求飞书撤销授权，若远端撤销未能确认会显示提示。控制面会核对授权账号在这个应用下的 `open_id`，只保存允许名单中账号的登录。每个应用独立登录。登录时没有取得的权限，后续续期也不会补上，请在开通后重新授权。

控制面把登录凭证单独保存在状态目录的 `owner-logins.json` 中，文件权限为 `0600`。每次更新都先写完整的临时文件，再改名替换原文件。续期凭证只能用一次，所以保存续期得到的新凭证失败时，临时文件（`owner-logins.json.renewed-` 开头，权限同样是 `0600`）会留下，写完内容后同步磁盘失败时也一样。控制面每分钟重试保存，重启后从最新的一份恢复，保存成功后全部删除；内容不完整的直接删除。启动时读取失败的临时文件不删除，日志会记一条，下次启动再读取。这期间控制面照常使用 `owner-logins.json` 里的凭证，如果飞书已经不接受它，登录显示为失效，下次启动读到临时文件就能恢复，也可以直接重新登录；其他凭证在此期间保存成功时，这个临时文件不再有用，会一起删除。没能保存的新凭证先不使用，这时取用登录会提示检查状态目录。退出登录和移除应用会同时删除这些文件。凭证不会写进 `state.json`、日志或管理台回答，也不会发给机器或 Agent。请保护好状态目录和备份。丢失这个文件后需要重新登录。

控制面在启动时和之后每分钟检查一次有效期，在凭证到期前 5 分钟内主动续期。即使没有发消息或应用已停用也会续期。飞书没有回答时保留原凭证，稍后再试。控制面停止时不再发起新的续期，并等已经发出的续期返回和保存，最多 4 秒：启动器停止试运行的发布版时，5 秒后会强制结束进程（见[发布和更新](releases.md)），正常的回答通常在 1 秒内返回，余下的 1 秒用来写盘。如果飞书已经换发凭证，而控制面在收到回答之前崩溃或断网，新凭证无法从本地找回，这时需要重新登录。如果停机时间超过续期凭证的有效期，或飞书明确告知凭证失效，需要重新授权。移除应用、更换 App ID、切换开放平台域名或将授权账号移出允许名单都会删除对应的本地登录。这些操作先保存应用配置，再删除登录。应用配置保存失败时操作失败，应用配置、登录和连接都保持原样，处理好状态目录后可以直接重试。应用配置已经保存、凭证文件却没能更新时操作仍然成功，这个登录立即停止使用，日志会记一条，控制面每分钟重试删除；期间重启也不会再用它，因为控制面读取登录时会核对 App ID、开放平台域名和允许名单。主动退出登录不同，凭证从磁盘上删除后才算成功。主动取消授权还会请求飞书撤销凭证。

### 连接和重试

启用的应用连不上飞书时，Bridge 自己再试，不停在「连接失败」。最常见的是控制面刚重启、机器还忙的时候，读取机器人信息的请求 10 秒没有回应。第一次失败之后 5 秒再试，之后每失败一次等待时间加倍，最长 5 分钟，直到连上，或者应用被停用、移除。第一次重试来得快，是因为这类失败通常几秒内就过去；加倍是为了飞书或网络较长时间不可用时少发请求；最长 5 分钟限定了原因消失之后应用最多还要断开多久，和 SDK 自己两次重连之间的 120 秒是同一个量级。等待和重试期间，管理台里这个应用显示「连接失败」和「飞书连接失败，正在自动重试；一直连不上请检查应用配置」，连上后变回「已连接」，草稿卡片照常移到私聊（见 [以所有者身份发消息](messages.md)）。日志里，第一次失败由控制面启动时记一行，之后连续失败的次数到 2、4、8……次时各记一行，写明多久之后再试，一天连不上也只多十来行，不会把只保留 200 行的日志冲掉；连上时记「已连接」。飞书 SDK 自己的错误照旧每次都记（见下一段）。在管理台启用一个停用的应用时连不上，管理台直接显示失败，应用保持停用，也不自动重试，由你改好配置再启用。对已经启用、正在等待重试的应用再连接一次（例如在添加飞书的流程里选了它），会立刻去连，不等重试。同一个应用的启用、编辑、验证凭证和更换密钥按提出的顺序依次执行，后一个等前一个结束。停用和移除不排队，保存后立即生效：正在进行的连接或凭证验证马上中止，还在排队的启用不再执行，这些操作会得到「连接已停止」；飞书迟到的回答不会写进应用配置。连接停止时，它的长连接立即断开，之后不管飞书 SDK 还有什么没做完（首次连接、自动重连或连接检查），都不会再建立新的长连接，所以停用再启用后只有一条连接在收消息。连接建立并读到机器人信息后，应用就算启用成功；群名和斜杠命令随后在后台同步，群多或飞书回答慢时可能要几分钟，不影响这期间收发消息和其他操作，停用或移除后不再继续。

长连接断了由 Bridge 自己重连。客户端按飞书下发的间隔发 ping（SDK 的默认值是 120 秒），飞书立即回 pong；发出 ping 之后 15 秒内什么都没收到，客户端就认为连接已经断了，关掉它重新连接，重连前随机等一段飞书下发的时间（SDK 的默认值是最多 30 秒）。这样，飞书那一端不声不响地没了、连接却没有关闭时（半开连接），最迟一个 ping 间隔加 15 秒就能发现，而不是等内核放弃重传，那在 Linux 上要 15 分钟左右，其间的事件只能等飞书重推。`@larksuite/channel` 的 keepalive 另外每 15 秒检查一次连接：连续三次没有连上、而飞书的地址访问得到时，直接建一条新连接。客户端自己的重连在第一次失败之后要隔 120 秒（飞书下发的间隔）才再试，遇到它认为无法恢复的错误就不再试，keepalive 补的是这两种情况。断开和重连在日志里看得到：「正在重连」「已连接」之外，飞书 SDK 和 `@larksuite/channel` 的警告和错误（例如 ping 没有回应、重连失败、飞书拒绝了一次调用）都记成这个应用的连接错误。记下的只有它们的文字、错误的说明和对象里的简单字段，不含请求本身，所以日志里没有 App Secret 和 token；它们的其他输出不记。

飞书在有人打开与机器人的单聊时可能推送 `im.chat.access_event.bot_p2p_chat_entered_v1`。Bridge 直接确认收到，不开话题，也不记连接错误。其他事件和 SDK 连接错误照常处理。

飞书推送的事件 3 秒内没有得到确认（长连接下是 SDK 的处理函数 3 秒内没有返回，或者抛了异常）就算推送失败，之后按 15 秒、5 分钟、1 小时、6 小时的间隔重推，最多 4 次（开放平台文档「事件订阅概述」），最后一次大约在第一次推送之后 7 小时 5 分钟。长连接的推送随机选这个应用的一条连接，所以重推可能从另一条连接来，例如重连之后。重推的消息和原来的消息是同一个消息 ID。Bridge 按应用和消息 ID 记下收到的每条消息（`tasks.db` 的 `feishu_received_messages` 表，保留 8 小时），同一个应用再收到同一条消息就丢掉，控制面重启之后也一样，所以一条消息只处理一次；ID 在处理这条消息之前就记下了。一条消息 @ 了两个应用时，两个应用各处理一次，和以前一样。`@larksuite/channel` 默认把发送时间超过 30 分钟的消息当作过期，不声不响地丢掉；重推的消息带的是原来的发送时间，所以 Bridge 把这个时限放宽到 8 小时，比最后一次重推晚将近一小时，留出飞书和这台机器的时钟差：Bridge 没收到过的消息，在最后一次重推时也能收下。

## 管理台

管理台默认跟随系统的浅色或深色，顶栏的主题按钮在跟随系统、浅色、深色之间切换，选择保存在浏览器的 localStorage，存储不可用时跟随系统。选择浅色或深色时写到 `<html data-theme>`，样式表中这个属性优先于系统设置。

管理接口要求登录，校验 Host/Origin；应用 Secret 不回传浏览器。关闭或重启 Bridge 不会停止 Herdr 与其中的 Agent。

## 支持的消息类型和卡片

当前支持文本、富文本（包括其中的图片、附件和视频）、图片和文件消息，其他类型回复「暂不支持这类消息」。

Bridge 在飞书里发的消息都是卡片：

- 自己的状态（未绑定聊天的绑定提示、启动失败、会话已结束、Agent 等待确认或等待终端操作、接管的说明和结束）是不带标题的纯文本卡片，绑定提示里的链接可以点击；
- Agent 每轮的最终回复是不带标题的 markdown 卡片；
- 定时任务自动暂停的说明也是不带标题的纯文本卡片，见 [自动化任务](automation.md)；
- 另有带标题的审批、提问和接管卡片，定时任务带「确认」「取消」按钮的确认卡片、运行卡片和发给所有者的运行失败通知（见 [自动化任务](automation.md)），以及话题的第一张卡片（带「换项目」「换 Agent 配置」两个下拉框），细节见 [话题](topics.md);
- 从飞书开始的一轮以 COT 显示状态和工具步骤，其他处理中的消息以表情标记；不转发 Agent 的中间文字、思考内容和工具输出，细节见 [话题](topics.md)的「执行过程」。

解除绑定会让它的话题进入清理（见 [话题](topics.md) 的「清理」）：话题记录先标记为正在移除，话题还有打开的会话时以放开的方式关掉（Agent 留在终端里继续运行，不关 Herdr 里的 tab 或 pane），表情、卡片、附件目录和工作目录清理完以后才删除话题记录，做不完的（例如机器不在线）之后接着做。

其他话题的自动关闭、把 Agent 产出的文件发回飞书（图片可以在回复里用 Markdown 图片写法发，见 [话题](topics.md) 的「Agent 在回复里发图」）、流式输出和独立手机客户端尚未实现。

## 实现

后端是 TypeScript,Node.js 24 直接运行 `.ts` 文件（只去掉类型注解，没有构建步骤），`tsc` 只做类型检查；`capabilities/worktree-branch.mjs` 仍是 JavaScript，因为 worktree-task 插件按这个文件名导入它，它的类型写在 JSDoc 里。

状态文件各集合的结构由负责写入的模块定义，管理台也从这些模块的 `contracts.ts` 读取类型。机器与待送达的通知归 `machines/`，项目、Agent 配置和默认配置归 `capabilities/`，应用和绑定归 `feishu/`，话题、定时任务、后台会话和 skill 索引分别归 `topics/`、`schedules/`、`asks/` 和 `skill-platform/`。日志由 `store/core.ts` 脱敏并保留最近 200 条。

设置的实现：`settings/definitions.ts` 定义一项设置是什么，并检查外部程序交来的登记；norn 自己的设置在 `settings/own-settings.ts` 里声明；`settings/settings.ts` 的 `Settings` 存取值，每次读都查一次 `tasks.db`，不留缓存。值按来源和键存，所以外部程序的值不会用在同名的 norn 设置上。`settings/agent-settings.ts` 的 `AgentSettings` 登记 `norn setting` 的两个操作并检查谁能用，命令行在 `settings/command.ts`。

`server/storage.ts` 将各模块的初始集合和可选的默认配置 ID 组成一份快照。各模块只写自己的集合，其他模块通过只读视图查询。替换数组后，各视图都能读到新数组。跨模块的检查和写入由入口用同步回调协调，保存时用临时文件替换整个 `state.json`。迁移后的文件不能直接交给旧版本，回滚须恢复完整备份，见 [发布版](releases.md)。

控制面和客户端之间的请求定义在 `machines/link.ts`，管理台读的 `/api/state` 定义在 `server/console-state.ts`，两端都从这里导入。管理台为 React + Vite(`web/`)，构建产物为同源 JS/CSS，满足服务端 CSP（不允许内联脚本、内联样式与外部资源）。

主题按钮的实现：`web/public/theme.js` 是同源的经典脚本（CSP 不允许内联脚本），在两个页面的 `<head>` 中先于样式和应用同步运行，首次绘制前就应用保存的选择，并通过 `window.bridgeTheme` 供主题按钮读取和修改；构建时原样复制为 `dist/theme.js`，服务端以 `/theme.js` 提供（`no-cache`）。

飞书应用的实现：`@larksuite/channel` 负责应用注册、连接、消息规范化和话题内回复；各应用使用独立 Channel 和缓存。连接成功和验证凭证后，Bridge 通过 `/open-apis/bot/v3/info` 读取机器人名称、open_id 和头像地址。

头像只接受 https、1 MB 以内、类型为 `image/png`、`image/jpeg`、`image/gif` 或 `image/webp` 的响应（不接受 SVG，因为 SVG 可以携带脚本，而头像与控制台同源），保存在状态目录的 `avatars/` 下，由需要登录的 `/api/apps/avatar` 提供；下载失败只记录日志，保留旧头像，不影响连接。删除应用时一并删除头像。

状态目录（按发布版安装的控制面是 `~/apps/norn/state`，从检出目录运行时是其中的 `state/`，`BRIDGE_STATE` 可以另外指定）保存机器、应用、项目、Agent 配置、默认的 Agent 配置、绑定、话题、定时任务（见 [自动化任务](automation.md)的「存储」，包括任务文字）、后台会话（`state.json` 的 `asks`：`norn task ask` 不写聊天的请求的记录，请求的文字只留到会话收下它为止；会话本身在 `tasks.db` 里，见 [任务](tasks.md) 的「后台会话」和 [会话层](sessions.md) 的「记录和重启」）、skill(`skills/` 下的文件和状态文件里的索引，见 [Skill 平台](skills.md)的「存储」)、各飞书应用最近 8 小时收到的消息 ID（`tasks.db`，见上面「飞书应用」）、所有者登录凭证（`owner-logins.json`）、设置里改过的值和外部程序登记的设置（`tasks.db` 的 `setting_values` 和 `setting_sources` 表，见上面「设置」）、连接日志和机器人头像。

控制面共用的 `tasks.db` 由 `store/sqlite.ts` 打开。每个连接遇到锁竞争时最多等待 1 秒，避免长时间阻塞事件循环。常规读写连接启用 WAL，读事务不阻塞写入。启动前的只读检查和回滚日志恢复保留原日志模式。备份时须包含日志和共享内存文件，见[发布版](releases.md)。机器端的 `runtime.db` 仍使用独占锁和回滚日志，第二个客户端立即失败。

消息插件在 `messageCards` 中保存草稿卡片及副本的消息 ID 和私聊投递记录。任务插件在 `topicTasks` 中按话题 ID 保存任务 ID 和待生效的结束报告。两者都没有时不需要记录。

定时任务模块分别按话题保存待确认的提交（`scheduleProposals`，含修改前的快照、卡片字段、消息 ID 和过期时间）和最近 50 条所有者通知的消息 ID（`scheduleNotices`）。

常驻 Agent 模块按话题在 `residentSessions` 保存发出的消息 ID、引用的消息、交接进度、换新时间和启动失败时间。绑定仍保存项目和 Agent 配置，见[常驻 Agent](resident.md)。

话题插件在 `outageNotices` 中保存告诉所有者机器断开连接的私聊消息：哪台机器、哪件事、从什么时候开始、告诉过哪些应用、消息的 ID 和现在的文字，恢复后再留 60 秒，见[话题](topics.md)的「告诉所有者」。

话题只保存（字段见 `topics/contracts.ts` 的 `Topic`）：

- 首条消息的前 24 个字符作为标题；
- 最近 50 个消息 ID，用于去重；
- 话题的状态（`choosing`、`starting`、`open`、`failed`、`closed`）、失败的原因、创建和结束的时间；
- 话题的会话 ID（`session`，话题的第一个会话用话题的 ID）、Agent 最近的对话 ID（`conversation`，下一个会话接着它启动）和 Agent 所在的机器（`machineId`）；Agent 的进程、状态和收件箱在会话层的记录里，见 [会话层](sessions.md)；
- 尚未取消的表情（消息 ID 和表情 ID）；
- 等待中请求的卡片（请求 ID、卡片消息 ID 和卡片标题，例如「权限确认 · Bash」）；
- 接管来的话题的 `adopted`（卡片消息 ID、接管的 Agent 类型，以及是不是由 `/release` 结束的）、结束以后有东西在等时什么时候告诉所有者、已经告诉过多少（`held`），和交给了会话、Agent 还没有读到的所有者的消息（`unread`）；话题正在接管 Agent 时，这次接管还剩哪些步骤（`takeover`，做完就去掉，见 [话题](topics.md) 的「接管的实现」）；
- 进行中的 COT（`cot`：COT ID、COT 消息 ID、它回复的消息 ID、是否显示为等待确认；没有这个字段按没有进行中的 COT 处理）；
- 写过附件的话题的附件目录（`attachmentDir`，绝对路径，删除后去掉；接管来的 Agent 结束时 Bridge 已经问不到它的工作目录，所以记下来）；
- 经接口开的话题的幂等键 `openKey`（请求带了 `key` 时）；
- 开话题的人（`opener`）、开它的话题、后台会话或定时任务的运行（`openedBy`），以及跟着它的一方（`subscribers`：开它的和问它的话题或后台会话，记的是会话层的消费方，话题是 `topic:<话题 ID>`，后台会话是那个会话，和各自订阅的事件类型）；
- 话题还在启动、会话没开好时，或者接管来的话题结束以后存着的消息（`pending`）；
- 话题的项目、Agent 配置、分支、工作目录（`cwd`）、是否已经路由（`routed`）、工作目录是否已经删除（`swept`），接管了定时任务运行的话题还记着那次运行的工作目录 ID（`workspace`）；
- 话题开始时的根消息 `task`（文字和附件的描述，路由时读它），和最近读到的话题消息的时间（`contextAt`）；
- 话题没有打开的会话时别的会话交给它、还没交出去的内容（`carry`，每件是一条输入的 ID 和文字），会话打开后按顺序交进去（见 [话题](topics.md) 的「交给话题的东西」）。到 ad87d5b 为止的发布版在 `carry` 和 `handed` 的每一件、`pending` 的消费方和 `subscribers` 的消费方上还记着 `continues`，控制面启动时由 `server/migration.ts` 的 `migrateState` 去掉。

不保存其他消息内容、图片和文件的内容、回复内容、请求内容和工具调用标题；日志不记录回复内容和请求内容。管理台读到的话题不含消息 ID、表情记录、卡片记录、COT 记录、存着的消息、订阅者、根消息和等待确认的定时任务卡片（`topics/console-topics.ts`）。

