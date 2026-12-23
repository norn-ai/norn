# 知识库

Bridge 维护一个和 [skill](skills.md) 并列的团队知识库，用来存放会随时间变化的事实、约定、限制、问答和负责人。不同的 Agent、不同的机器、话题和自动化任务的运行共享同一份知识库，并且都能往里沉淀内容。

Agent 用 `norn knowledge` 命令查阅和写入；所有者在管理台的「知识库」页管理；脚本和外部程序用 `/api/knowledge/*` 接口。数据存放在控制面的 SQLite 里。项目可以挂载知识库，开话题时 Bridge 会把可用的知识库告诉 Agent（见 [话题](topics.md)）。设为「默认加载」的知识库，Bridge 还把它全部的有效条目写进给 Agent 的说明里（见下面「加载方式」）。

## 怎么用

### Agent：`norn knowledge` 命令

命令走本机客户端的 Unix socket（`/knowledge/<op>`）。它只在进行中的飞书话题、独立运行的自动化任务或后台会话（`norn task ask` 不写聊天时在后台请来的 Agent，见 [任务](tasks.md) 的「后台会话」）里可用。支持 `--json` 和 `--help`。

| 操作 | 作用 |
| --- | --- |
| `bases` | 列出当前可见的知识库 |
| `search` | 按关键词搜索条目 |
| `list` | 不带关键词，按最近修改时间列出条目 |
| `read` | 读一条条目 |
| `add` | 新增条目，必须显式指定 `--confidence` |
| `update` | 修改条目 |
| `supersede` | 把条目标记为失效 |
| `history` | 看条目的修改记录 |
| `preload` | 所有者用：把知识库设为默认加载（`on`）或按需读取（`off`），见「加载方式」 |

- `bases` 的文字输出在默认加载的知识库后面写「默认加载，已用 <X>/<上限> 字」；`--json` 的回答除了 `bases`，还有上限 `preloadLimit`。
- `add` 必须显式指定 `--confidence`，没有默认值。`add` 和 `update` 支持 `--body-file <路径>` 写长正文，路径写 `-` 时从标准输入读取。
- `list` 用于像每周复查这样要走完整个知识库的场景。它支持 `--base`、`--kind`、`--include-superseded`、`--limit` 和 `--offset`。
- `list` 的默认文字输出给每条列出 ID、知识库、标题、摘要、最近修改时间和正文长度（`bodyLength`），并报告总数，方便用 `--offset` 翻页。正文长度由 `KnowledgeStore.listEntries` 在列表里一并算出，不需要先读正文。
- `list` 和 `search` 用的是同一个 `KnowledgeStore.listEntries`，`list` 只是不传查询词。

命令只能读写当前项目挂载的、或标了「所有项目都用」的知识库。越权的情况这样处理：

- 用越权的条目 ID 访问时，不泄露其他知识库的名称。
- `history` 在条目位于不可见的库时，不返回条目的快照。
- `list` 和 `search` 一样：指定的 `--base` 不可见时报同样的错；不传 `--base` 时自动限定在可见的库里，不会列出既没挂载也不是共享的库。

写入和修改时，控制面只自动记录确定的来源：话题里记聊天、话题和话题发起人；自动化任务的运行里记聊天、任务和运行序号；后台会话没有聊天，不自动记来源，只记操作者是哪个后台会话，可见的库按它的项目算。具体是哪条消息，由 Agent 用 `--message` 给出。能查到消息时间时记消息时间，不记写入时间。

`preload` 不经本机的客户端，和 `norn skill` 的管理操作一样，用环境变量 `BRIDGE_URL`（管理台的地址）和 `BRIDGE_ACCESS_KEY`（控制面状态目录里 `access-key` 文件的内容）直接请求管理台的接口：先读出知识库，再带着原来的名称、说明和范围、加上新的 `preload` 保存。它不登记在命令登记处，Agent 只在所有者明确要求时才运行它。

`norn knowledge` 是 `norn` 的子命令，和 `norn skill` 一样，装好 `norn` 的包装脚本就能用（见 [Skill 平台](skills.md) 的「安装」）。

### 所有者：管理台

侧栏「工作配置」→「知识库」，左列表加右详情的布局。

