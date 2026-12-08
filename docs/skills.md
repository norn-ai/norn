# Skill 平台

Bridge 保存一组给 Agent 用的 skill，并把它们放到每台机器和每个话题的工作目录里，让不同机器上、不同种类的 Agent（Claude、Codex、Antigravity）都能读到。skill 是平台上的数据，在管理台或用 `bridge-skill` 命令管理，不是仓库里的文件。

skill 分两种加载方式：

- **默认加载**：放进每台有客户端的机器的全局 skill 目录，每个 Agent 会话都能看到。
- **按需读取**：不自动放进会话，Agent 需要时用 `bridge-skill` 搜索和阅读。

和 skill 并列的团队知识库见 [知识库](knowledge.md)。skill 的管理接口见 [HTTP 接口](api.md)。放置 skill 的请求走 [机器和客户端](machines.md) 里的连接。

## 在管理台里使用

管理台的「Skills」页是左列表加右详情的布局。

- **列表**：左侧列出名称、描述，以及是「默认加载」还是「按需读取」。
- **新建**：点列表标题右侧的 `+`，在详情区行内新建 skill，填名称和 SKILL.md（预先填好 frontmatter 的 `name` 和 `description` 两行）。
- **查看和编辑**：选中已有 skill 后，详情区按 Markdown 渲染 SKILL.md，不解释原始 HTML。点标题右侧的「编辑」，原地切换成文本框。
- **其他文件**：skill 的其他文件列在 SKILL.md 下面。网页里不编辑它们；按目录整体导入用 `bridge-skill import`。
- **切换加载方式**：详情顶栏的「设为默认加载」「设为按需读取」在两者之间切换。
- **删除**：只有按需读取的 skill 有「删除」。要删除默认加载的 skill，先把它设为按需读取。这样一次误点不会让所有会话都失去它。

skill 没有版本历史，覆盖和删除都不能撤销。

## skill 放在哪里

默认加载的 skill 放进每台有客户端的机器的全局 skill 目录，所以不管会话是 Bridge 开话题时启动的，还是人在终端里启动的（包括之后被接管进话题的），都能看到它们。

| Agent | 全局 skill 目录 | 话题工作目录里的项目 skill |
| --- | --- | --- |
| Claude | `~/.claude/skills/<名称>` | `<工作目录>/.claude/skills/<名称>` |
| Codex | `~/.agents/skills/<名称>` | `<工作目录>/.agents/skills/<名称>` |
| Antigravity | `~/.gemini/config/skills/<名称>` | `<工作目录>/.agents/skills/<名称>` |

Codex 也读 `~/.codex/skills`。Bridge 不往那里放，只把它以前放在那里的移走，免得同一个 skill 加载两次。

不要手动把 skill 复制进 Agent 的全局目录（`~/.claude/skills`、`~/.codex/skills`、`~/.agents/skills`、`~/.gemini/config/skills`）：这些目录里默认加载的 skill 由 Bridge 维护。以前手动复制进去的副本不算 Bridge 放的，Bridge 不会动它，只记一条日志；要删除这份副本得自己动手。

同名 skill 同时出现在全局目录和项目里时，三种 Agent 的处理不一样：Claude 用全局目录里的那份，Antigravity 用项目目录里的那份，Codex 把两份都放进上下文。所以默认加载的 skill 只放在全局目录，不会再放进话题的工作目录。

话题的工作目录里只放话题所属项目的 skill，其中默认加载的不放，因为它们已经在全局目录里。放的时机和更新规则：

- Bridge 每次为话题启动 Agent 之前（包括定时任务开的话题）放进去，位置是绑定的 Agent 读项目级 skill 的地方。
- 内容变了的同时更新。Bridge 以前放的、现在不再是项目的 skill、改为默认加载或者已删除的，从这个目录里移走。
- 工作目录里的 skill 在这个目录下一次开话题时才放进去、更新或移走。已经在运行的 Agent 用的是它启动时读到的项目 skill。

