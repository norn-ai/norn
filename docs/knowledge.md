# 知识库

Bridge 维护一个和 [skill](skills.md) 并列的团队知识库，用来存放会随时间变化的事实、约定、限制、问答和负责人。不同的 Agent、不同的机器、话题和自动化任务的运行共享同一份知识库，并且都能往里沉淀内容。

Agent 用 `norn knowledge` 命令查阅和写入；所有者在管理台的「知识库」页管理；脚本和外部程序用 `/api/knowledge/*` 接口。数据存放在控制面的 SQLite 里。项目可以挂载知识库，开话题时 Bridge 会把可用的知识库告诉 Agent（见 [话题](topics.md)）。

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

- `add` 必须显式指定 `--confidence`，没有默认值。`add` 和 `update` 支持 `--body-file <路径>` 写长正文，路径写 `-` 时从标准输入读取。
- `list` 用于像每周复查这样要走完整个知识库的场景。它支持 `--base`、`--kind`、`--include-superseded`、`--limit` 和 `--offset`。
- `list` 的默认文字输出给每条列出 ID、知识库、标题、摘要、最近修改时间和正文长度（`bodyLength`），并报告总数，方便用 `--offset` 翻页。正文长度由 `KnowledgeStore.listEntries` 在列表里一并算出，不需要先读正文。
- `list` 和 `search` 用的是同一个 `KnowledgeStore.listEntries`，`list` 只是不传查询词。

命令只能读写当前项目挂载的、或标了「所有项目都用」的知识库。越权的情况这样处理：

- 用越权的条目 ID 访问时，不泄露其他知识库的名称。
- `history` 在条目位于不可见的库时，不返回条目的快照。
- `list` 和 `search` 一样：指定的 `--base` 不可见时报同样的错；不传 `--base` 时自动限定在可见的库里，不会列出既没挂载也不是共享的库。

写入和修改时，控制面只自动记录确定的来源：话题里记聊天、话题和话题发起人；自动化任务的运行里记聊天、任务和运行序号；后台会话没有聊天，不自动记来源，只记操作者是哪个后台会话，可见的库按它的项目算。具体是哪条消息，由 Agent 用 `--message` 给出。能查到消息时间时记消息时间，不记写入时间。

`norn knowledge` 是 `norn` 的子命令，和 `norn skill` 一样，装好 `norn` 的包装脚本就能用（见 [Skill 平台](skills.md) 的「安装」）。

### 所有者：管理台

侧栏「工作配置」→「知识库」，左列表加右详情的布局。

- **列表**：支持按关键词搜索（调用后端的子串搜索），按状态（默认「有效」，可切到「已失效」或「全部」）、知识库和类型筛选，按最近修改排序。已失效的条目灰态显示。
- **新建和管理知识库**：点列表顶栏的 `+`，在右侧行内新建条目；点旁边的设置图标打开「知识库设置」，行内管理知识库：新建、改名、修改说明和范围（「所有项目」或「挂了它的项目」）、删除。知识库仍被项目挂载时，按服务端的提示拒绝删除。
- **详情**：标题、摘要、正文、类型、可信度和所属知识库都逐项原地编辑。正文默认按 Markdown 渲染查看，不解释原始 HTML，点「编辑」原地切换成编辑。
- **失效和删除**：详情里有行内的「标记失效」（填失效原因，可选取代条目）和删除确认。
- **来源和记录**：详情展示来源（包含飞书原消息的链接）、创建和最近修改的时间与操作者，以及按时间倒序排列的修改记录。
- **项目页**：项目的新建页和详情页都有「知识库」多选，只列出不是「所有项目」的知识库。

## 数据模型

知识库（`knowledge_bases`）、条目（`knowledge_entries`）和修改记录（`knowledge_revisions`）保存在控制面状态目录的 `state/tasks.db` 里，不放进 `state.json`（见 `knowledge/knowledge.ts`）。

每个知识库有名称、说明和「所有项目都用」（`shared`）标记。每条条目有这些字段：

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

`projectLaunchPrompt` 在有可用的知识库（项目挂载的，加上标了 `shared` 的）时，自动生成一段说明：列出各知识库的名称、有效条目数和说明，并提示 Agent 做事之前先用 `norn knowledge search` 查阅。没有可用的知识库时，什么都不加。

## HTTP 接口

实现在 `knowledge/api-knowledge.ts`。

控制台的读写接口接受登录会话或访问密钥：

| 接口 | 作用 |
| --- | --- |
| `GET /api/knowledge/bases` | 列出知识库 |
| `POST /api/knowledge/bases/save` | 新建或修改知识库 |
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

## 实现

- `knowledge/knowledge.ts`：存储和搜索，`KnowledgeStore` 提供 `listEntries` 等操作，数据在 `state/tasks.db`。
- `knowledge/api-knowledge.ts`：上面的 HTTP 接口。
- `knowledge/command.ts`：命令，`bin/norn.ts` 把 `norn knowledge` 分发到它的 `main`。命令经本机客户端的 Unix socket（`/knowledge/<op>`）转给控制面的 `knowledge` 方法，所以只在有客户端的机器上、话题、自动化任务运行或后台会话里可用。
- 数据不放进 `state.json`，放在 `state/tasks.db`。