- **列表**：支持按关键词搜索（调用后端的子串搜索），按状态（默认「有效」，可切到「已失效」或「全部」）、知识库和类型筛选，按最近修改排序。已失效的条目灰态显示。
- **新建和管理知识库**：点列表顶栏的 `+`，在右侧行内新建条目；点旁边的设置图标打开「知识库设置」，行内管理知识库：新建、改名、修改说明和范围（「所有项目」或「挂了它的项目」）、删除。知识库仍被项目挂载时，按服务端的提示拒绝删除。管理台还没有显示和切换加载方式的地方，要用 `norn knowledge preload` 或接口设置（见「加载方式」）；管理台保存知识库时不带 `preload`，所以在管理台里改名称、说明和范围不会把默认加载关掉。把默认加载的知识库改成「所有项目」时，管理台显示服务端的拒绝。
- **详情**：标题、摘要、正文、类型、可信度和所属知识库都逐项原地编辑。正文默认按 Markdown 渲染查看，不解释原始 HTML，点「编辑」原地切换成编辑。
- **失效和删除**：详情里有行内的「标记失效」（填失效原因，可选取代条目）和删除确认。
- **来源和记录**：详情展示来源（包含飞书原消息的链接）、创建和最近修改的时间与操作者，以及按时间倒序排列的修改记录。
- **项目页**：项目的新建页和详情页都有「知识库」多选，只列出不是「所有项目」的知识库。

## 加载方式

每个知识库有一种加载方式，和 skill 的两种用同一个说法：

- **按需读取**（原来的样子，新建时的默认）：说明里只列出知识库的名称、有效条目数和说明，Agent 需要时用 `norn knowledge search`、`list`、`read` 查。
- **默认加载**（字段 `preload`）：挂了它的项目每次启动 Agent，Bridge 在给 Agent 的说明里、项目自己的说明之后，写上这个库全部有效条目的标题、条目 ID 和正文，按创建的先后排（见「项目挂载和启动说明」）。Agent 不用再搜这些条目，要改时原地 `update`，不再成立的 `supersede`。

适合默认加载的是每个会话都要用、又会随时间改的少量内容，例如一个常驻 Agent 自己整理的长期记忆。知识库级的开关由所有者设一次，谁能往里写由挂载范围决定：只挂在一个项目上的库，只有这个项目里的 Agent 和所有者能写。

### 上限

默认加载的知识库里，有效条目的标题和正文合计最多 4000 字（`knowledge/knowledge.ts` 的 `knowledgePreloadLimit`，列出知识库的两个回答都带着它，管理台和命令行不各写一份）。字数按字符算，和条目已有的标题、正文上限一样。

这个数来自 Antigravity：它只读每个规则文件的前 24,000 字节，后面的截掉，而 Bridge 把给 Agent 的全部说明写进一个规则文件（`.agents/rules/herdr-bridge-project.md`，见 [话题](topics.md) 的「项目说明和多仓库说明」）。汉字在 UTF-8 里占 3 个字节，4000 字的条目最多约 12,000 字节；知识库列表、这一节的开头和每条的标题行约 1,100 字节；剩下的约 10,900 字节给项目自己的说明。

上限在写入时检查，不在启动时截断：截断会悄悄丢掉一部分条目，Agent 不知道；写入时拒绝，正要写的 Agent 当场就知道要精简什么。

- 新增、修改（改标题或正文、从别的知识库移进来、把失效的条目改回有效）使合计超过上限时拒绝，什么都不改。拒绝的话是「知识库「<名称>」是默认加载的，有效条目的标题和正文合计最多 4000 字，这次改动后是 <N> 字：先精简这一条或别的条目，或把不再需要的标记失效。」，原样交给 Agent 或管理台。正好 4000 字时接受。
- 批量导入里使它超出的那一条跳过，返回里写明这个原因，其余的照常导入（每一条在事务里有自己的保存点）。
- 标记失效和删除总是成功。
- 按需读取的知识库不受这个上限影响，但它已用的字数照样算出来（`preloadChars`）。已经超过上限的知识库不能设为默认加载，要先精简。

### 设置