切换加载方式、导入、修改和删除 skill 时，Bridge 马上让每台连着的机器和平台一致：新设为默认加载的放进去，内容变了的更新，改为按需读取或者删除的移走。客户端没有连上的机器，在连上时补上。做法见下面「实现」的「放置 skill」和「和平台对齐」。

## `bridge-skill` 命令

Agent 查找和阅读平台上的 skill，所有者在命令行管理 skill，都用这个命令。`bridge-skill --help` 写全了每个操作、需要的环境变量、退出码和每种报错该怎么办。

### 读：`list`、`search`、`read`

读的操作和 `bridge-schedule` 一样，只连本机的 Bridge 客户端，由客户端经它的连接转给 Bridge，不需要密钥。加 `--json` 输出 Bridge 返回的 JSON。

- `list`：列出 skill。
- `search <词>...`：找名称、描述或 SKILL.md 正文里包含所有这些词的 skill。不分大小写，名称或描述里包含的排在前面。
- `read <名称>`：输出 SKILL.md 全文。skill 带有其他文件时，客户端先把整个 skill 放进这台机器的存放目录 `~/.local/share/herdr-bridge/skills/<名称>`（和放置 skill 用同一个，见「放置 skill」），命令在正文前写出这个目录和文件列表，SKILL.md 里的相对路径都相对它。

### 管理：`import`、`export`、`preload`、`remove`

管理的操作直接调用管理台的接口，不经过客户端。要设置两个环境变量，在哪台能访问管理台的机器上运行都可以：

| 环境变量 | 内容 |
| --- | --- |
| `BRIDGE_URL` | 管理台的地址，例如 `http://<控制面>:8080` |
| `BRIDGE_ACCESS_KEY` | 状态目录里 `access-key` 的内容 |

- `import <目录>`：以目录名为名称，导入目录里的全部普通文件。有软链接或其他特殊文件时拒绝。已有同名 skill 时，整个替换它的文件，是否默认加载不变。
- `export <名称> [<目录>]`：写到 `<目录>/<名称>`，不给目录时是当前目录。目标已经存在时拒绝，不覆盖。
- `preload <名称> on|off`：切换默认加载。
- `remove <名称>`：删除。

`import` 会略过固定的一张表里的名称（任何一层目录里都算）：

| 类别 | 名称 |
| --- | --- |
| 运行环境 | `.venv`、`node_modules` |
| 缓存 | `__pycache__`、`.pytest_cache`、`.mypy_cache`、`.ruff_cache`、`.DS_Store` |
| macOS 的 AppleDouble 文件 | `._*` |

这些属于读目录的那台机器：`.venv` 和系统、架构绑定，一个就可能上百 MB，依赖由使用 skill 的机器自己安装。表是固定的，不做成配置。输出是 `已导入 <名称>`；略过了东西时在后面写 `（略过本机的运行环境和缓存：…）`，只列这次实际略过的名称。

### 安装

在 Agent 的 PATH 上放一个 `bridge-skill`，用 Node.js 24 运行 `current` 指向的发布版里的 `bin/bridge-skill.ts`（见 [部署和配置](setup.md) 的「Agent 命令的包装脚本」），例如保存为 `~/.local/bin/bridge-skill` 并 `chmod +x`：

```sh
#!/bin/sh
exec "$HOME/.local/share/fnm/node-versions/v24.13.0/installation/bin/node" "$HOME/apps/norn/current/bin/bridge-skill.ts" "$@"
```

和 `bridge-schedule` 的一样：Node.js 的路径和客户端的 systemd 服务用同一个，只用 Node.js 自带的模块，读操作要这台机器运行客户端。Codex 没有沙箱（见 [自动化任务](automation.md) 的「Codex 没有沙箱」），`bridge-skill` 同样能连上客户端；`read` 放进存放目录的文件由客户端写，不受 Agent 沙箱的限制。

### 给 Agent 的入口

