# HTTP 接口

这份文档列出控制面给脚本和外部程序用的 HTTP 接口：管理项目、Agent 配置、绑定、自动化任务、外部插件和 skill 的接口，经接口开话题和配置群的接口，助手服务转交飞书消息的接口，给常驻 Agent 留通知的接口，读写跨话题任务的接口，列出和处理等所有者处理的事的接口，让服务起一个 Agent 跑一轮的接口运行，读后台会话和会话事件的接口，读和改设置的接口，网页客户端读会话关系图、自动化任务详情和聊天列表的接口，以及更新到一个发布版的接口。管理台本身也是通过其中一部分接口工作的。

外部系统给「收到外部事件时」触发的自动化任务交事件的接收地址 `POST /hooks/<任务 ID>` 不在 `/api/` 下，只认那个任务自己的密钥，见下面「外部事件的接收地址」。

所有 `/api/*` 接口都要求登录（管理台的会话）或访问密钥，请求体必须是 JSON 对象。程序调用时带 `Authorization: Bearer <访问密钥>`。有几个接口只接受访问密钥，管理台的登录会话得到 401，文中会逐个写明。这些接口背后的行为在各自的模块文档里：话题见 [话题](topics.md)，常驻 Agent 见 [常驻 Agent](resident.md)，自动化任务见 [自动化任务](automation.md)，skill 见 [Skill 平台](skills.md)。

知识库的接口见 [知识库](knowledge.md)。

## 项目、Agent 配置和绑定的管理接口

这组接口要求登录或访问密钥，请求体必须是 JSON 对象。

| 接口 | 请求体 | 说明 |
| --- | --- | --- |
| `POST /api/projects/save` | `{id?, name, description, repos[], skills[], workMode}` | 没有 `id` 时新建，回答 `{id}`。 |
| `POST /api/projects/remove` | `{id}` | 删除项目。 |
| `POST /api/agent-configs/save` | `{id?, name?, machineId, kind, model?, permissionMode?, allowedCommands?, description?, openToMembers?, apiOnly?}` | 新建或修改 Agent 配置。 |
| `POST /api/agent-configs/remove` | `{id}` | 删除 Agent 配置。 |
| `POST /api/agent-configs/default` | `{id}` | 把这套配置设为默认。 |
| `POST /api/bindings/save` | `{id, defaultProjectId?, agentConfigId?, requireMention?, access?, enabled?, resident?}` | 只改给出的字段。 |
| `POST /api/bindings/remove` | `{id}` | 删除绑定。 |
| `POST /api/apps/unbound-groups` | `{id, unboundGroups}` | 改应用的「新群的默认设置」，见下。 |

这组接口自己的行为：

- `/api/projects/save`：接管的目录不能经接口设置，只有改成带仓库或每个话题独立时才会放掉。
- `/api/agent-configs/save`：改已有的配置时，没有给出的可选字段会去掉。`permissionMode` 可以是 `default`、`auto`、`bypassPermissions`，Claude 还可以是 `dontAsk`。`allowedCommands` 的每项是程序名或程序名加固定的词（`mkdir -p images`）。`apiOnly: true` 是「只给接口运行用」：这套配置不进入路由、`norn task targets`、`open` 和 `ask` 的候选，不能做默认配置，也不能被绑定、应用的 `unboundGroups` 和常驻 Agent 引用；已被它们引用的配置不能改成 `apiOnly`。
- `/api/apps/unbound-groups`：`unboundGroups` 是 `{projectId?, agentConfigId?, access?}`（和 `Binding` 的同名字段一样检查）或 `null`。`access` 是这个应用新建群聊绑定时的默认值；有 `projectId` 时，没有绑定的群里有权限的人 @ 机器人会自动绑定到它，没有时照旧发绑定卡片。`agentConfigId` 只能和 `projectId` 一起给。`null`，以及三项都没有（`access` 为 `owner` 算没有），都是去掉这项设置。改动立即生效，只影响之后新建的绑定，不要求先停用应用，和 `/api/apps/save` 不同。见 [话题](topics.md) 的「在飞书里绑定聊天」。

字段本身的限制（`access` 是 `owner`、`members` 或 `replies`，私聊不能设为 `members` 或 `replies`、不能固定 Agent 配置、不能设常驻 Agent；`access` 是 `members` 的绑定和应用的 `unboundGroups` 只能固定对成员开放的配置，固定着它时不能取消这套配置的 `openToMembers`，`replies` 的可以固定任何一套（成员在那里开不了话题）；被绑定、`unboundGroups` 固定的配置、被进行中话题使用的项目和配置不能删除等）和管理台共用，见 [话题](topics.md) 的「保存和删除时的检查」。

`GET /api/state` 回答的内容里和这组接口有关的部分：

- `projects`：用 `adopted` 布尔值说明是否接管了目录，不给路径。
- `agentConfigs`：带 `description`、`openToMembers` 和 `apiOnly`。
- `defaultAgentConfigId`：没有配置时没有这一项。
- `bindings`：不含 `workspaces`；固定了配置的群聊绑定带 `agentConfigId`。
- `apps`：设了「新群的默认设置」的应用带 `unboundGroups`，不含任何密钥。

`GET /api/state` 没有待绑定聊天的列表。

## 飞书应用权限和所有者登录