- **命令**：`BRIDGE_URL=http://<控制面>:8080 BRIDGE_ACCESS_KEY=<访问密钥> norn knowledge preload <名称> on`，`off` 设回按需读取。
- **接口**：`POST /api/knowledge/bases/save`，带上 `preload: true` 或 `false`，例如：

  ```sh
  curl -X POST http://<控制面>:8080/api/knowledge/bases/save \
    -H "authorization: Bearer $(cat ~/apps/norn/state/access-key)" -H 'content-type: application/json' \
    -d '{"oldName":"长期记忆","name":"长期记忆","description":"常驻 Agent 自己整理的长期记忆","shared":false,"preload":true}'
  ```

保存知识库时不传 `preload` 就保持原值，新建时不传就是按需读取：这个字段是后加的，在它之前写好的调用方（包括现在的管理台）不传它，不该因此把它关掉。「范围」（`shared`）照旧是不传就算「挂了它的项目」，所以只改加载方式时也要带上原来的说明和范围，`norn knowledge preload` 就是这样做的。

「所有项目」和默认加载不能同时设：把「所有项目」的库设为默认加载、把默认加载的库改成「所有项目」，都被拒绝，拒绝的话是「「所有项目」用的知识库不能默认加载：所有项目的 Agent 都能写它，写进去的内容会进每个会话的说明。」。比较过按条目置顶和在项目上另加一张置顶列表：前者让任何能写一个库的 Agent 把内容推进挂了这个库的所有项目的说明，后者要改项目的数据结构，而项目的保存是整份替换，所有保存项目的地方都得跟着改。

改动从之后准备的启动参数起生效：说明在每次准备启动参数时算出（`AgentSpecs.agentSpec` 和 `startSpecOf`），已经在运行的 Agent 不变。常驻 Agent 每天换新的上下文时，启动参数在请求交接之前就准备好了，所以交接这一轮里写进默认加载知识库的改动要到第二天的上下文才出现在说明里（见 [常驻 Agent](resident.md) 的「每天换新的上下文」）。

## 数据模型

知识库（`knowledge_bases`）、条目（`knowledge_entries`）和修改记录（`knowledge_revisions`）保存在控制面状态目录的 `state/tasks.db` 里，不放进 `state.json`（见 `knowledge/knowledge.ts`）。

每个知识库有名称、说明、「所有项目都用」（`shared`）标记和加载方式（`preload`，默认加载时为真）。`preload` 这一列是后加的：打开没有它的旧数据库时补上，原有的库都是按需读取。退回更早的发布版时，旧代码的增删改都写明了列名，不读这一列，只是不再把条目写进说明，不用恢复备份。列出知识库时还按条目算出有效条目数、条目总数和已用的字数（`preloadChars`，有效条目标题和正文的字数）。每条条目有这些字段：

| 字段 | 取值和限制 |
| --- | --- |
| 标题 | 最多 200 字 |
| 一句话摘要 | 最多 500 字 |
| 正文 | 最多 50000 字 |
| 类型 | `fact`、`convention`、`constraint`、`qa`、`owner` |
| 可信度 | `confirmed`、`single_source`；新增时必须显式指定，不设默认值 |
| 状态 | `active`、`superseded` |
| 失效原因、取代条目 | 标记失效时填 |
| 来源列表 | 写入时由控制面自动记录确定的来源，见「怎么用」里 Agent 命令的说明 |
| 创建和修改 | 时间与操作者：所有者、话题 Agent、自动化任务运行 Agent、后台会话的 Agent（显示为「后台调用「<标题>」」）、批量导入 |

删除时的处理：

- 删除条目：清空其他条目指向它的 `supersededBy`（保留那些条目的失效状态与原因），并在双方的修改记录里留存引用关系。
- 删除知识库：保留它的历史修改记录，并记一条删除记录。

## 搜索

搜索按空白分词，在标题、摘要和正文上做子串匹配。

- 只对 ASCII 字母不区分大小写。中文和其他非 ASCII 字符按原字符精确匹配，支持 1 字、2 字和任意长度的中文子串。
- 标题命中的排在前面。
- 默认不返回已失效的条目。

## 项目挂载和启动说明

`Project` 有一个可选的 `knowledgeBases` 名称列表。