平台上的 `bridge` skill 里讲 `bridge-skill` 的一节，告诉 Agent 平台上还有按需读取的 skill、什么时候该查、怎么用 `bridge-skill` 找和读；参数和报错只让 Agent 看 `bridge-skill --help`。这个 skill 由管理员导入、设为默认加载，Agent 一启动就能看到它。

## 谁能修改 skill

只有管理员能修改 skill：登录后的管理台或访问密钥，和其他管理接口一样。

原因是客户端的 socket 这台机器上的任何 Agent 都能连，包括被网页、文件或群消息里的文字诱导的 Agent；而平台上的 skill 会放进每台机器的全局 skill 目录和话题的工作目录，或被之后的 Agent 读到。所以 Bridge 对经客户端来的 skill 请求只回答 `list`、`search` 和 `read`，其他操作一律拒绝（「未知的操作」）。Bridge 已断开的机器，连读也不回答。

## 实现

### skill 的存储

skill 保存在状态目录的 `skills/<名称>/` 下，一个 skill 一个目录，里面是 SKILL.md 和其他文件（脚本、参考资料等）。读写由 `skill-platform/skills.ts` 的 `Skills` 负责。

状态文件的 `skills` 集合只是索引，按名称排序，每项有：

| 字段 | 含义 |
| --- | --- |
| `name` | 名称 |
| `description` | 描述，取自 SKILL.md 的 frontmatter |
| `preload` | 是否默认加载，否则按需读取 |
| `digest` | 全部文件的 SHA-256 摘要，按路径排序的「路径 → base64 内容」算出，内容变了摘要就变 |

正文不放进状态文件：状态文件在几乎每个事件上都整份重写，`/api/state` 也每 4 秒被管理台取一次，正文放进去就会被反复重写、反复传输。只有编辑、读取和放置时才读文件。

写入的校验规则：

- 名称按 Agent Skills 的格式：小写字母、数字和单个连字符，最多 64 个字符，也是目录名。
- SKILL.md 必须以 frontmatter 开头（两行 `---` 之间的 YAML）。其中 `name` 和目录名一致，`description` 不为空、最多 1024 个字符。
- 文件路径必须在 skill 目录里：不是绝对路径，没有 `..`、`.` 或空的一段。也不能是 `.herdr-bridge-skill`，Bridge 在机器上用这个文件标记自己放的 skill。
- 文件内容必须是 base64。
- 全部文件合计最多 32 MiB（`skillLimit`），参考文档和字体这样的大文件也放得下。32 MiB 的 base64 加 JSON 约 43 MB，在客户端 Node WebSocket 每条消息 128 MiB 的上限以内；控制面的 `ws` 每条 100 MiB，而这个方向只收小消息。
- 不符合时整个写入被拒绝，什么都不改。

frontmatter 只按 skill 用到的 YAML 读，没有引入 YAML 库：

- 顶层的 `key: value`，值可以是普通文字或者带单、双引号，可以在缩进的下一行继续，也可以是 `|`、`>` 开头的块。
- 嵌套的映射（例如 `metadata:` 下面的内容）不读。

写入时，文件先写到 `skills/` 下的一个临时目录（以 `.` 开头，不会和 skill 重名），再替换原来的目录，然后更新索引。写入是同步的，和写状态文件一样，同一个 skill 的两次写入不会交错。

### 放置 skill

skill 放在两种地方，都经客户端的 `placeSkills` 请求：

- 每台机器的全局 skill 目录放默认加载的 skill（`Skills.sync`，见「和平台对齐」）。
- 话题的工作目录放项目的 skill（`Skills.place`）。

`Lifecycle.open`（`topics/lifecycle.ts`）在准备好工作目录、开好 tab 之后、`agent start` 之前，调用 `Skills.place`，向那台机器的客户端发一次 `placeSkills` 请求。每次开话题发一次，内容没变时也是这一次。请求里有：