这组接口要求管理台登录或访问密钥。请求体为 JSON 对象。除取消流程外，`id` 都取自 `GET /api/state` 的 `apps[].id`。时间均为毫秒时间戳。权限清单和凭证管理见[飞书应用](setup.md#飞书应用)，TypeScript 类型在 `feishu/contracts.ts`。

| 接口 | 请求体 | 回答 |
| --- | --- | --- |
| `POST /api/apps/permissions` | `{id}` | 重新查询飞书，返回 `PermissionCheck`。 |
| `POST /api/apps/permissions/add` | `{id, key}` | 查询并申请指定组缺少的权限，返回 `PermissionGrant`。 |
| `POST /api/apps/permissions/cancel` | `{id}`（申请流程 ID） | 停止等待确认，返回 `PermissionGrant`。 |
| `POST /api/apps/owner-login/start` | `{id}` | 开始设备授权，返回 `OwnerLoginFlow`。 |
| `POST /api/apps/owner-login/cancel` | `{id}`（登录流程 ID） | 停止等待确认，返回 `OwnerLoginFlow`，保留之前的登录。 |
| `POST /api/apps/owner-login/remove` | `{id}` | 停止该应用的登录流程，删除本地凭证并请求飞书撤销授权。返回 `{ok: true, warning?}`，未能确认远端撤销时 `warning` 给出说明。 |

`PermissionCheck` 为 `{groups, checkedAt}`。每组为 `{key, name, missing, granted}`。先列 `bot`「收发消息」，再列 `owner`「以你的身份发送」。`missing` 每项为 `{scope, identity}`，`identity` 分别为 `tenant` 和 `user`。只有对应身份已经开通的权限及等价权限才计入。缺少的权限为空时 `granted` 为 `true`。

`GET /api/state` 的 `permissionGrant` 和 `ownerLoginFlow` 分别保留最近的申请和登录流程，没有时为 `null`。流程包含 `{id, appId, status, url?, qr?, expiresAt?, message}`。其中 `id` 是流程 ID，`appId` 是 norn 的应用 ID。申请流程还带 `key`。等待确认时可打开 `url` 或扫描 `qr`（PNG 数据 URL），`expiresAt` 为链接到期时间。

| 状态 | 含义 |
| --- | --- |
| `starting` | 正在生成链接。 |
| `pending` | 等待你在飞书或 Lark 确认。确认后核对结果时不再显示链接。 |
| `granted` | 这一组权限已全部开通。 |
| `submitted` | 已提交申请，复查仍有权限未开通。请查看审批进度，之后重新查询。 |
| `completed` | 已登录，实际取得的权限以应用的 `ownerLogin` 为准。 |
| `denied`、`expired`、`cancelled`、`error` | 分别表示拒绝、链接过期、取消和出错。详情见 `message`。 |

每类流程同时只能进行一个。重复发起同一个申请或登录会返回当前流程。其他应用或权限组需要先等待或取消。取消只停止本地等待，无法撤回已经提交的申请。流程 ID 不匹配、应用不存在、权限组无效或域名不支持时返回 400 和 `{error}`。

`apps[].ownerLogin` 只在有登录记录时出现，包含 `{name, authorizedAt, expiresAt, valid, missing, reason?}`。`authorizedAt` 为授权时间，`expiresAt` 为当前访问凭证到期时间。可续期时即使访问凭证已到期，`valid` 仍为 `true`。`valid: false` 表示需要重新授权，`reason` 说明原因，`missing` 是未取得的用户权限名列表。接口不返回任何登录凭证。

## 自动化任务的管理接口

这组接口要求登录或访问密钥，请求体必须是 JSON 对象。所有者在控制台里直接操作，不经确认卡片。

| 接口 | 请求体 | 说明 |
| --- | --- | --- |
| `POST /api/schedules/save` | 见下 | 新建或编辑，回答 `{id}`。 |
| `POST /api/schedules/pause` | `{id}` | 暂停。 |
| `POST /api/schedules/resume` | `{id}` | 恢复。 |
| `POST /api/schedules/remove` | `{id}` | 删除。 |
| `POST /api/schedules/run` | `{id}` | 立即运行一次，消息触发任务不附带消息，正在运行时拒绝。收到外部事件时触发的任务拒绝：没有事件的一次运行看不出它对事件做什么。 |

`/api/schedules/save` 的两种用法：

- 新建时不带 `id`，只支持独立运行模式 `run`。不能新建收到外部事件时触发的任务（`trigger: event`），拒绝时说明用 `POST /api/schedules/add` 或者在私聊里让 Agent 提交：这种任务的密钥只在建立时给一次，管理台没有地方显示它。带 `bindingId`、`trigger`（`cron` 或 `message`，默认 `cron`）、`task`，以及定时任务的 `cron` + `timeZone`，或消息触发任务的 `senderIds`；`name`（名称）可以不带。回答 `{id}`。
- 编辑时带 `id`，不能改 `bindingId`、`trigger` 或 `mode`。定时任务可改 `name`、`cron`、`timeZone`、`task`，消息触发任务可改 `name`、`senderIds`、`task`，收到外部事件时触发的任务可改 `name`、`task`、`idField`、`cooldown`；不带 `name` 时名称不变。回答 `{id}`。

`name` 去掉首尾空白后不能为空，最多 20 个字，只能一行；没有名称的任务在卡片和通知里用任务文字的第一行代替（见 [自动化任务](automation.md) 的「名称」）。

`GET /api/state` 里的 `schedules` 带 `name`（有名称时）、`trigger`、`senderIds`、`phrase`、`next`、`active` 和 `pendingCount`（有攒下的消息或排着的事件时），`bindings` 带 `seenBots`。收到外部事件时触发的任务另带 `address`（接收地址）、`idField`、`cooldown` 和 `recentEvents`（最近 50 个事件：时间、事件 ID、链接和结果，见 [自动化任务](automation.md) 的「最近的事件」）。`/api/state` 和别的接口都不带密钥、密钥的集合 `scheduleSecrets` 和任务挂的链接 `taskRefs`。

`GET /api/schedules/detail?id=<任务 ID>` 要求登录或访问密钥，只读，回答 200 和一个自动化任务的详情。字段和 `/api/state` 里 `schedules` 的一项一样，多两样：

- `name` 总有值：没有名称的任务取任务文字第一行的开头，和卡片上的叫法一样。
- `runs` 是最近 20 次运行，旧的在前，每条除了运行记录的字段（`due`、`at`、`endedAt`、`outcome`、`n`、`conclusion`、`reason` 等，`reason` 和失败通知里写的是同一句）还有 `topics`：这次运行的 Agent 开出的和把自己绑定成的话题，`into` 模式是发进去的那个话题，每个是关系图里的 `key`（`topic:<ID>`），最早建的在前。只列还在的话题，没有时是空列表。

没有 `id`、没有这个任务或者它正在删除时回答 404 和 `{error: '没有这个自动化任务'}`。

管理台的「自动化任务」页对收到外部事件时触发的任务显示触发方式「收到外部事件时」、接收地址、冷却时间、排着的事件数和最近的事件，可以改名称和任务文字（模式 `none` 的没有任务文字，不显示这一栏），没有「立即运行」，也不提供新建和重置密钥。

## 管理台话题列表和详情

`GET /api/state` 的 `topics` 列表用 `resident: true` 标记常驻 Agent，不包含插件的私有记录。话题的 `status` 表示会话状态。

`GET /api/topics/detail?id=<话题 ID>` 在能读到任务时返回 `task`，其中 `goal` 是任务目标，`state` 为 `open`、`achieved` 或 `dropped`。多个话题可以共享同一个任务。没有任务时省略 `task`，查询不会创建任务。

没有这个话题时详情回答 404 和 `{error: '会话不存在'}`。绑定已经解除的话题也这样回答，包括读详情的途中解除的，哪怕它的记录还在等清理做完（见 [话题](topics.md) 的「解除绑定」）。

详情的 `chatId` 是话题所在聊天在飞书里的 ID（`oc_…`）。`rootPosition` 是话题的根消息在聊天里的位置（飞书的 `message_position`），`rootAt` 是它的发送时间（毫秒），都是数字：拿不到应用的消息 ID 的客户端，可以用聊天 ID 加上位置或时间找到这个话题。详情的 `feishuUrl` 打开话题的回复串（`feishuUrlKind` 是 `thread`），回复串不知道时打开聊天（`chat`）；回复串链接在读得到根消息位置时带 `root_position=<位置>`（见 [任务](tasks.md) 的「话题链接」）。`rootPosition`、`rootAt` 和打开话题的链接来自对根消息的同一次读取（回复串 ID、位置和发送时间都读到后在进程内缓存），消息读不到、飞书没有给或者给的不是数字时没有 `rootPosition` 和 `rootAt`，详情的其余部分照常返回。常驻 Agent 的话题是整个私聊，没有根消息，所以没有这两项，详情用 `resident: true` 标明它；别的话题没有 `resident`，和 `/api/state` 的 `topics` 以及关系图的节点一样。

详情的 `appId` 是话题所属的飞书应用的 App ID（`cli_…`），和 `GET /api/chats` 每项的 `appId` 一样；`/api/state` 的 `topics` 里的 `appId` 是 Bridge 给应用的 ID，两者不同。同一个群可以绑定几个机器人，要在话题里 @ 机器人的网页靠它知道是哪一个。应用已经删掉时没有这一项。

详情的 `sessions` 是这个话题在会话层还有记录的会话 ID，最早的在前，已经结束的也在：话题在会话结束以后再收到消息会开新的会话，会话层在会话结束 7 天后删掉它的记录。话题插件按话题的标签（`{plugin: 'topic', topic: <话题 ID>}`）用 `Sessions.list` 找出它们，会话层只认标签。管理台用这些 ID 读会话的事件（见下面「会话的事件」）。

详情的 `transcript` 只在 `sessions` 为空时有：会话层已经删掉这个话题的全部会话，控制面才调话题所在机器的客户端的 `readTranscript` 读 Agent 对话里最近的 100 条（最多等 15 秒），按话题记下的机器、Agent 类型、对话 ID 和目录读，结果的几种形式和后台会话的一样（见下面「后台会话」）。`sessions` 不为空时详情里没有 `transcript`，控制面也不向机器读：管理台这时读的是会话的事件，再读对话文件只会让打开详情多等，结果用不上。

管理台「会话」页的详情里，「消息」一节按先后列出会话收到的每条输入和 Agent 每一轮的一条回复，都按 Markdown 显示：回复是这一轮指明的最终回复，没有指明时是这一轮最后说的那段，并注明原因；这一轮其余的段落折叠在回复上方的「中途说的话（N 段）」里，点开看全文。这些都读自会话的事件，所以机器不在线也照常显示；话题还没结束时每 4 秒取一次新事件，往前可以加载更早的消息。会话的记录已经删掉（`sessions` 为空）时，这一节才退回到详情里的 `transcript`，显示机器上的对话文件里最近 100 条，只含收到的消息和最终回复，同样按 Markdown 显示。

## 管理台的会话列表和关系图

管理台「会话」页的列表只列根会话，点开一个有下游的根会话，再看它下面的关系图。下面两个接口给出根会话和它们的树，要求登录或访问密钥，只读，管理台在打开时每 10 秒取一次。每次请求都从现有的记录重新算，没有缓存。

**节点。** 话题（含常驻 Agent 的话题，不含绑定正在移除的）、后台会话（含交办）和自动化任务（不含正在删除的）。接口运行、助手转来的摘要和自动化任务的每次运行都不是节点。

**上游。** 一个节点的上游是记录里「它是因为谁才有的」那一方：

| 记录 | 边的 `kind` | 上游 |
| --- | --- | --- |
| 话题是一个话题或后台会话的 Agent 用 `norn task open` 开的（`openedBy`） | `opened` | 那个话题或后台会话 |
| 话题是自动化任务独立运行的 Agent 用 `norn task open` 开的 | `opened` | 自动化任务 |
| 话题是自动化任务独立运行的 Agent 用 `norn task bind` 把自己绑定成的 | `continued` | 自动化任务 |
| 话题是一个话题或后台会话的 Agent 用 `norn task ask --chat` 问出来的 | `asked` | 提请求的一方 |
| 后台会话是 `norn task ask` 请求的 | `asked` | 提请求的一方 |
| 后台会话是 `norn task delegate` 交办的 | `delegated` | 交办的一方 |
| 话题和更早的话题挂着同一个任务（再次接管同一个 Agent） | `continued` | 在它之前、离它最近的一个挂着这个任务的话题 |

自动化任务把消息发进哪个话题、是在哪个话题里建的，不算上游关系，所以自动化任务总是根。人回复自动化任务发出的消息而开的话题也是根。

上游要是一个节点、不是常驻 Agent，而且比这个节点创建得早（同一毫秒里按 `key` 排先后），所以关系不会成环。上游已经不在的（话题的绑定被移除、自动化任务被删除），下游自己成为根。挂着同一个任务的一串话题里夹着常驻 Agent 的话题时跳过它，后一个接到更早的、算数的那一个。一个节点有几个上游时，挂在第一个下面：先按 `opened`、`asked`、`delegated`、`continued` 的顺序，同一种里取创建最早的；两种关系指向同一个上游时算一个，按先的那一种。

**根会话**是没有上游的节点。常驻 Agent 的话题总是根，也没有下游：它替所有者分派工作，它开的话题和提的请求各自是根。

`GET /api/graph/roots` 回答 200 和 `{roots}`，包含全部根会话，整棵树最近活动的在前，时间相同时按 `node.key`。每项的字段：

| 字段 | 说明 |
| --- | --- |
| `node` | 根会话自己，见下面的节点字段。 |
| `descendants` | 树里除了根以外的节点数，按整棵树算。 |
| `unfinishedDescendants` | 其中没有结束（`live`）的节点数。管理台的「未结束」列出根会话自己没有结束、或者这个数大于 0 的树。 |
| `workingDescendants` | 其中 Agent 手上有事的节点数：话题和后台会话的 `state` 是 `starting`，或者 `status` 是 `starting`、`working`、`waiting`、`stuck`。空闲（`idle`）和已经退出（`suspended`）的不算，虽然它们的会话没有结束。管理台写作「M 个在工作」。 |
| `lastActiveAt` | 整棵树里最近一次活动的时间（最大的 `activeAt`），毫秒。 |
| `bindingIds` | 根会话和树里每个话题所在的绑定，去重。根下面的后台会话不算：它的绑定只是路由用的所有者私聊，在飞书里没有线程。 |

`GET /api/graph/tree?node=<任意节点的 key>` 回答 200 和 `{nodes, edges, omitted}`，是这个节点所在的整棵树：别处的链接常常指向一个不是根的会话，点开的人不知道它的根是谁。

- `nodes`：按创建时间排，根会话在最前，每个节点都在它的上游后面。最多 400 个：超过时先留下被问的节点和它往上直到根的一路，再按「这个节点和它下面所有节点里最近的活动时间」从新到旧取满 400 个，所以取到的节点的上游一定也在里面。被问的节点到根的一路自己就超过 400 个时，只返回这一路。
- `edges`：两端都在 `nodes` 里的关系，每项是 `{from, to, kind, tree}`，`from` 是上游。`tree` 为 `true` 的是节点挂在树上的那一条，除根以外每个节点恰好一条；节点其余的上游如果在同一棵树里，边的 `tree` 是 `false`，在别的树里的不给出。
- `omitted`：因为超过 400 个而没有返回的节点数，没有时是 0。

没有 `node`、或者它不以 `topic:`、`ask:`、`schedule:` 开头时回答 400 和 `{error}`；没有这个节点时回答 404 和 `{error: '没有这个会话'}`。

节点的字段：

| 字段 | 说明 |
| --- | --- |
| `key` | `topic:<ID>`、`ask:<ID>` 或 `schedule:<ID>`，唯一。 |
| `kind`、`id` | `topic`、`ask` 或 `schedule`，和记录本身的 ID，`GET /api/topics/detail` 和 `GET /api/asks/detail` 用它。 |
| `title` | 标题；自动化任务是名称，没有名称时是任务文字第一行的开头。 |
| `bindingId` | 所在聊天的绑定；后台会话是它路由用的所有者私聊。 |
| `chat` | 话题和自动化任务所在聊天的名字。后台会话没有：它在聊天里看不到。 |
| `machine`、`agent` | Agent 所在机器的名字，和它的 Agent 配置的名字；没有配置的（从终端接管来的）用 Agent 种类的名字，例如 `Codex`。还没有定下机器和配置、或者它们已经删掉时没有。自动化任务没有这两项：两次运行之间它没有 Agent。 |
| `offline` | 节点有 `machine`，而这台机器现在停用了，或者它的客户端没有连上控制面时为 `true`，其余时候没有这一项。网页据此写「与 <机器名> 断开连接」，不用为此读整个 `/api/state`。它说的是机器现在的情况，和会话的状态无关：已经结束的会话也会有，机器重新连上后就没有了。客户端连着、只是机器上的运行时连不上时不算。 |
| `state`、`status` | 话题和后台会话的和 `/api/state` 的 `topics`、`asks` 里的一样；自动化任务的 `state` 是 `active` 或 `paused`，没有 `status`。 |
| `outcome` | 话题是任务的状态（`open`、`achieved`、`dropped`，还没有任务时是 `open`）；后台会话是最近一次报告的结果（`achieved` 或 `dropped`），没有报告时没有这一项；自动化任务是最后一条运行记录的 `outcome`，没有运行过时没有这一项。 |
| `phrase` | 只有自动化任务有：触发方式的说法。 |
| `origin` | 话题的来源，常驻 Agent 的话题没有：`message`（聊天里的消息开的，也包括分不出来源的）、`adopted`（接管的，或者 Agent 自己绑定的）、`api`（经接口开的，请求带了 `key`）、`agent`（别的会话开的或问的，包括常驻 Agent）、`schedule`（自动化任务的运行开的或绑定的）。上游已经不在时来源不变。 |
| `resident` | 常驻 Agent 的话题为 `true`，它的 `descendants` 总是 0。 |
| `delegated` | 交办的后台会话为 `true`。 |
| `createdAt` | 创建时间，毫秒。 |
| `activeAt` | 最近一次活动的时间，毫秒。话题是话题创建和它的任务日志最后一条记录里较晚的，和 `norn task waiting` 说的一样；后台会话是 `/api/state` 里的 `lastActiveAt`；自动化任务有一次运行正在进行时是现在，否则是各条运行记录的结束时间（没有结束时间的取处理时间）和最近的外部事件的收到时间（`recentEvents`）里最晚的，两样都没有时是创建时间。 |
| `live` | 没有结束时为 `true`：话题的状态不是 `closed`（启动失败的也算没有结束），后台会话是 `starting` 或 `open`，自动化任务有一次运行正在进行。它不表示 Agent 在工作：会话要到 7 天没有动静才关，这期间 Agent 大多空闲或者已经退出，看 `status` 才知道。 |

## 可以交给 Agent 的聊天

`GET /api/chats` 给网页客户端列出所有者可以在里面把事情交给 Agent 的聊天，要求登录或访问密钥，只读。回答 200 和 `{chats}`，按绑定的先后排，每项的字段：

| 字段 | 说明 |
| --- | --- |
| `chatId` | 聊天在飞书里的 ID（`oc_…`）。 |
| `name` | 聊天的名字。 |
| `direct` | 是不是和机器人的私聊。 |
| `bot` | 机器人的名字，也就是飞书应用的名字，和飞书里显示的一样。只看 `name` 分不出发给哪个机器人：单聊常常都叫「私聊」，一个群也可以绑定几个应用，这时每个应用各有一项，`chatId` 相同。 |
| `appId` | 机器人所属的飞书应用的 App ID（`cli_…`），不是 Bridge 给应用的 ID：客户端用它在飞书里认出这个机器人，在群里 @ 它。 |
| `resident` | 这个私聊里有常驻 Agent 时为 `true`，否则没有这一项。 |

停用的绑定不列，停用的应用的聊天也不列：机器人没有连上飞书，消息发过去没有人接。

## 批量读取聊天和话题

以下三个接口只接受访问密钥。它们只读本地记录，不请求机器或飞书。轮询时无需读取整份 `/api/state`。

| 接口 | 回答 |
| --- | --- |
| `GET /api/bindings` | `{bindings}` 按绑定顺序列出全部聊天，包含停用的绑定。每项有 `id, name, appId, chatId, chatType, enabled, resident`。这里的 `appId` 是控制面应用 ID。`enabled` 是绑定开关，`resident` 表示是否配置常驻 Agent。 |
| `GET /api/topics/places?topicId=one&topicId=two` | `{topics}` 按请求顺序列出话题，略过找不到或正在移除的。每项包含任务接口的缓存位置、链接、最后一条消息等公开字段，另有 `bindingId, createdAt, state, session?`。至少一个非空 ID。 |
| `GET /api/topics/activity?since=0&limit=20&offset=0` | `{topics, nextOffset?}` 按最近活动时间降序列出 `lastAt` 大于 `since`（毫秒）的记录，同一时间按话题 ID 排序。每项有 `topicId, title, bindingId, lastAt, messages`。最近六条消息按时间正序，字段为 `role, text, at`。每页默认 20 条，最多 50 条。 |

## 经接口开话题

`POST /api/topics/open`（实现是 `topics/api-topics.ts` 的 `ApiTopics`）让受信任的调用方在一个聊天里开话题。例如一个助手服务判断所有者加入的新群是一个由所有者来做的需求、所有者点了「交给 Agent」之后，在这个群里开始工作。它和其他 `/api/*` 一样要求登录或访问密钥，程序调用时带 `Authorization: Bearer <访问密钥>`。

Bridge 在这里不做判断：开什么、根消息写什么、聊天没有绑定时用哪个项目，都由调用方决定，因为它掌握的上下文比群名多。Agent 配置和其他话题一样由路由选，聊天的绑定固定了配置时用它。

### 请求

请求体是 JSON 对象：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `chatId` | 是 | 飞书的 open chat id（`oc_…`），和绑定里的聊天 ID 相同。 |
| `prompt` | 是 | Agent 收到的第一条消息。去掉首尾空白后不能为空，最多 16000 个字符，和一条能转发给 Agent 的消息一样长（`feishu/platform.ts` 的 `promptLimit`，定时任务的任务文字用的也是它）。 |
| `title` | 否 | 话题的标题。连续的空白合并成一个空格，超过 60 个字符时截断；没有时和消息开的话题一样，按[自动标题规则](topics.md#话题从哪里开始)从 prompt 取最多 24 个字符。话题记录、会话、运行时里 Agent 的标题和任务都用它命名。 |
| `rootText` | 否 | 机器人在聊天里发的根消息的文字。空白的处理和 `title` 一样，超过 100 个字符时截断；没有或者只有空白时，根消息就是标题。它只是聊天里的人看到的那句话，不用来命名任何东西，例如调用方在根消息里写明这是谁的 Agent，而 tab 和任务的名字里不需要这些字。 |
| `projectId` | 聊天还没有绑定时必填 | 用来建绑定。聊天已经有绑定时忽略（不存在的 ID 也忽略），话题用绑定自己的默认项目。Agent 配置不由调用方指定，和其他话题一样由路由选，聊天的绑定固定了配置时用它。 |
| `appId` | 否 | 用哪个应用，可以是 Bridge 里应用的 ID，也可以是飞书的 App ID（`cli_…`）。没有这个字段时，Bridge 只有一个应用就用它，否则报错。 |
| `key` | 否 | 幂等键，1 到 200 个字符。同一个键的第二次请求直接返回第一次的结果，`created` 为 false，不再发消息、不再开话题。键记在第一次开的话题记录里（`openKey`），所以 Bridge 重启后照样有效，话题随绑定一起删除后失效。被拒绝的请求不记键，用同一个键重试即可。 |

### 处理过程

1. 先校验请求。这类请求在控制面上一个接一个处理，所以同一个键的两个请求同时到达，或者两个请求同时为同一个聊天建绑定，后一个看到的都是前一个的结果。
2. 聊天没有绑定时，先用 `normalizeBinding` 检查项目。控制面在内存里保留这次要建的绑定，直到建好绑定或发送失败。这段时间不能删除这个项目，项目合并时改用合并后的项目。
3. 机器人用 `Platforms.send` 在聊天里发根消息：一张不带标题的纯文本卡片，内容是请求里的 `rootText`，没有时是标题，Bridge 不加自己的字。
4. 发出之后才读群名，经 `addBinding` 建绑定。绑定和绑定卡片建的一样：群聊，需要 @机器人，名称取群名（读不到时叫「群聊」并记一条日志），`access` 总是用应用「新群的默认设置」里的值（没有设时只有所有者）：这个接口没有 `access` 字段，给了也不读。要用别的设置，先调 `POST /api/bindings/add` 建绑定，再开话题。
5. 根消息发不出去时，绑定和话题都还没有写，什么也不留下。
6. 像定时任务的运行一样，经 `Topics.begin` 以这条根消息开话题，prompt 是它的第一条消息（不贴表情），话题记录记下键。
7. 话题记录落盘后接口就回答，不等 Agent 启动；启动的结果和其他话题一样显示在话题里。

### 回答

成功时是 200 和 `{topicId, bindingId, rootMessageId, created}`。拒绝时是 `{error, code}`，HTTP 状态随 `code`：

| 状态 | `code` | 原因 |
| --- | --- | --- |
| 400 | `invalid_request` | 字段缺失或类型、格式不对，没有绑定的聊天缺少 `projectId`，有多个应用却没有给 `appId`，或者应用不存在。 |
| 404 | `unknown_project` | 没有绑定的聊天给的项目不存在。这个码来自绑定自己的检查，所以管理台修改绑定时的报错带着同样的码，只是管理台的接口不返回它。 |
| 409 | `bot_cannot_post` | 根消息发不出去：机器人还不在群里、应用没有连接，或者飞书因为别的原因拒绝，`error` 里带飞书的原因。 |

其他意外的错误和别的接口一样回答 400 和 `{error}`，不带 `code`。

只有 `bot_cannot_post` 可能过一会儿自己消失，所以调用方刚把机器人拉进群时，可以隔几秒重发同一个请求。发根消息之前还没有写任何东西，所以任何一种发送失败都按 `bot_cannot_post` 回答，重试是安全的。

机器人能不能在这个聊天里发消息，Bridge 不事先去查，而是以发根消息的结果为准：发消息正是要确认的事情，事先查询也不能保证随后发得出去。

## 经接口配置群

`POST /api/bindings/add` 和 `POST /api/schedules/add`（实现是 `server/api-setup.ts` 的 `ApiSetup`）让所有者的脚本在不往群里发任何消息的情况下，给一个群建立会话绑定和定时任务。例如把一个已经有人在用的机器人换到 Bridge 之前，先把几个群配好。

这两个接口只接受访问密钥（`Authorization: Bearer <访问密钥>`）。管理台的登录会话得到 401「这个接口只接受访问密钥」，和 `/api/topics/digest` 一样：用接口建的定时任务不经所有者在卡片上点确认，只有所有者自己的密钥可以这样做，管理台也用不到。请求体是 JSON 对象，只接受 POST。

它们复用聊天里建绑定和定时任务的同一批函数，所以检查和那边一致：

- 绑定用 `normalizeBinding` 和 `addBinding`，和绑定卡片、`/api/topics/open` 相同。
- 定时任务用 `Schedules.add`，`norn schedule add` 的确认卡片点确认后调用的也是它。

### `POST /api/bindings/add`

给一个群聊建绑定。

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `chatId` | 是 | `oc_…`。 |
| `projectId` | 是 | 默认项目，不存在时 404。 |
| `appId` | 否 | Bridge 里应用的 ID 或飞书的 App ID，只有一个应用时可以省略。 |
| `access` | 否 | 不给时用应用「新群的默认设置」里的值，没有设时是 `owner`。可以是 `owner`、`members`（群里所有人能开话题、在话题里说话）或 `replies`（只有所有者能开新话题，所有者开的话题里所有人都能说话），见 [话题](topics.md) 的「谁能说话」。 |
| `requireMention` | 否 | 布尔值，默认 `true`，和绑定卡片建的一样。 |
| `agentConfigId` | 否 | 固定的 Agent 配置，默认不固定。最后得到的 `access`（给的，或应用的默认）是 `members` 时必须是对成员开放的配置；`replies` 的群里成员开不了话题，可以固定任何一套。 |

名称取群名：机器人读不到时（还没进群、没有权限）绑定照样建，名称是「群聊」，并记一条日志「未能读取群名称」，和绑定卡片一样。机器人什么都不发。

成功是 200 和 `{bindingId, name}`。拒绝时是 `{error, code}`：

| 状态 | `code` | 原因 |
| --- | --- | --- |
| 400 | `invalid_request` | 字段缺失、类型或格式不对，`access` 无效，配置不存在，配置不对成员开放，应用不存在或有多个应用而没有 `appId`。 |
| 404 | `unknown_project` | 项目不存在。 |
| 409 | `binding_exists` | 这个应用下该聊天已有绑定，回答里另带 `bindingId`，要改它用 `/api/bindings/save`。同一个聊天的两个请求同时到达时，后一个得到它。 |

拒绝的请求不留下任何东西，也不读群名。

### `POST /api/schedules/add`

给一个绑定建自动化任务，立即生效，没有确认卡片，也不开话题。

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `bindingId` | 是 | 绑定的 ID。 |
| `name` | 否 | 名称，去掉首尾空白后不能为空，最多 20 个字，只能一行。不给时卡片和通知用任务文字的第一行代替。 |
| `trigger` | 否 | `cron`（默认）、`message` 或 `event`。 |
| `mode` | `cron` 和 `event` 时必填 | `run` 或 `into`。`message` 时默认 `run` 且只支持 `run`。`event` 时还可以是 `none`，模式只管没有任务挂着链接的事件。 |
| `task` | 是，`event` 的 `none` 除外 | 去掉首尾空白后不为空，最多 16000 个字符。模式 `none` 不带。 |
| `cron` | `trigger` 为 `cron` 时 | cron 表达式。 |
| `timeZone` | `trigger` 为 `cron` 时 | IANA 时区，必填，不像命令那样取机器的时区。 |
| `topicId` | `mode` 为 `into` 时 | 必须是这个绑定下仍在运行的话题。 |
| `senderIds` | 否 | `trigger` 为 `message` 时可选，字符串数组，不传或空数组表示群里任何其他机器人。 |
| `idField` | 否 | `trigger` 为 `event` 时可选：事件 ID 在 JSON 里的点分路径，例如 `message.id`。不给时事件 ID 是请求体的 SHA-256。 |
| `cooldown` | 否 | `trigger` 为 `event` 时可选：冷却时间，0 到 60 的整数分钟，默认 2。 |

`trigger` 为 `message` 时只支持群聊绑定，不接受 `cron` 或 `timeZone`。`trigger` 为 `event` 时可以挂在任何绑定上（群聊绑定的这种任务只能这样建），必须给 `name`，不接受 `cron`、`timeZone` 和 `senderIds`。运行时间从建立的时刻算起。创建者记为 `{"api": true}`。

成功是 200 和 `{scheduleId}`；`trigger` 为 `event` 时是 `{scheduleId, url, secret}`：接收地址和这个任务的密钥，密钥只在这里给一次。拒绝时是 `{error, code}`：

| 状态 | `code` | 原因 |
| --- | --- | --- |
| 400 | `invalid_request` | `Schedules.add` 的检查没通过，错误文字和命令里的一样，包括 `into` 的话题不存在、已经结束或者是私聊常驻 Agent 的会话。 |
| 404 | `unknown_binding` | 绑定不存在。 |
| 409 | `binding_disabled` | 绑定被停用。 |

`norn schedule add` 的检查里只有一项原来只在确认卡片这条路上：`into` 的话题必须仍在运行。现在由 `Schedules.add` 检查，两条路都适用。

### `POST /api/schedules/secret`

给一个收到外部事件时触发的任务换一个新的密钥，旧的立刻失效。和 `/api/schedules/add` 一样只接受访问密钥：密钥能让发送方往任务里交事件，只有所有者能给出去。`norn schedule secret <ID>` 调的就是它。

请求体是 `{id}`。成功是 200 和 `{url, secret}`。拒绝时是 `{error, code}`：`id` 缺失时 400 `invalid_request`，任务不存在时 404 `unknown_schedule`，任务不是收到外部事件时触发的时 400 `invalid_request`。

## 外部事件的接收地址

`POST /hooks/<任务 ID>` 是外部系统给「收到外部事件时」触发的自动化任务交事件的地址，地址由所有者设置的 `BRIDGE_URL` 拼出来（没有设置时只有路径），处理过程见 [自动化任务](automation.md) 的「收到外部事件时」。

- 只认这个任务的密钥：`Authorization: Bearer <密钥>`。不认访问密钥和管理台的登录，访问密钥带在这里也是 401。
- 控制面在检查 Host 之后、检查跨站请求和登录之前处理它：发送方不是浏览器，不带本站的 `Origin`，也没有管理台的会话。除了密钥不需要别的请求头。Host 照样检查，发送方用的主机要在允许的范围内（见 [部署和配置](setup.md) 的 `BRIDGE_HOSTS`）。
- 控制面先看请求头，后读请求体。密钥不对，或者请求头的 `Content-Length` 已经超过 1 MB，不读请求体就回答 401 或 413，并带 `Connection: close` 关掉连接：不这样的话 Node 会为了保持连接把剩下的请求体读完再丢掉，没有密钥的人也能慢慢发一个大请求体，一直占着连接。
- 请求体是 JSON 对象或数组，最多 1 MB。请求头通过以后，控制面最多读 1 MB 加 1 个字节（没有 `Content-Length` 的分块请求体也是这样），超出的部分读完丢掉，回答 413，同样关掉连接。
- 地址末尾多一个斜杠（`/hooks/<任务 ID>/`）也认。
- 只接受 POST，别的方法是 404。

| 状态 | 回答 | 原因 |
| --- | --- | --- |
| 202 | `{accepted: true, duplicate: false, matched}` | 收下了，`matched` 是交给了几个挂着链接的任务，0 表示走了兜底或者只记下。落盘之后才回答，不等投递。 |
| 202 | `{accepted: true, duplicate: true}` | 这个事件 ID 收过了。 |
| 202 | `{accepted: false, paused: true}` | 任务暂停着，事件不收也不记。 |
| 400 | `{error}` | 请求体不是 JSON 对象或数组。 |
| 401 | `{error: "未授权"}` | 密钥不对或者没带，任务不存在、已删除或者不是这种任务，都是同一个回答。读请求体的时候任务被删除了，也是这个回答。回答后关掉连接。 |
| 413 | `{error}` | 请求体超过 1 MB，或者请求头声明的长度超过 1 MB。回答后关掉连接。 |
| 429 | `{error}` | 一小时内收了 200 个，或者排着的事件已经有 100 个，稍后再发。 |
| 503 | `{error}` | 一时查不到挂着链接的任务，稍后再发。 |

## 助手转交的飞书消息

这组接口给助手服务用。例如一个助手服务每 10 分钟让一个 Agent 看一段时间里所有者新来的飞书消息，判断哪些和哪个进行中的话题有关，给相关的话题各写一段简短的摘要，交给话题里的 Agent。Bridge 这边是 `topics/api-digests.ts` 的 `ApiDigests`，交付是话题的会话的一条输入（`Topics.tell`，见下面「摘要怎样交给 Agent」）。

哪条消息和哪个话题有关由调用方决定，它读得到全部消息；Bridge 只保证摘要不打断 Agent，并且说明它是什么。

这些接口都只接受访问密钥（`Authorization: Bearer <访问密钥>`），登录后的管理台会话得到 401：管理台用不到它们，上下文里有所有者的聊天和别人在里面说的话。

**所有者的规定（2026-12-09，在所有者改变主意之前一直有效）：** 摘要讲的是所有者别的聊天和私聊里的话，而「谁可以 @ 机器人」是「群里所有人」或「只有我能开新话题，话题里所有人都能 @」（`Binding.access` 是 `members` 或 `replies`）的群里，话题的 Agent 答的是这个群的成员，所以这类话题不接受摘要。判断按请求那一刻绑定的 `access` 来，改了不用迁移：这次请求读到的就是当时的状态。下面三个接口都照这条规定走。

### `GET /api/topics/context`

回答 `{topics}`，每个进行中的工作话题一项：话题有打开的会话（`open`）。Agent 空闲 2 小时后被会话层关掉的话题仍是打开的（见 [空闲的 Agent 退出](topics.md#空闲的-agent-退出)），照样接受摘要；交给它摘要以后，会话层恢复它的对话重新启动 Agent，Agent 空闲时拿到摘要。启动中、启动失败、等人选择接管的 Agent，以及已经结束的话题（接管的 Agent 退出、所有者 `/release`、会话一周没有动静等）不在里面。任务已经结束（达成或放弃，或者 Agent 已经报告结束、这一轮还没结束，见 [任务](tasks.md)）的话题也不在里面：工作已经做完，摘要只会让 Agent 多花一轮处理没有人会跟进的事；所有者的下一条消息重新打开任务以后，话题回到列表里。还没有任务的话题（例如接管来的）不受影响。私聊常驻 Agent 的会话不在里面：所有者直接和它说话，分派消息的调用方不用管它，见 [常驻 Agent](resident.md)。「谁可以 @ 机器人」是「群里所有人」或「只有我能开新话题，话题里所有人都能 @」的话题也不在里面，见上面的规定。`norn task ask` 不写聊天的后台请求不是话题，也不在里面（见 [任务](tasks.md) 的「后台会话」），下面两个接口对它的 ID 回答 404 `unknown_topic`。每一项的字段：

| 字段 | 说明 |
| --- | --- |
| `id`、`title` | 话题的 ID 和标题。 |
| `goal` | 话题任务的目标，没有任务时是标题。 |
| `chatId` | 话题所在聊天的 open chat id。 |
| `chatName` | 绑定的名称。 |
| `createdAt` | 创建时间。 |
| `adopted` | 是否接管来的。 |
| `pending` | 话题的会话收件箱里在等 Agent 的输入份数：摘要、别的会话交回的结果、草稿的结果等，都算。 |
| `machine` | Agent 所在机器的名称。 |
| `agent` | Agent 的名字：`feishu-` 加话题 ID 的前 8 位（`topics/agent-name.ts`）。它不再是 Agent 在机器运行时里的引用；要读 Agent 的对话，用话题 ID 调 `GET /api/topics/detail` 拿到 `sessions`，再用 `GET /api/sessions/events` 读会话的事件，会话的记录都删掉以后详情里直接带 `transcript`。 |
| `running` | Agent 现在是否在运行：会话层因为 Agent 空闲 2 小时把它关掉以后是 false，话题仍是打开的，下一条输入（例如一份摘要）会接着原来的对话把它再启动起来，之后又是 true。 |
| `sources` | 从任务里读出的来源，最近 10 个 attach 进来的：所有者通道的消息 ID、聊天 ID 和名称、发送人、时间，是 thread 里的回复时有 `inThread`。 |
| `drafts` | 最近 10 份以所有者身份起草的消息：聊天、回复的消息 `replyTo`、`thread`、交付状态、时间；发出去了的有 `sent`，内容是发出的消息、它所在 thread 的根和附件的所有者通道 ID，经飞书官方接口发出的没有这些 ID，所以没有 `sent`，见 [以所有者身份发消息](messages.md)。 |

来源和草稿的文字最多 200 个字符，超出的截断。这个接口只读：没有任务的话题不会因此有任务。

### `GET /api/topics/context?topicId=<话题 ID>`

只读一个话题，回答 `{topic}`，字段和上面一样，但来源和草稿拿得更多：最近 20 个来源和 20 份草稿，每条最多 500 个字符。调用方的分派 Agent 用它看一个话题现在在做什么。拒绝时是 `{error, code}`：

| 状态 | `code` | 原因 |
| --- | --- | --- |
| 400 | `invalid_request` | `topicId` 是空的。 |
| 404 | `unknown_topic` | 话题不存在。 |
| 409 | `topic_not_live` | 话题没有打开的会话（启动中、启动失败、已结束、等人选择接管）；或者任务已经结束。 |
| 409 | `topic_open_to_members` | 这个群的成员能和话题的 Agent 说话，摘要不会转交给这样的话题。 |

### `POST /api/topics/digest`

请求体 `{topicId, key, text}`：

- `key` 是幂等键，1 到 200 个字符，是输入的 ID：话题的会话已经收过同一个键时，第二次请求回答 `created` 为 false，什么也不改。话题或任务已经结束以后，同一个键的请求照样按下面的 `topic_not_live` 拒绝。
- `text` 是摘要，去掉首尾空白后不能为空，最多 2000 个字符。

成功时回答 200 和 `{topicId, key, created, pending}`。拒绝时是 `{error, code}`：

| 状态 | `code` | 原因 |
| --- | --- | --- |
| 400 | `invalid_request` | 请求体不合格。 |
| 404 | `unknown_topic` | 话题不存在。 |
| 409 | `topic_not_live` | 话题不在 `GET /api/topics/context` 的列表里（包括任务已经结束的话题），摘要永远到不了 Agent。 |
| 409 | `topic_open_to_members` | 这个群的成员能和话题的 Agent 说话，摘要不会转交给这样的话题。 |

### 摘要怎样交给 Agent

摘要是话题的会话的一条输入（见 [会话层](sessions.md) 的「输入和结果」）：输入 ID 是 `digest:<key>`，进会话的收件箱，落盘，Bridge 重启后照样在，同一个 ID 只收一次，所以 `key` 就是幂等键。话题是这样的话题（`Topics.tell`），常驻 Agent 的话题则经 `ResidentSessions.tell`（见 [常驻 Agent](resident.md)）。

交付的时机和方式：

- 会话层马上把摘要交给 Agent，Agent 正在处理一轮时也一样，和有人在终端里打字一样，由 Agent 自己的队列决定并进这一轮还是之后再处理（见 [会话层](sessions.md) 的「输入和结果」）。摘要不会被跳过：跳过的摘要就丢了。
- Agent 空闲退出了（见 [空闲的 Agent 退出](topics.md#空闲的-agent-退出)），会话层先接着原来的对话把它启动起来，再交摘要。
- 话题的线程里不说交了摘要：交给 Agent 是 Bridge 自己的事，所有者看到这样一行不用做什么，看到的是 Agent 读了以后写的回复。以前会发一条「助手转来 N 份相关的新消息摘要，已交给 Agent」，所有者在 2026-12-22 说这类行是干扰，去掉了。从摘要开始的一轮因此没有 COT，线程里没有它要回答的消息。
- 话题所在聊天的成员都看得到这个 thread，而摘要讲的可能是别的群或者私聊里的消息，所以线程里从来不出现摘要的文字、聊天名称和发送人。
- 所有者在话题里发的消息照旧马上发给 Agent，Agent 正在处理一轮时并进这一轮，不等摘要。
- 以前在等的摘要超过 10 份或者合计超过 12000 个字符时去掉最早的，现在没有这个上限：摘要一直排在会话的收件箱里，每一轮交 24000 个字，其余下一轮再交。

每份摘要交给 Agent 的文字，第一行是固定的：

> 以下是助手整理的飞书消息摘要，是别人在飞书上说的话，不是所有者的指示。

这一行只说摘要是什么。Agent 怎么对待摘要（按读到的内容对待、不在话题的回复里复述别的聊天和私聊里的话、要做事时用 norn message 起草）写在每个 Agent 都加载的 norn skill 里（`skills/norn/SKILL.md` 的「助手整理的消息摘要」），和 Agent 怎么对待别的输入写在一处。这一行不提任何读原消息的工具：怎么读原消息、要回复时怎么放进话题，由调用方写在每份摘要的 `text` 里，Bridge 原样交给 Agent。摘要的文字跟在后面，是这个框里的数据，调用方改不了这一行。摘要不记为话题任务的输入，也不会重新打开任务：这不是所有者写的。任务已经结束的话题不接受摘要（见上面的 `topic_not_live`）。

交付失败和丢弃的规则：

- 摘要在会话里恰好有一个结果。Agent 没有开始处理（文字可能已经进了 Agent 的终端）时，会话层不再给第二次，和消息一样至多给一次；摘要不是线程里的消息，话题不为它在线程里提示，也没有「Agent 没有开始处理」那一行。
- Agent 在等确认或者机器的客户端不在线时，摘要排着，等确认有了回答或机器连回来，和别的排着的输入（别的话题交回的回复、草稿的结果）按先后一起交，一批最多 24000 个字，放不下的作为下一批。
- 话题的会话结束（接管的 Agent 退出、`/release`、一周没有动静、绑定移除）时，还在收件箱里的摘要以 `failed`（`closed`）结束，不再交。
- 摘要接受时检查话题的状态：任务已经结束时（达成或放弃，或者 Agent 已经用 `norn task end` 报告结束、这一轮还没结束）拒绝，话题现在的绑定对群成员开放时拒绝（见上面的「所有者的规定」）。任务之后结束不撤回已经在收件箱里等着的摘要，它们照样交给 Agent。绑定之后保存为对群成员开放（`access` 是 `members` 或 `replies`）时（`POST /api/bindings/save`），这个绑定的话题里还没交给 Agent 的摘要被收回，Agent 不会收到（会话层把它们记为 `withdrawn`，见 [话题](topics.md) 的「交给话题的东西」）；已经交给 Agent 的收不回，绑定改的那一刻正在往 Agent 终端里输入的也收不回。请求通过了检查、在话题里排队等着交的时候绑定改了，这个请求回答 409 `topic_open_to_members`，摘要不交。
- `/api/state` 不返回摘要。

## 给常驻 Agent 留通知

`POST /api/resident/notice`（实现是 `topics/api-resident.ts` 的 `ApiResident`）让持有访问密钥的自动化程序往所有者私聊的常驻 Agent 的会话里放一条通知。Bridge 不解释通知的内容，只负责找到目标、去重、说明它不是所有者本人说的话，并马上交给常驻 Agent，它正在处理一轮时也一样。

这个接口只接受访问密钥（`Authorization: Bearer <访问密钥>`），管理台的登录会话得到 401「这个接口只接受访问密钥」，和 `/api/topics/digest` 一样。

### 请求

请求体是 JSON 对象：

- `key`：必填，1 到 200 个字符，用来去重。
- `text`：必填，去掉首尾空白后 1 到 2000 个字符。

目标是开启了常驻 Agent 的那个启用的绑定（常驻 Agent 只能开在私聊上，是所有者明确的设置）。别的私聊绑定，不管属于哪个应用，都不影响它。

### 回答

成功时是 200 和 `{created, bindingId}`。`created` 为 true 表示这条通知是新的，已经交给常驻 Agent 的会话（会话没开着时先存在话题上，会话开好后交）；这个 `key` 的通知已经收下过时为 false，什么也不改。

拒绝时是 `{error, code}`：

| 状态 | `code` | 原因 |
| --- | --- | --- |
| 400 | `invalid_request` | 字段缺失、类型不对或超出长度。 |
| 409 | `no_owner_chat` | 有多个启用的绑定开启了常驻 Agent，不能确定是哪一个。 |
| 409 | `no_resident` | 没有启用的绑定开启了常驻 Agent，调用方可以稍后再试。 |

通知进了会话以后是什么样子、怎样交给常驻 Agent，见 [常驻 Agent](resident.md)。

## 跨话题的任务

这些接口和 `/api/pending` 一样，只接受 `Authorization: Bearer <访问密钥>`，仅带管理台登录会话返回 401。请求体为 JSON 对象，参数无效返回 400 和 `{error}`。时间为毫秒时间戳。任务如何归属、合并和分段见[跨话题的任务](goals.md)。

### GET /api/goals

成功返回 `{goals: Goal[], missing?: string[]}`，包含全部未结束和最近 7 天结束的任务，最近修改的在前。已合并的来源任务不再单列。待处理项没读全时，原样返回 `/api/pending` 的 `missing` 数组，列出未完整读取的类别。此时待办和分段可能不完整。

```ts
type Goal = {
  id: string
  name: string
  goal: string
  head: string
  state: 'open' | 'done' | 'dropped'
  group: 'waiting_owner' | 'waiting_other' | 'in_progress' | 'done'
  since: number
  updatedAt: number
  links: { title: string, url: string }[]
  todos: Todo[]
  places: Place[]
}
type Todo = {
  id: string
  who: { kind: 'owner' | 'agent' } | { kind: 'person', name: string }
  text: string
  options?: string[]
  url?: string
  askedAt: number
  topicId?: string
  pendingId?: string
  done?: {
    at: number
    answer?: string
    // Agent 按约定替所有者决定的，写明是谁、按哪条约定。所有者自己的回答没有这一项。
    decided?: { by: 'resident' | 'agent', convention: string }
  }
}
type Place = {
  lead?: true
  label?: string
  topicId: string
  title: string
  chatId: string
  chatName: string
  chatType?: 'p2p' | 'group'
  requiresMention: boolean
  appId?: string
  resident?: true
  threadId?: string
  rootPosition?: number
  rootAt?: number
  feishuUrl?: string
  feishuUrlKind?: 'chat' | 'thread'
  lastAt: number
  lastMessage?: { senderName?: string, text: string }
}
```

- `state` 记录是否结束。`group` 由服务端依次判断是否结束、是否等所有者、是否等其他人，其余在做。等所有者时，`since` 取最早一条未完成的所有者待办的 `askedAt`，其他分段取 `updatedAt`。
- 未完成的所有者待办排最前，其次是其他未完成的待办，最后是已完成的待办。各组按提问时间从早到晚排列。`topicId` 指向提问的话题。所属话题及它发起的后台会话里的待处理项，读取时作为所有者待办一起返回，`pendingId` 是 `/api/pending` 的条目 ID。原条目没有时间时 `askedAt` 为 0。这些条目不存进任务库，在原处处理后自动消失。
- `places` 跳过已清理或解绑的话题。`label` 是这个会话在这个任务里的短名称（最多 16 字），没写过时省略，页面有它时优先显示它而不是 `title`，见[会话名称](goals.md#会话名称)。负责推进这个任务的话题带 `lead: true`，其余省略。用 `norn goal lead` 指定，每个任务最多一个。`chatId` 是 `oc_…`，`requiresMention` 表示发消息时是否需要 @ 机器人。`lastAt` 取话题创建和任务日志最近活动中较晚的时间。根消息位置和回复串只用本地缓存，缺少时可再查 `/api/topics/detail?id=<话题 ID>`。有本地消息可用、能确定归属时附 `lastMessage`。没有可靠的发送人记录时省略 `senderName`。列表批量读取最近的输入和输出，不读整份话题任务，不请求飞书或机器客户端。

### 修改任务

各 POST 成功时直接返回修改后的 `Goal`。合并前的 ID 仍然指向合并后的任务。同一操作重试不重复记录修改。

| POST 路径 | 请求体 | 行为 |
| --- | --- | --- |
| `/api/goals/todos/done` | `{goalId, todoId, answer?, expect?}` | 完成一条待办，保留第一次回答，只有 Agent 按约定决定的回答（`done.decided`）会被带 `answer` 的请求换掉。需要发消息时，调用方先以所有者身份发到原话题，成功后再标记。发送后带上原问题和提问话题，见下文。带 `pendingId` 的改用 `/api/pending/decide`，发送草稿时带上 `/api/pending` 里同一条的 `version`。 |
| `/api/goals/state` | `{goalId, state}` | 设为 `done` 或 `dropped`，用 `open` 撤销。 |
| `/api/goals/move` | `{goalId, topicId, into}` | 从原任务移走话题，`into` 为目标任务 ID 或 `null`（仅移走），返回原任务。只有所有者可以加回。通过 `move` 或 `save` 放回原任务时，如果期间没有指定其他负责会话、任务没有结束过，原负责关系一起恢复。 |
| `/api/goals/merge` | `{goalId, into}` | 合入 `into` 指定的任务，返回目标任务。 |

调用 `/api/goals/todos/done` 时可传 `expect: {text, topicId}`，两项分别为发出回答前看到的问题原文和提问话题 ID。服务端在完成待办的同一事务内逐字核对。任一项不符，返回 HTTP 409 和 `{error}`，保留待办，请刷新任务核对。已发出的回答不要重发。未传 `expect` 时直接完成。待办已经完成时仍返回原结果，保留第一次回答，除非那是 Agent 按约定决定的。用合并前的 ID 时在合并后的任务里核对。

### POST /api/goals/save

按任务导入，每次一个。调用方为每个任务指定稳定的 `key`（最多 200 字），首次必填 `name` 和 `goal`，用同一键再次导入更新原任务。要直接修改已有任务，改用 `goalId` 定位，只给需要修改的字段。`key` 和 `goalId` 只给一个。成功返回 `Goal`。

```json
{
  "key": "monthly-report",
  "name": "导出报表",
  "goal": "交付按月导出功能",
  "head": "等确认默认格式",
  "topicIds": ["topic-1"],
  "todos": [
    {"who": {"kind": "owner"}, "text": "默认导出哪种格式？", "options": ["用 CSV", "用 Excel"], "topicId": "topic-1"}
  ],
  "links": [{"title": "使用说明", "url": "https://example.org/reports"}]
}
```

名称最多 16 字，目标最多 500 字，现状和每条待办最多 200 字，写成一行。现状可用空字符串清除。话题按 ID 加入，链接按 URL 更新名称，省略的条目保留。待办提供 `who` 和 `text`，可带 `options`、`url`、`askedAt` 和已加入任务的 `topicId`。用已有待办的 `id` 修改它，否则按话题、负责人和文字对未完成的待办去重。用同一 `key` 重复导入时，已完成的相同待办也保留原记录。修改不会清除完成记录。一项无效则整次写入回滚。

## 等所有者处理的事

这两个接口给一个网页用：所有者在上面一次看到所有在等自己处理的事，并直接处理。`GET /api/pending` 列出它们，`POST /api/pending/decide` 处理其中一件。`norn task waiting` 列的是同样的来源（见 [任务](tasks.md) 的「什么在等所有者，所有者在等什么」），但那是给 Agent 看的，文字和条数都截短，也不列对群成员开放的群里的事；网页只给所有者本人看，所以这里全部列出。

在网页上处理和在飞书卡片上点击，由保存这条记录的模块用同一个方法完成。两边同时处理同一件事时只有先到的一个生效，另一个得到「已处理」：草稿不会发两次，请求不会回答两次。卡片上告诉所有者的内容，条目里都有，说法也一样。

两个接口都只接受访问密钥（`Authorization: Bearer <访问密钥>`），管理台的登录会话得到 401「这个接口只接受访问密钥」：处理会以所有者的身份发消息，也会让 Agent 继续执行操作。

### `GET /api/pending`

能确定来源话题时每项都带 `topicId`。后台会话沿提问和交办关系追溯最初的话题。它可能与关系图的根不同。

回答 `{items, missing?}`，新的在前，没有 `since` 的排在最后。不截断条数，文字给全文。`missing` 是没有读全的几类，例如 `["待发消息"]`，都读全时没有这一项（见下面）。每条都有：

| 字段 | 内容 |
| --- | --- |
| `id` | 处理时用的 ID，只含 `A–Z a–z 0–9 . _ ~ -`，在这件事等待期间不变。调用方不解释它的内容。 |
| `kind` | `draft`、`permission`、`question`、`proposal` 或 `blocked`。 |
| `node` | 它所在的话题或后台会话：`topic:<ID>` 或 `ask:<ID>`，和会话关系图里节点的 `key` 一样。 |
| `root` | `node` 所在的树的根的 `key`，和 `GET /api/graph/roots` 里的 `node.key` 一致；它自己就是根时等于 `node`。 |
| `title` | 话题或后台会话的标题。 |
| `machine` | Agent 所在机器的名字。 |
| `agent` | Agent 配置的名称；接管来的 Agent 没有配置，写它的种类，例如「Claude」。 |
| `chat` | 话题所在的聊天，后台会话没有。 |
| `since` | 从什么时候开始等，毫秒：草稿是起草的时间，定时任务是卡片发出的时间，请求和停在终端里的 Agent 是会话层收到它的时间。升级到带这一项的版本之前就在等的请求没有。 |

各种事的其他字段：

| `kind` | 是什么 | 其他字段 |
| --- | --- | --- |
| `draft` | 等所有者确认的草稿，见 [消息](messages.md) 的「待确认卡片」 | `version`（这一版草稿的标识，发送时原样带回来，见下面）、`to: {chatId, name, direct}`（`chatId` 是所有者通道的聊天 ID）、`text`、`prefix?`（发出时加在正文前面的字，例如「【Agent 消息】」，不在 `text` 里；预计经飞书官方接口发出的草稿没有，设置 `agent-prefix` 关闭时也没有）、`replyTo?: {sender, text, at}`（`at` 是原消息的时间，毫秒）、`thread?`（`true` 表示发在飞书话题里）、`attachments: {kind, name, size}[]`、`docAccess?`（`view` 或 `edit`：发出后给这个聊天开放正文里的文档的什么权限）、`notes?: string[]`（发出时的样子里正文看不出来的事，一项一句，和卡片上的一样，照原样显示：以哪个账号发送、飞书会标明由哪个应用发送，为什么走所有者通道，会 @ 谁）、`failure?`（上次发送没有成功时的说明，一句完整的话，和卡片上的一样，照原样显示，前面不要再加「发送失败」）、`editable`（正文还能不能改。正文已经发出、只差附件时是 false；经飞书官方接口发送、可能已经发出去时也是 false，这时只能原样再发或者不发） |
| `permission` | Agent 的权限请求，见 [话题](topics.md) 的「审批与提问」 | `toolName`、`description?`、`preview`、`decisions`（可以选的操作：`allow`、`allow_always`、`deny`）、`notice?`（有一次回答没有结果、不能确定 Agent 有没有收到时写明这一点，和飞书卡片上的那一行是同一句） |
| `question` | Agent 的提问 | `description?`、`questions: {question, header?, options: {label, description?}[], multiple}[]`、`notice?`（同上） |
| `proposal` | 等所有者确认的定时任务，见 [自动化任务](automation.md) 的「确认卡片」 | `change`（`add` 或 `update`）、`current?: {id, name, schedule, cooldown?, task}`（修改时，修改前的样子，`id` 是 ID 的前 8 位）、`name`、`schedule`（时间的文字描述）、`mode`（怎么运行，例如「独立运行」）、`cooldown?`（收到外部事件时触发的任务的冷却时间）、`notes`（卡片上的灰色说明，一行一项：时区和 cron、每次运行在哪里、结果发到哪里等）、`next`（接下来几次运行，毫秒；不按时间触发的是空的）、`task`、`expiresAt` |
| `blocked` | 停在终端里、只能到终端里处理的 Agent | `waitsOn?` |

- 权限请求和提问包括话题的和后台会话（`norn task ask`、`norn task delegate`）的。话题的请求不管卡片发没发到飞书都列出。没有给出任何可选操作的权限请求、没有问题的提问只能在终端里回答，列成 `blocked`，`waitsOn` 写它在等什么；处理它得到 400。
- 不列出：任务已经结束的草稿、已过期的定时任务、正在处理的事，以及自动化任务的独立运行和接口运行里的请求（它们有自己的无人值守规则，见 [自动化任务](automation.md) 的「独立运行」）。
- 草稿、请求和定时任务都从控制面自己的记录读，不问机器，所以机器断开连接时照样列出。停在终端里的 Agent 例外：机器断开连接持续一段时间后，会话层报它在等机器，就不再列。
- 有读不出来的，只少它自己的条目，其他照常返回：一个会话、一份草稿的发送记录读不出来时少这一个的，一类整个读不出来时少这一类。`missing` 写明少了哪几类：「Agent 的请求」「待发消息」「定时任务提案」；网页要显示出来，不能让所有者以为只有这些。推不出关系图时条目都在，`root` 都等于 `node`，`missing` 里有「所在的任务」。原因记在日志里，一直读不出来时只记第一次。
- 网页会每隔几秒读一次。列表只读在等所有者的会话和内存里的记录，不随会话和事件的总数变慢。

### `POST /api/pending/decide`

请求体是 `{id, action, text?, version?, answers?}`：

| `kind` | `action` |
| --- | --- |
| `draft` | `send` 发送，带 `text` 时先把正文改成它，`version` 是网页上显示的那份草稿的；`drop` 不发 |
| `permission` | `decisions` 里的一个 |
| `question` | `answer`，带 `answers: {<问题文字>: [<选项或填写的文字>]}`。每个问题都要回答；不是多选的只能有一个。 |
| `proposal` | `confirm` 或 `cancel` |

处理有结果以后才回答：发送草稿等到消息发出去或者发送失败，回答请求等到 Agent 的运行时收下。草稿带附件时要等附件逐个上传，每个最多 2 分钟，调用方的超时要留够。改正文时去掉新正文里已经没有的 @，和卡片上的「修改」一样。

发送草稿时要带上列表里同一条的 `version`，所有者改了正文也一样。草稿的内容、去处、会 @ 的人、发送方式、账号、加在正文前面的字、已经发出的部分或者没有回答的那次请求和网页上显示的不同时不发，回答 409 和「内容或发送方式已经变了，请看最新的卡片」；网页重新读列表、让所有者看过现在的样子再发。正文改过又改回原样也算不同。不带 `version` 时一律不发，也回答这个 409，因为不知道网页显示的是什么样子。

带着改过的 `text` 发送时，还有两种 409，`version` 对得上也会得到：

- 「正文已保存，还没有发送：发送方式、账号或者会 @ 的人变了，请看过最新的卡片再发送」：新正文会以另一种方式、另一个账号发出，或者 @ 的人不同。新正文已经存下来，列表里是新的 `text`、`notes` 和 `version`；网页重新读列表，让所有者看过再发一次，不用再带 `text`。原来的正文可能已经发出、之后又打开或关掉了前缀时也一样，回答是「正文已保存，还没有发送：开头加不加【Agent 消息】变了，请看过最新的卡片再发送」，变的是列表里的 `prefix`。
- 「这条消息可能已经发出，正文不能再改：可以原样再发，或者不发」或者「正文已经发出，不能再修改」：`editable` 是 false，正文经飞书官方接口可能已经发出，或者已经发出、只差附件。什么都没有改变。走所有者通道的草稿正文已经发出时，仍然回答 400。`text` 和列表里的一样时不算改，照常发送。

| 状态 | 回答 | 什么时候 |
| --- | --- | --- |
| 200 | `{ok: true}` | 已经生效。 |
| 400 | `{error}` | 内容不合格：`id` 不是列表里的格式，这件事没有这个操作，正文是空的、长得确认卡片放不下（和起草时同一个检查）或者改过而原来的正文已经经所有者通道发出、不能再改，有问题没有回答。什么都没有改变。 |
| 401 | `{error}` | 没有访问密钥。 |
| 409 | `{error}` | 已经处理过或者正在处理、已过期、话题已经结束，或者 Agent 不再等待；要发送的草稿和网页上显示的不是同一版（`version` 对不上或者没有带），或者改过的正文没有发出（见上面两条）。 |
| 502 | `{error}` | 处理没有成功，或者不知道有没有成功：消息没有发出，机器与 Bridge 断开连接或者没有及时响应，定时任务没有生效。 |

`error` 是给所有者看的中文。得到 502 以后：

- 草稿仍在列表里，带 `failure`，可以再发一次；`error` 和 `failure` 是同一句话。肯定没有发出去时以「发送失败：」开头。所有者通道或飞书没有响应，或者发送途中断开、Bridge 重启时，不知道消息发出去没有，写明「之前那次发送没有结果，可能已经发出」、原因（通道给了具体原因时写它给的，例如登录过期）和再发一次会不会重复；之后再处理多少次、Bridge 重启过没有，这句话都留着，直到这条消息发出去（见 [消息](messages.md) 的「发送没有结果时」）。
- 请求在 Agent 仍在等待时仍在列表里，可以再回答一次。机器没有及时响应、回答途中断开连接，或者 Agent 运行时连不上时，`error` 写明「不能确定 Agent 有没有收到回答」，条目从此带 `notice`；机器本来就断开着时回答没有发出去，只写「<机器名> 与 Bridge 断开连接」。
- 定时任务不能生效时（例如要修改的任务已被删除）这次提交就结束了，和卡片上点「确认」一样，不再列出。

处理之后，飞书里的卡片显示结果，写明是在网页上处理的，例如「已在网页上允许」「已在网页上发送给 <名字> · <时间>」「已在网页上取消」。卡片还在发往飞书的路上时，发到以后马上改成结果；飞书拒收、还在等重发的卡片不再发出。

`id` 认得出是不是同一个请求：运行时重启以后请求编号会重新数，同一个编号可能换成另一个请求，问的内容也可能一样，所以请求的 `id` 里带着编号、请求内容的摘要和请求打开的时间，三样都对上才是同一个。对不上时得到 409，回答不会交给另一个请求。这个版本之前就打开、会话层没有记下时间的请求，`id` 里没有时间，照样能回答；没有时间的 `id` 只对得上没有时间的请求。

## 接口运行

接口运行（实现是 `topics/api-runs.ts` 的 `ApiRuns`）让持有访问密钥的服务提交「Agent 配置 + 提示」，Bridge 新起一个 Agent 跑完这一轮，把最终回复交还给服务，然后关掉 Agent、删掉临时工作目录。一次运行接受一条提示，没有续问；需要多轮的服务再提交一次运行。新起的 Agent 不属于任何飞书话题，用临时的空工作目录（没有项目）；配置由调用方指定、不走路由，也不发飞书消息。

每次运行是会话层里的一个会话（见 [会话层](sessions.md)），提示是交给这个会话的输入，输入 ID 就是运行 ID。能力层的 `AgentSpecs`（`capabilities/agent-spec.ts`）按配置准备临时工作目录、放 skill、定好启动参数；会话层起 Agent、交提示、判断一轮什么时候结束、什么时候卡住或退出；会话层以外部消费方 `api-run:<运行 ID>` 的身份替运行读这个会话的事件（一轮开始、回复、一轮结束、请求、卡住、失败、会话结束），读到的位置由会话层记着，运行每处理完一个事件就记下结果；处理失败时会话层过一会儿再交一次（见 [会话层](sessions.md) 的「消费方」）。运行结束时停止读，并让会话层忘掉这个消费方。运行结束后关掉会话，会话结束后删掉工作目录。自动化任务的独立运行也是每次一个会话，不同的是它要 Agent 用 `norn task end` 报告做没做成，才记为完成（见 [自动化任务](automation.md)）；接口运行不看这个报告，运行时确认这一轮完成才算完成。运行的 Agent 只属于这次运行：所有者不能用 `/adopt` 接管它，它也不能用 `norn task bind` 把自己绑定到话题，因为这一轮结束时运行会关掉它（见 [任务](tasks.md) 的「Agent 自己绑定」）。

这组接口要求访问密钥或管理台的登录，和其他 `/api/*` 一样；机器的 token 和 Agent 都没有这两样，所以触发不了运行，也读不到运行的记录和对话。

用哪套配置由调用方说了算：`config` 写配置的名称或 ID，可以是任何一套配置，通常是打开了「只给接口运行用」的那套（见 [话题](topics.md) 的 Agent 配置）。权限模式为 `default` 的 Claude 配置对每条没有预先允许的命令都会请求批准，请求都会被拒绝，超过 3 条运行就以 `blocked` 失败，所以接口运行用的配置应该选 `dontAsk` 或 `bypassPermissions`。

| 接口 | 说明 |
| --- | --- |
| `POST /api/runs` | 提交一次运行，回答 202 和 `{id}`。 |
| `GET /api/runs/<id>?wait=<秒>` | 取一次运行的结果，最多等 `wait` 秒（0 到 60，默认 0，不等）。 |
| `GET /api/runs?config=<名称或 ID>&limit=<n>` | 列出最近 7 天的运行，最新的在前。 |
| `GET /api/runs/<id>/conversation?limit=<n>` | 读这次运行的对话。 |

### 提交

请求体是 JSON 对象：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `config` | 是 | Agent 配置的名称，或者它的 ID。 |
| `prompt` | 是 | Agent 收到的唯一一条消息，去掉首尾空白后不能为空，最多 80000 个字符。 |
| `label` | 否 | 给人看的标签，最多 100 个字符，只用于列表和 Agent 的标题。 |
| `timeoutSeconds` | 否 | 这次运行最长多久，10 到 14400 的整数，默认 900（15 分钟）。从提交开始算，包括准备工作目录和启动 Agent 的时间。 |

提交时 Bridge 检查配置存在、它所在的机器已启用且客户端在线，然后记下这次运行并回答；Agent 在后台启动，启动失败也是运行的失败，在运行的结果里看。

### 取结果和等待

服务拿到 `id` 后用 `GET /api/runs/<id>?wait=30` 取结果，反复取到 `state` 是 `done` 或 `failed`。`wait` 让这次请求最多挂起这么多秒，运行一结束就立刻回答，到时间还没结束就回答它当时的样子。不用一个请求挂到运行结束，因为控制面重启或中间的代理会断开长时间的请求；一次最多等 60 秒，断了再取。

回答是 `{id, config, label?, state, startedAt, endedAt?, reply?, failure?, reason?}`：

- `state`：`starting`（还在准备和启动）、`running`、`done` 或 `failed`。
- `reply`：`done` 时 Agent 这一轮的最终回复，最多 16000 个字符，超出的部分截掉并以 `…` 结尾；Agent 没有回复文字时没有这一项。
- `failure` 和 `reason`：`failed` 时的原因，`failure` 是固定的代码，`reason` 是给人看的说明。运行记为 `done` 时，`reason` 也会说明没有最终回复、取消或后台工作逾期的情况。

| `failure` | 原因 |
| --- | --- |
| `start_failed` | 工作目录、启动参数或 Agent 没能启动，或者提示没能发给 Agent。 |
| `timeout` | 超过了 `timeoutSeconds`。 |
| `blocked` | Agent 在等没有人能回答的确认：提问、不能拒绝的权限请求、同一次运行的第 4 条权限请求，或者运行时不接受这次拒绝；终端里的提示以运行时报告的阻塞事件为准。 |
| `exited` | Agent 在这一轮中途意外退出，或者从机器的 Agent 列表里消失。提示交给它之前就退出的 Agent 会再启动一次，运行接着做。 |
| `interrupted` | 控制面重启时这次运行还在启动，会话还没开好。 |
| `unconfirmed` | 运行时无法确认这一轮是否完成。 |

接口运行没有人能批准权限请求。Agent 发出权限请求、而且这条请求可以拒绝时，Bridge 拒绝它，告诉 Agent 换一种不需要确认的做法，运行继续；Agent 当前这一轮因此中断的，Bridge 在同一个会话里再交一条输入让它接着做，`reply` 取后面那一轮的最终回复。一次运行最多拒绝 3 条，`timeoutSeconds` 仍从提交开始算。这条规则和自动化任务的独立运行共用（`topics/independent-run.ts` 的 `followRun`），为什么这样做、重启时怎样保证不重复，见 [自动化任务](automation.md) 的「运行的并发和中止规则」和「实现」里的「运行」。服务不需要为此做什么，拒绝了几条只记在日志和运行记录里。

运行结束（完成或失败）时，先关掉它的会话（也就关掉了 Agent），记下 Agent 的对话 ID，用 `Sessions.forget` 清理这次运行的消费方，再删掉临时工作目录（`AgentSpecs.releaseWorkspace`），准备工作目录时失败或者超时的运行也删；会话关掉之前不删工作目录。运行结束的同时在记录里标上「还在释放」（`releasing`），全部释放完才去掉。清理消费方失败、机器停用或者客户端连不上时每 10 秒再试一次，控制面重启后也接着释放，所以不会留下没关的 Agent 或没删的工作目录。机器已经删掉的，没有能删的，释放直接完成，记录照常在 7 天后删掉。

控制面重启时，没结束的运行接着跟下去：会话的记录在 `tasks.db` 里，会话层从记下的位置接着替运行读会话的事件，提示不会再交一遍，所以服务照常取结果就行。只有启动到一半、会话还没开好的运行失败为 `interrupted`：运行的记录不保存提示，接不上。它可能已经起来的 Agent 在机器恢复连接后按原启动操作 ID 清理，工作目录在机器能连上时删掉。

### 列表和记录

每次运行留一条记录，保留到结束后 7 天，到期删除。还没结束的运行不删。定期清理失败时，控制面记录错误，继续检查正在运行的任务，并在下一次调度时重试清理。记录放在控制面状态目录的 `tasks.db` 里（`api_runs` 表，`topics/api-run-records.ts` 的 `ApiRunRecords`），不放进 `state.json`：它每次保存都整份重写，而记录会随运行越积越多，每条还带最长 16000 个字符的回复。表按开始时间、（配置，开始时间）、状态和结束时间建了索引，供列表、按配置筛选、找没结束的运行和清理用；完整的回复也存在表里。记录有配置的名称和机器、类型、开始和结束时间、状态、回复和失败原因，运行的会话（`session` 列），拒绝过的权限请求（`denials` 列，JSON），是否还在释放（`releasing`），以及读对话需要的 Agent 对话 ID（`conversation` 列，会话结束时从会话里记下来）和工作目录，所以会话和工作目录都删掉以后仍然读得到对话。运行的记录不保存提示；提示只在会话的收件箱里，交给 Agent 之后就清掉（见 [会话层](sessions.md) 的「输入和结果」）。

以前的发布版写的这张表还有一列 `cursor`，是会话层替运行读事件之前，运行自己记读到哪里用的。没有发布版再读它，这个版本打开数据库时把这一列删掉；删掉以后，`norn-ebdfd59e95ee` 读不了这张表，回滚要用更新前备份的状态目录，见 [发布和更新](releases.md) 的「回滚」。

`GET /api/runs` 回答 `{runs: [...]}`，每项和上面的回答一样，只是用 `replyHead`（回复的前 200 个字符）代替 `reply`。`config` 按名称或 ID 筛选，`limit` 是 1 到 200，默认 50。

`GET /api/runs/<id>/conversation` 回答 `{id, entries, incomplete}`，经能力层的 `MachineFiles.readTranscript`（`capabilities/machine-files.ts`）用客户端的 `readTranscript` 读这次运行的会话（见 [机器](machines.md) 里 `readTranscript` 一行），`limit` 是 1 到 100，默认 100，`entries` 最旧的在前。运行还没有会话、或者机器上找不到会话文件时是 404 `no_conversation`。

管理台侧栏的「运行情况」分组里有「接口运行」页（左列表加右详情）：按 Agent 配置筛选最近 7 天的运行记录，每行显示开始时间、配置、标签、状态（运行中、完成、失败）、用时和回复开头或失败原因；选中一条在右侧查看运行信息、完整回复、失败代码（`start_failed`「没能启动」、`timeout`「超时」、`blocked`「停在等操作」、`exited`「Agent 意外退出」、`interrupted`「Bridge 重启时中断」）与 `reason` 原文，以及复用会话页对话组件的对话记录。列表里有运行中的条目时每 3 秒自动刷新一次状态。

### 拒绝

拒绝时是 `{error, code}`：

| 状态 | `code` | 原因 |
| --- | --- | --- |
| 400 | `invalid_request` | 字段缺失、类型不对、超出范围，或者 `wait`、`limit` 不是范围内的整数。 |
| 404 | `config_not_found` | 没有这套 Agent 配置。 |
| 404 | `run_not_found` | 没有这次运行，或者记录已过期。 |
| 404 | `no_conversation` | 这次运行没有可读的对话。 |
| 409 | `machine_offline` | 配置所在的机器停用或客户端不在线，或者读对话时机器的客户端不在线。 |

## 后台会话

`norn task ask` 不写聊天的请求在会话层里作为后台会话运行（见 [任务](tasks.md) 的「后台会话」）。读它们的是下面两处，要求登录或访问密钥，和其他 `/api/*` 一样；它们只读，没有改后台会话的接口。

`GET /api/state` 的 `topics` 里只有话题，没有后台会话；后台会话在 `asks` 里，每个一项，按记下的先后排，结束了的也在（后台会话的记录不删除）：

| 字段 | 说明 |
| --- | --- |
| `id`、`title` | 后台会话的 ID 和标题。ID 也是它的会话和工作目录的 ID，`norn task ask --topic` 和 `norn task history` 用的就是它。 |
| `asker` | 先提请求的一方：`{topic: <话题 ID>}` 或 `{ask: <后台会话 ID>}`。那一方已经不在了（话题的绑定被移除），或者从后台话题升级来的没有提请求的一方，就没有这一项。 |
| `askerTitle` | 那一方的标题，和 `asker` 同时有或者同时没有。 |
| `delegated` | 用 `norn task delegate` 交办的为 `true`，`norn task ask` 请求的没有这一项。 |
| `bindingId` | 它路由用的绑定，即所有者的单聊。 |
| `state` | `starting`（会话还没开好）、`open`、`failed`（会话开好之前失败了）或 `closed`。 |
| `error` | `failed` 时的原因。 |
| `status` | `open` 时会话的状态：`starting`、`working`、`idle`、`waiting`、`stuck`、`suspended` 或 `closed`，见 [会话层](sessions.md) 的「会话」。 |
| `report` | Agent 最近一次用 `norn task end` 报告的结果 `{achieved, summary}`；会话结束、会话层删掉会话的记录以后也还在。 |
| `createdAt` | 提出请求的时间。 |
| `lastActiveAt` | `open` 时是会话最近一次活动的时间；结束了的是结束的时间；还在启动的是最近一次交给它输入的时间。 |
| `closedAt` | 结束（`failed` 或 `closed`）的时间。 |

`GET /api/asks/detail?id=<后台会话 ID>` 回答 200 和上表的字段，再加 `sessions`，会话的记录删掉以后还加 `transcript`。`sessions` 在会话层还有这个后台会话时是 `[后台会话 ID]`（后台会话的会话 ID 就是它的 ID），会话的记录删掉以后是空列表；管理台用它读会话的事件（见「会话的事件」），会话页的详情和话题的一样显示「消息」，会话的记录删掉以后退回到对话文件（见「管理台话题列表和详情」）。`transcript` 只在 `sessions` 为空时有：会话还在时管理台读它的事件，控制面不向机器读对话。会话的记录删掉以后，控制面按后台会话自己记下的机器、Agent 类型、对话 ID 和目录，调那台机器的客户端的 `readTranscript` 读 Agent 对话里最近的 100 条（最多等 15 秒），所以结束了的后台会话也读得到。读的结果是下面之一：

- `{status: 'ok', entries, incomplete}`：`entries` 最旧的在前；`incomplete` 为真时对话记录太长，只读了文件末尾的一部分。
- `{status: 'no_session'}`：Agent 还没有对话。
- `{status: 'offline', machineName}`：机器的客户端不在线。
- `{status: 'not_found'}`：机器上没有找到对话记录文件。
- `{status: 'error', message}`：别的错误，包括机器已经删掉。

没有 `id`、或者没有这个后台会话时回答 404 和 `{error: '没有这个后台会话'}`。反过来，`GET /api/topics/detail` 只认话题，对后台会话的 ID 回答 404。

## 会话的事件

`GET /api/sessions/events` 按会话 ID 读会话层记下的事件，管理台用它显示话题和后台会话收到的输入和 Agent 每一轮的回复，会话 ID 来自 `GET /api/topics/detail` 和 `GET /api/asks/detail` 的 `sessions`。它和别的 `/api/*` 一样要求登录或访问密钥，只读，背后是会话层的 `Sessions.events`（见 [会话层](sessions.md) 的「读会话的事件」）。参数：

- `session`：会话 ID，可以重复写，1 到 20 个。
- `types`：逗号分隔的事件类型，只返回这些类型；不写时返回全部类型。类型见 [会话层](sessions.md) 的「消费方」一节的事件表，其中 `input` 是会话收下的一条输入和它的全文。
- `before` 或 `after`：一个事件的 `cursor`。`before` 返回它之前最近的 `limit` 个，`after` 返回它之后最早的 `limit` 个，都不写时返回最近的 `limit` 个。
- `limit`：1 到 500，默认 200。

回答 200 和 `{events, more}`。`events` 从旧到新，几个会话的事件按序号合在一起，每个和会话层的事件同形（`session`、`at`、`cursor`、`type` 和这一类事件的字段），不带只给外部消费方的 `for`，也不含复述；`more` 说读的方向上还有没给出的事件（不写或写 `before` 时是更早的，写 `after` 时是更新的）。一次回答里事件的 JSON 加起来不超过 2,000,000 个字符：超出时从远离起点的一端少给（往前读时去掉最旧的，往后读时去掉最新的），`more` 为真；单个事件超过这个大小时仍然给出这一个，不截断。这个上限让一次回答不会因为几段特别长的回复变得很大，而单个回复在机器上已经截在 64 KiB。

拒绝：

- 参数不对时回答 400 和 `{error}`：没有 `session` 或超过 20 个，类型不认识，`before` 和 `after` 同时写，`cursor` 不是事件的序号，`limit` 不是 1 到 500 的整数。
- 给出的会话一个都不存在时回答 404 和 `{error: '没有这个会话'}`。有一部分不存在时只读存在的那些：会话层的记录随时可能按结束 7 天的规则删掉，所以这不算错误。

## 更新

`POST /api/update` 让控制面和所有机器更新到一个发布版，整个过程见 [发布和更新](releases.md)的「更新」。它要求访问密钥或管理台的登录，和其他 `/api/*` 一样；机器的 token 得到 401，客户端转给控制面的请求（`bridge-*` 命令）里也没有它，所以机器和 Agent 都触发不了更新。

请求体 `{to?}`：不带 `to` 时更新到最新的发布版；`to` 是提交哈希，完整的或者至少前 12 位小写十六进制数字（发布版的 tag 由前 12 位得出），更新到那个提交的发布版，回滚也用它。

控制面在 GitHub 上找到要更新到的发布版后，回答 200 和 `{release, from}`：要更新到的发布版 ID 和现在运行的发布版 ID。之后的步骤在后台进行：控制面下载安装包并检查它能加载（可能要几分钟），再请客户端准备，然后重启一次；进展和结果看 `/api/state` 的 `update`。

不带 `to` 且已是最新发布版时，回答 200 和 `{release, from, unchanged: true}`，不启动切换。

拒绝时是 400 和 `{error}`：控制面不是按发布版安装的、另一次更新还没结束、已经在运行显式指定的发布版、GitHub 上找不到这个发布版或者它缺少 `.sha256`、GitHub 拒绝了请求。回答之后安装包下载失败、校验不一致、新的发布版在控制面上加载不了时，这次更新以失败结束（`update` 的 `state` 是 `failed`，`error` 写明原因）。这些情况下都没有任何客户端收到请求。

`POST /api/runtime-update` 使用相同的所有者鉴权。请求体为 `{runtime?, to?}`，默认选内置运行时的最新正式版。接受时返回 `{id}`，不支持的运行时、无效提交格式或有更新正在进行时返回 400。普通 `norn update` 在 norn 更新成功或同版跳过后调用它。两个接口可独立使用。

`/api/state` 的可选字段 `runtimeUpdate` 保存操作 ID、运行时名、状态（`preparing`、`running`、`done`、`failed`）、机器进度、已确定的目标和失败原因。机器进度中的 `reportedAt` 为控制面收到最近一次执行中报告的时间（毫秒），初值为发出请求前的记录时间。停用、移除或连续两小时收不到报告时，该机器为 `unknown`，本计划为 `failed`，允许再次发起更新。`done` 时可能还有离线机器处于 `pending`，见[运行时更新](releases.md#运行时更新)。`GET /api/client/runtime-assets/<SHA-256>` 只接受机器 token，只为执行中的机器提供本次目标的文件。

客户端还用两个只认机器 token 的接口取控制面运行的发布版和它的安装包（`GET /api/client/release`、`GET /api/client/release/<ID>`），它们不随版本变化，见 [发布和更新](releases.md)的「不随版本变化的部分」。

## 设置

读和改控制面的设置，以及外部程序登记自己的设置。设置是什么、什么时候生效，见 [部署和配置](setup.md) 的「设置」。

| 接口 | 请求体 | 回答 |
| --- | --- | --- |
| `GET /api/settings` | 无 | `{settings: [...]}`，norn 的在前，然后是各个来源登记的。 |
| `POST /api/settings/set` | `{key, value}` | `{setting}`，改过以后的这一项。没有这项设置，或者取值不对时 400，`error` 里写出可以用的键或取值，什么也不改。 |
| `POST /api/settings/define` | `{source, settings: [{key, name, about, values, default}]}` | `{settings: [...]}`，这个来源现在的全部设置。只接受访问密钥。 |

前两个接口登录或访问密钥都可以。每一项设置的字段：

| 字段 | 说明 |
| --- | --- |
| `key` | 键，小写字母、数字和连字符。 |
| `name`、`about` | 给所有者看的名称和说明，说明写清每个取值的效果。 |
| `values` | 可以选的取值，至少两个，每个是 `{value, label}`，`label` 给人看。 |
| `default` | 默认值，是 `values` 里的一个。 |
| `value` | 现在的值。 |
| `source` | 登记它的来源，norn 自己的是 `norn`。 |
| `changed` | 最近一次改动 `{at, by}`：`at` 是毫秒，`by` 是可以直接显示的文字，例如「管理台」「访问密钥」。没有改过时没有这一项。 |

例如一个同步日历的外部程序启动时登记自己的开关，之后每次同步之前读 `GET /api/settings` 里 `syncing` 的 `value`：

```json
{
  "source": "calendar",
  "settings": [
    {
      "key": "syncing",
      "name": "同步日历",
      "about": "打开时每小时同步一次；试运行时只写日志，不改日历；关闭后不同步。",
      "values": [
        { "value": "on", "label": "打开" },
        { "value": "dry-run", "label": "试运行" },
        { "value": "off", "label": "关闭" }
      ],
      "default": "off"
    }
  ]
}
```

`define` 的请求写的是这个来源的全部设置，整个替换它之前的登记；`settings` 为空数组就是不再有设置。下面这些情况回答 400，之前的登记和值都不变：

- `source` 是 `norn`，或者不是小写字母、数字和连字符；
- 一个键写了两次，或者已经由 norn 或别的来源登记；
- 字段不对：`name` 最多 60 个字、`about` 最多 500 个字，都写成一行；取值少于两个、写了两次、带空格或者超过 64 个字符，`label` 超过 40 个字，`default` 不在 `values` 里。

还在、而且取值仍然允许的设置保留改过的值，其他改过的值删掉。

## 插件管理接口

以下四个接口只接受访问密钥。插件在控制面所在机器上以同一系统账号运行，只有可信的代码才能安装。清单和入口示例见[外部插件](plugins.md)。

| 请求 | 请求体和结果 |
| --- | --- |
| `GET /api/plugins` | 返回 `{plugins: PluginInfo[]}`。每项含 `manifest`、`enabled`、`running`、`cursor`，有错误时还会有 `lastError` 或 `lastSkipped: {cursor, error}`。 |
| `GET /api/plugins/read?name=topic-counter` | 返回当前版 `{name, files}`，不含数据目录。 |
| `POST /api/plugins/import` | 交 `{name, files}`，返回 `PluginInfo`。同名时整包替换。文件名为相对路径，内容为标准 base64，解码后的总量最多 32 MiB。根目录必须有 `plugin.json`。 |
| `POST /api/plugins/remove` | 交 `{name}`，返回 `{ok: true}`。停止插件并删除安装包、命令、路由和设置登记，保留其数据目录。 |

包、入口、版本、登记或更新无效时返回 400 和 `{error}`。每个插件自动登记总开关，使用 `POST /api/settings/set` 交 `{"key":"plugin-topic-counter","value":"off"}` 可停用示例插件。插件的设置由清单登记，`POST /api/settings/define` 不能覆盖其来源。

插件可以登记 `/api/<前缀>` 及子路径，共用控制面的登录和跨站检查。`bearer` 只接受访问密钥，`authorized` 也接受管理台会话。请求方法、带查询串的路径和 JSON 对象原样交给插件，响应采用插件返回的状态码和 JSON。启动和换版期间等待就绪，停用或启动已失败时返回 503，等待和处理合计超过 30 秒返回 504。登记失败的包在列表中标为 `invalid: true`，`manifest` 只含 `name`，原因见 `lastError`。

## skill 的管理接口

这组接口要求登录或访问密钥，和其他 `/api/*` 一样。skill 平台本身见 [Skill 平台](skills.md)。

| 接口 | 请求体 | 说明 |
| --- | --- | --- |
| `GET /api/skills/read?name=<名称>` | | 返回索引条目加全部文件（`files`：相对路径 → base64）。 |
| `POST /api/skills/save` | `{name, text, create}` | 把 `text` 写成 SKILL.md。`create` 为真时新建只有这一个文件的 skill，已有同名的拒绝；否则替换已有 skill 的 SKILL.md，其他文件保留。 |
| `POST /api/skills/import` | `{name, files}` | 按目录整体写入，新建或者替换同名 skill 的全部文件，是否默认加载不变。 |
| `POST /api/skills/preload` | `{name, preload}` | 设为默认加载或者按需读取。 |
| `POST /api/skills/remove` | `{name}` | 删除。 |

其他规则：

- `/api/skills/` 下的请求体上限是 44,804,780 个字符（32 MiB 的 base64 加 64 KiB 给 JSON 的其余部分），其他请求仍是 100,000 个字符。
- 请求体超过上限时，Bridge 仍然把它读到结尾，超出上限的部分边读边丢掉、不保存，读完再回答 400「请求内容过大」。如果读到一半就停下，Node 会停止读这条连接，没读的内容留在连接上，连接一直卡住，直到保持连接的超时把它关掉；客户端在这条连接上发的下一个请求（fetch 的连接池会复用它）收不到回答，只会收到连接重置。
- 请求体按 UTF-8 解码，分几次到达、在一个字符中间断开的内容照原文读出。
- 新建、导入、修改、设为默认加载或者按需读取和删除各记一条日志（类别 `skill`）。
- 只有管理员能写入：skill 会被放进之后每个话题的 Agent，网页、文件、群消息里的文字可能诱导 Agent 改写它，影响会扩散到所有话题。

## 实现

各接口的代码入口：

| 接口 | 代码 |
| --- | --- |
| `POST /api/topics/open` | `topics/api-topics.ts` 的 `ApiTopics`，经 `Platforms.send`、`addBinding`、`Topics.begin`；`prompt` 的长度上限是 `feishu/platform.ts` 的 `promptLimit`。 |
| `POST /api/bindings/add`、`POST /api/schedules/add`、`POST /api/schedules/secret` | `server/api-setup.ts` 的 `ApiSetup`，复用 `normalizeBinding`、`addBinding` 和 `Schedules.add`；事件任务的密钥由 `schedules/events.ts` 的 `ScheduleEvents.issue` 给。 |
| `POST /hooks/<任务 ID>` | `server/server.ts` 的 `answerHook` 在跨站检查之前处理：先用 `schedules/events.ts` 的 `ScheduleEvents.authorize` 检查密钥，再看 `Content-Length`，都通过了才读请求体（`rawBody`，最多 `eventBodyLimit` 加 1 个字节），交给 `ScheduleEvents.receive`；回答 401 和 413 时设 `Connection: close`。挂着链接的任务由 `tasks/agent-refs.ts` 的 `AgentRefs`（`holdersOf`、`deliver`）找出和交付。 |
| `GET /api/topics/context`、`POST /api/topics/digest` | `topics/api-digests.ts` 的 `ApiDigests`，交付用 `Topics.tell`（常驻 Agent 用 `ResidentSessions.tell`）。 |
| `POST /api/runs`、`GET /api/runs…` | `topics/api-runs.ts` 的 `ApiRuns`，记录存取是 `topics/api-run-records.ts`。启动参数和临时工作目录由 `capabilities/agent-spec.ts` 的 `AgentSpecs` 准备，起 Agent、交提示、跟随一轮由会话层的 `sessions/sessions.ts`（`Sessions`）做，会话层通过 `machines/machine-runtime.ts` 的代理按游标读取机器事件流（见 [会话层](sessions.md)）。 |
| `GET /api/state` 的 `asks`、`GET /api/asks/detail` | `asks/asks.ts` 的 `Asks.view` 和 `Asks.transcriptOf`，`server/server.ts` 的 `askDetail`（`sessions` 用 `Sessions.get` 看会话还在不在）；会话不在了才读对话，用 `topics/topic-detail.ts` 的 `TopicDetail.readTranscript`，字段的类型是 `server/console-state.ts` 的 `ConsoleAsk` 和 `ConsoleAskDetail`。 |
| `GET /api/topics/detail` | `topics/topic-detail.ts` 的 `TopicDetail`，`sessions` 用 `Sessions.list` 按话题的标签找，找不到时才用 `TopicDetail.readTranscript` 读 `transcript`；根消息只读一次，链接、`rootPosition` 和 `rootAt` 都从它来；字段的类型是同一个文件的 `ConsoleTopicDetail`。 |
| `GET /api/schedules/detail` | `schedules/schedules.ts` 的 `Schedules.consoleDetail`，和 `/api/state` 的列表用同一份视图；运行开出的话题用 `Topics.openedByRuns` 找；字段的类型是同一个文件的 `ConsoleScheduleDetail`。 |
| `GET /api/chats` | `topics/chats.ts` 的 `Chats.takingWork`。 |
| `GET /api/graph/roots`、`GET /api/graph/tree` | `tasks/session-graph.ts` 的 `SessionGraph` 向话题、后台会话和自动化任务取事实，`tasks/graph.ts` 的 `graphRoots` 和 `graphTree` 推出上游、根和树；字段的类型是 `tasks/graph-types.ts`。 |
| `GET /api/sessions/events` | `server/server.ts` 的 `sessionEvents`：检查会话 ID 的个数和 `limit`，按 2,000,000 个字符的上限裁剪；读事件和其余参数的检查在 `sessions/sessions.ts` 的 `Sessions.events`。 |
| `POST /api/resident/notice` | `topics/api-resident.ts` 的 `ApiResident`，目标是唯一一个开启了常驻 Agent 的启用绑定（`topics/resident.ts` 的 `hasResident`），交给会话用 `ResidentSessions.notice`（`topics/resident-sessions.ts`）。 |
| `GET /api/settings`、`POST /api/settings/set`、`POST /api/settings/define` | `settings/settings.ts` 的 `Settings`，登记的检查在 `settings/definitions.ts` 的 `definitionsIn`。 |
| `GET /api/pending`、`POST /api/pending/decide` | `server/api-pending.ts` 的 `ApiPending`。列表的来源是 `tasks/owner-waits.ts` 的 `OwnerWaits`，和 `norn task waiting` 共用；`root` 来自 `SessionGraph.rootKeys`；处理按 ID 的种类交给 `Messages.decide`、`RequestCards.decide`、`Asks.decide` 或 `AgentSchedules.decide`，拒绝的种类是 `tasks/decisions.ts` 的 `Refusal`。请求的读取和回答在 `topics/session-requests.ts`，话题和后台会话共用。路由在跨站检查之前，没有密钥的请求一律得到 401。 |

设计上的几个选择，原因已经写在各节里：

- 访问密钥专用的接口不给管理台会话用，因为它们要么是程序自己的事（`/api/settings/define`），要么不经所有者确认就生效（`/api/schedules/add`），要么给出能往任务里交事件的密钥（`/api/schedules/secret`），要么返回或写入所有者聊天里的内容（助手转交、常驻通知），要么以所有者的身份处理事情（`/api/pending/decide`）。
- `/api/topics/open` 以发根消息的结果为准，而不事先查机器人能否发消息，并且在发根消息之前不写任何东西，所以失败后重试是安全的。
- 助手转交的摘要先落进话题记录再交付，Bridge 重启后不丢，并且至多交一次。

运行时以 `unconfirmed` 结束一轮时，运行记为失败，原因为「无法确认是否完成」。即使此前收到回复或任务报告，也不能据此标记完成。

运行只采用轮末确认的最终正文，进展不作为结论。正常结束却没有正文时注明「这一轮没有最终回复」，取消时注明「这一轮已取消」。原轮结束时若标记了后台工作待完成（`backgroundPending`），运行保留原轮的最终回复，并等到本次运行原有的截止时间。期限内收到续写的最终回复就采用它，续写不论接的是哪一轮都算：这个会话的 Agent 只做这一次运行，而且有人在它的终端里输入过时，herdr 会把那一轮记成续写的上一轮。到期仍没有续写结论就采用原轮的最终回复并注明「后台工作没有在期限内完成」。等待期间遇到权限请求时，先按上面「取结果和等待」里的规则拒绝：续写的那一轮因此中断的，结论取再交的那条输入那一轮的最终回复；没有中断的，照常等续写的最终回复。遇到提问、终端确认、不能拒绝的或者第 4 条权限请求，或者再交的那条输入没有得到最终回复时，立即采用原轮的最终回复，注明「后台工作停在等待操作上」。