- 保存项目时校验这些名称都存在。
- 删除知识库之前检查是否仍有项目挂载它。
- 知识库改名时，在 SQLite 事务里同步更新项目的引用并保存 `state.json`。保存失败时回滚，保持两边一致。

`projectLaunchPrompt` 在有可用的知识库（项目挂载的，加上标了 `shared` 的）时，自动生成一段说明：列出各知识库的名称、有效条目数和说明，默认加载的那一行标出「默认加载」，例如「- 长期记忆（2 条有效条目，默认加载）：常驻 Agent 自己整理的长期记忆」，并提示 Agent 做事之前先用 `norn knowledge search` 查阅。没有可用的知识库时，什么都不加。

项目能看到的每个默认加载的知识库，在项目自己的说明之后另写一节（「所有项目」的库不会是默认加载的）。这一节的开头是：

```
知识库「<名称>」是默认加载的，下面是它全部的有效条目（<N> 条，已用 <X>/4000 字），由 Bridge 在启动时写在这里，不用再搜。要改用 norn knowledge update <条目 ID>，不再成立的用 norn knowledge supersede；改动从之后启动的会话起出现在这里。
```

然后每条是「### <标题>（<条目 ID>）」和正文，按创建的先后排，后来修改过的条目不换位置，所以最先建的那一条一直在最前面。失效的条目不写；库里没有有效条目时不写这一节。

传给 `projectLaunchPrompt` 的知识库（`LaunchKnowledgeBase`）由 `KnowledgeStore.launchBases(project)` 给出：控制面（`server/server.ts`）和测试都调用它，从知识库到启动说明的映射只写在这一处。

## HTTP 接口

实现在 `knowledge/api-knowledge.ts`。

控制台的读写接口接受登录会话或访问密钥：

| 接口 | 作用 |
| --- | --- |
| `GET /api/knowledge/bases` | 列出知识库：`bases` 里每个库带 `preload` 和 `preloadChars`，另有上限 `preloadLimit` |
| `POST /api/knowledge/bases/save` | 新建或修改知识库；`preload` 不传时保持原值，见「加载方式」 |
| `POST /api/knowledge/bases/remove` | 删除知识库 |
| `GET /api/knowledge/entries` | 列出条目，可按知识库、类型、状态、关键词筛选，按最近改动排序 |
| `GET /api/knowledge/entries/read` | 读一条条目 |
| `POST /api/knowledge/entries/save` | 新建或修改条目 |
| `POST /api/knowledge/entries/supersede` | 标记条目失效 |
| `POST /api/knowledge/entries/remove` | 删除条目 |
| `GET /api/knowledge/revisions` | 修改记录 |

### 批量导入

`POST /api/knowledge/import` 只接受访问密钥。单次最多 2000 条，请求体上限 10 MiB。

- `externalKey` 在所有知识库里全局唯一。同一个键换了知识库时，条目移到新库，不留重复。
- 自上次导入以后被 Agent 或所有者改过、或标记过失效的条目会跳过，返回里标明原因。
- 没改过的条目原地更新，来源合并去重。
- 省略 `status` 时，保留条目原有的状态。
- `supersededBy` 会校验目标存在，并且不指向自己。
- 使默认加载的知识库超过上限的那一条跳过（`action` 是 `skipped`，`reason` 是上限的拒绝），没能新建的那一条没有 `id`。

## 实现

- `knowledge/knowledge.ts`：存储和搜索，`KnowledgeStore` 提供 `listEntries` 等操作，数据在 `state/tasks.db`；默认加载的上限 `knowledgePreloadLimit` 和给启动说明的 `launchBases` 也在这里。
- `knowledge/api-knowledge.ts`：上面的 HTTP 接口。
- `knowledge/command.ts`：命令，`bin/norn.ts` 把 `norn knowledge` 分发到它的 `main`。命令经本机客户端的 Unix socket（`/knowledge/<op>`）转给控制面的 `knowledge` 方法，所以只在有客户端的机器上、话题、自动化任务运行或后台会话里可用；只有 `preload` 经管理台的接口（`machines/client.ts` 的 `consoleApi`，和 `norn skill` 的管理操作共用）。
- 数据不放进 `state.json`，放在 `state/tasks.db`。