- 此刻话题所属项目的 skill 的名称、摘要和全部文件（「相对路径 → base64 内容」）。项目里写着、平台上已经没有的名称跳过；默认加载的也跳过，会话已经从全局目录读到它们。
- 存放目录、这种 Agent 读 skill 的位置和放法（链接或复制）。

这些由 Bridge 决定，放置本身由客户端用 Node.js 的 `fs` 完成（`machines/machine.ts`）。同一台机器上的放置依次执行，因为它们共用一个存放目录。

#### 存放目录

每台机器一份，在 `~/.local/share/herdr-bridge/skills/<名称>`，一个 skill 一个目录。它不能放在任何 Agent 当作全局目录读的位置：例如 Codex 会读 `~/.agents/skills`，放在那里，按需读取的 skill 也成了全局 skill。

- 每个 skill 的目录里有一个 `.herdr-bridge-skill`，记着它的摘要。
- 和请求里的摘要不同时，客户端才把这个 skill 的文件写到存放目录里的一个临时目录（以 `.` 开头），最后写入摘要，再替换这个 skill 的目录。相同时什么都不写。所以软链接看到的总是一个完整的 skill。
- 放置本身不清理存放目录，清理由「和平台对齐」做。
- 更新一个 skill 的目录时，客户端把旧目录里的 `.venv` 和 `node_modules`（任何一层目录里的，新版本自己带着同名路径的除外）移进新目录再替换。这是机器上装好的运行环境，和系统、架构绑定，导入时不进平台（见 `bridge-skill import`），每改一个字就重装一遍依赖不值得。

#### 和平台对齐

每台机器的存放目录和平台上全部 skill 一致，全局 skill 目录和默认加载的 skill 一致（`Skills.sync`）。对齐的时机：

- 客户端连上控制面时对齐一次（`Clients` 的 `joined`）。管理台连接一台停用的机器时，也对一次。
- 之后平台上每次新建、导入、修改、删除 skill 和切换默认加载（`write`、`remove` 和 `flag`），控制面向每台启用的机器推送一次。

一次对齐分两步。第一步是存放目录：

1. 控制面把「名称和摘要」的清单发给客户端的 `compareSkills`。客户端读每个 skill 目录里 `.herdr-bridge-skill` 记的摘要，回答缺哪些、哪些摘要不同。
2. 控制面用 `stockSkill` 把这些 skill 一个一个发过去。每个请求带一个 skill 的全部文件，32 MiB 的 skill 约 43 MB，客户端的 WebSocket 每条消息收 128 MiB。
3. 最后 `pruneSkills` 带着清单上的名称，客户端删掉存放目录里带 `.herdr-bridge-skill`、又不在清单上的目录。没有标记的目录（别人的、以前版本留下的）、文件和链接不碰。

只传缺的和变了的：全部托管以后总量几十 MB，平时一次改动只涉及一个 skill。

第二步是全局 skill 目录：控制面对每个目录发一次 `placeSkills`，工作目录是机器的家目录 `~/`。

| 目录 | 放法 |
| --- | --- |
| `~/.claude/skills` | 软链接 |
| `~/.agents/skills` | 软链接 |
| `~/.gemini/config/skills` | 复制 |
| `~/.codex/skills` | 请求里没有 skill，所以 Bridge 放在那里的都被移走；Codex 自己的 `.system` 和别人的不动 |

请求里是此刻默认加载的每个 skill 的名称、摘要和全部文件，内容没变的客户端不写。

对齐的其他规则：

- 对齐和放置共用每台机器的队列，不会交错。每一步的超时是 2 分钟。
- 清单和每个 skill 在轮到它的时候才读，期间被删掉的 skill 跳过，删除引起的下一次对齐会清理。
- 离线的机器直接跳过，不记日志，连上时对齐就补上。

对齐的日志（类别 `skill`）：

| 情况 | 日志 |
| --- | --- |
| 对齐完成 | `<机器名>：skill 副本已和平台一致，更新 <n> 个，删除 <m> 个`；两个数都是 0 时不记 |
| 全局目录里有同名、不是 Bridge 放的 skill | 每个记一条：`<机器名>：<路径> 已存在同名 skill，不是 Bridge 写入的，未改动` |
| 失败 | 记一条错误：`<机器名>：未能更新 skill 副本，<原因>`，不影响触发它的修改或者客户端的加入 |

