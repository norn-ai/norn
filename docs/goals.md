# 跨话题的任务和 norn goal

一件事可以在几个群、几个话题里做，一个话题也可以先后做几件事。每件事用一条任务记录写清目标、现状、待办和相关链接。所有者在[接口](api.md#跨话题的任务)看到所有任务，Agent 用 `norn goal` 维护记录。命令的全部选项和出错时的处理见 `norn goal --help`。

## 在话题里做事

先运行 `norn goal`。没有相应的任务时，建一条并把当前话题加进去。已有几条时，修改前用 `--id` 指定其中一条。名称最多 16 字，目标最多 500 字，现状和每条待办各用一句话，最多 200 字。

```sh
norn goal new --name 导出报表 --goal '交付能按月导出报表的版本'
norn goal head --text '评审通过，等所有者确认默认格式'
norn goal todo --who owner --text '按月导出的报表默认用哪种格式？' --option '用 CSV' --option '用 Excel'
norn goal done --todo <待办ID> --answer '用 CSV'
norn goal link --title 使用说明 --url https://example.org/reports
norn goal end --achieved --reason '新版已上线，使用说明已交付'
```

待办写清归谁。所有者用 `owner`，Agent 用 `agent`，其他人写姓名。还不知道归谁时，用 `owner` 请所有者决定谁来做，不写「未定」。每个问题单独记，所有者回答了或不再需要处理时完成它。结束整个任务用 `end`，交付用 `--achieved`，放弃用 `--dropped`，都写 `--reason`。再加一条新待办会重新打开任务。

[话题的任务](tasks.md)仍由 `norn task` 管理。`norn task end` 成功时，所属任务和没完成的待办随命令结果一起给 Agent。它不会结束跨话题的任务。这里的 `link` 只记录链接，要接收外部事件仍用 `norn task ref`。

## 归属和权限

- 话题里的 Agent 可以建任务、读写所属任务。后台的 `ask` 和 `delegate` 一直追溯到最初发起请求的话题，沿用它的归属，待办的提问地点也在这里。后台会话没有独立的话题。
- `norn task open` 和带 `--chat` 的 `ask` 开出新话题时，派出方话题恰好有一个未结束的任务才自动加入。常驻 Agent 派出的话题不自动加入。
- 只有所有者单聊里的话题（包括常驻 Agent）和绑定到所有者单聊的自动化任务的独立运行可以整理。单聊话题的回复还会交给群里其他 Agent 时也不能整理。后台会话只操作发起话题所属的任务。群里的 Agent 不会从错误里获知别的任务。
- 这一轮正在替群成员做事时，能新建、改现状、加待办，不能结束任务、完成所有者的待办或整理。判断沿用 `Topics.actingMember`，见[成员让 Agent 做的事](topics.md#成员让-agent-做的事)。

## 整理任务

`norn goal list` 列出未结束的任务，`--all` 加上最近 7 天结束的。整理时可用 `--id` 操作任一任务。用 `norn goal topics --since 2026-01-01T00:00:00Z` 查之后有变化的话题，按最近活动时间从新到旧，每页默认 20 条，最多 50 条。用相同的时间和 `--limit`，按返回的 `--offset` 继续。每个话题附所在聊天、所属任务和最多 6 条近期消息，每条取前 2000 个字符。只读本地任务日志里能认出的所有者消息和 Agent 回复。

| 操作 | 用途 |
| --- | --- |
| `join --topic <话题ID> --id <任务ID>` | 把话题加入任务 |
| `todo --id <任务ID> --topic <话题ID> --who owner --text <问题>` | 补记问题并保留原提问地点，话题要先属于该任务 |
| `leave --topic <话题ID> --id <任务ID>` | 解除关联 |
| `rename --id <任务ID> --name <名称>` | 修改短名称 |
| `merge --id <任务ID> --into <目标任务ID>` | 保留目标任务的名称、目标和现状，合入话题、待办和链接，旧 ID 仍有效 |

所有者通过接口移走话题后，Agent 无法再把它加回该任务。合并时两边的移除记录都保留。所有者可以通过接口加回。话题被清理后，读取时跳过它，任务和待办保留。

## 分段和存储

按表中顺序取第一条符合的规则。只有未完成的待办参与判断。网页接口还把相关的待处理项临时算作所有者待办。

| 条件 | 分段 |
| --- | --- |
| 已交付或已放弃 | `done` |
| 有所有者待办 | `waiting_owner` |
| 有其他人的待办，即使 Agent 也有待办 | `waiting_other` |
| 只有 Agent 的待办或没有待办 | `in_progress` |

`goals/store.ts` 打开 `tasks.db` 时自行创建 `goals`、`goal_todos`、`goal_places`、`goal_links` 和 `goal_history`。旧库不需要转换，旧版不使用这些表。每次修改在一个 SQLite 写事务内按条更新，同时记下时间、所有者或会话 ID、改了哪一项和改前改后的值。没有变化不写历史。同一话题以相同名称和目标重试建任务，返回原任务。同一任务里提问话题、负责人和文字都相同的待办只记一次，重复完成保留第一次回答。

`server/server.ts` 把 `AgentGoals` 注册到 `Commands`，把话题创建和结束报告的钩子交给 `AgentTasks`。会话层和任务核心不处理这些关联。命令经本机客户端的 `/goals/<操作>` 转发，协议从 23 升到 24。