#### 软链接和复制

在工作目录和全局目录里：

- Claude 和 Codex 跟随软链接，所以 `<名称>` 是指向存放目录里这个 skill 的软链接。存放目录更新后，这台机器上所有链接看到的就是新内容，用户在这些目录手动开的 Claude 和 Codex 也一样。
- Antigravity（`agy`）不跟随任何软链接（2026-11-06 实测：单个 skill、整个 skills 目录、`skills.json` 指向的目录都不行），所以放一份内容相同的真实目录，从存放目录复制。目录里的 `.herdr-bridge-skill` 记着复制时这个 skill 的摘要，摘要变了才重写。
- 同一个目录同时绑定了 Codex 和 Antigravity 时，Antigravity 的话题把 Bridge 放的软链接换成真实目录；Codex 的话题之后保留这个目录，在内容变了时更新它。两种 Agent 读的是同一份。
- 要放的 skill 一个都没有、目录里也没有这种 Agent 读 skill 的目录时，不建这个目录。

#### 移走

放好之后，客户端看一遍这个 skills 目录。Bridge 放的、但不在请求里的 skill 被移走：

- 全局目录里，是改为按需读取或者已经删除的。
- 工作目录里，是不再是项目的、改为默认加载或者已经删除的。

指向存放目录的软链接删掉，带 `.herdr-bridge-skill` 的目录整个删掉。

#### 不覆盖别人的 skill

只有指向存放目录的软链接和带 `.herdr-bridge-skill` 的目录算 Bridge 放的。手动建的、指向存放目录的软链接，和 Bridge 建的一样，也算。

同名的其他东西（指向别处的软链接、没有这个文件的目录或者文件）保持原样，Bridge 记一条日志写明它的路径；移走时也不碰它们。

#### 以前的版本放的

以前 Bridge 自带 `bridge-schedule`，随代码发布。存放目录在同一个位置，但整个替换，摘要算的是全部 skill，记在存放目录顶层的 `.digest` 里，存放目录里的 skill 没有标记。

工作目录里的软链接指向的同样是 `<存放目录>/<名称>`，复制的目录同样带 `.herdr-bridge-skill`（记的是整体的摘要），所以都算 Bridge 放的：

- 存放目录里这个 skill 没有标记：对齐时客户端按平台的内容重写它。
- 平台上的同名 skill 是项目的 skill 时：链接不变，副本的摘要对不上，也重写。
- 改为默认加载或者不再是项目的 skill 时：它们和其他 Bridge 放的 skill 一样被移走。

顶层的 `.digest` 留在存放目录里，不再使用。

#### git 仓库

客户端先用 `realpath` 解析出 skills 目录的真实位置，在那里运行 `git rev-parse --show-toplevel` 和 `git rev-parse --git-path info/exclude`，把放进去的 skill 相对仓库顶层的路径追加到 `info/exclude`。

- 路径例如 `/.agents/skills/bridge-schedule`，结尾不带 `/`，这样也能匹配软链接。
- 已经有这一行时不写；文件末尾没有换行时先补一个。
- `.claude/skills` 本身是指向 `../.agents/skills` 的软链接时（例如 webapp），写进去的是 git 实际看到的 `/.agents/skills/<名称>`。
- linked worktree 的 `info/exclude` 就是主仓库的那一份，所有 worktree 共用，所以移走 skill 时不删这一行：同一个仓库的另一个 worktree 里可能还放着它。
- `.gitignore` 是仓库的内容，不改它。
- 工作目录不在 git 仓库里，或者机器上没有 git 时，跳过这一步。

#### 失败

任何一步失败时，客户端带回那一步的错误，Bridge 记一条错误日志，话题照常启动，Agent 只是没有这些 skill。
