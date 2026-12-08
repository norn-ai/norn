# 发布和更新

推到 `main` 的每个提交都会被 GitHub Actions 打包成一个发布版。每台机器按同一种布局安装发布版，由一个不随发布版变化的启动器运行；新发布版没能正常运行起来时，启动器自己让机器回到之前的发布版。这份文档写发布版是什么、机器上的安装布局、启动器怎样运行和回退，以及准备一个发布版的步骤。第一次怎样把一台机器装成这种布局，见 [部署和配置](setup.md)。

## 发布版

一个发布版就是 `main` 的一个提交，用提交哈希的前 12 位十六进制数字标识，例如 `0f9e8d7c6b5a`，下面叫它的 ID。工作流 `.github/workflows/release.yml` 在每次推到 `main` 时运行：先 `npm ci` 和 `npm test`，通过后用 `releases/pack.ts` 打包，再建一个名为 `norn-<ID>` 的 GitHub release，附上两个文件：

| 文件 | 内容 |
| --- | --- |
| `norn-<ID>.tar.gz` | 安装包，解开后就是一个可以直接运行的目录 |
| `norn-<ID>.tar.gz.sha256` | 安装包的 SHA-256，格式和 `sha256sum` 的输出相同 |

安装包里有：

- 这个提交的全部文件（`git archive`，所以检出目录里提交之外的东西不会混进去）；
- 构建好的管理台 `web/dist`；
- 生产依赖的 `node_modules`（`npm ci --omit=dev --ignore-scripts`）；
- `release.json`，写着发布版的 ID 和完整的提交哈希：`{"release": "<ID>", "commit": "<提交哈希>"}`。

生产依赖全部是纯 JavaScript，和平台无关：`ws` 的两个可选原生扩展（`bufferutil`、`utf-8-validate`）不会被安装，`ws` 没有它们也照常工作；唯一带安装脚本的 `protobufjs`（`@larksuite/channel` 的依赖）的脚本只打印版本提示，所以打包时关掉安装脚本。这样任何一台机器更新时都不需要访问 npm 仓库，也不需要构建。安装包压缩后约 8 MB，其中依赖约 7 MB。

工作流只需要往仓库写 release 和 tag 的权限（`permissions: contents: write`），用的是 Actions 自带的 `GITHUB_TOKEN`。

## 安装布局

每台机器把 norn 装在 `~/apps/norn`（下面叫安装目录）：

```
~/apps/norn/
  launcher.mts                  启动器，安装时放一次，之后不随发布版变化
  versions/<ID>/                每个发布版一个目录，内容就是解开的安装包
  current -> versions/<ID>      指向正在运行的发布版的相对链接
  assets/norn-<ID>.tar.gz       准备过的发布版的安装包，和 .sha256 放在一起
  update/                       启动器和发布版之间交接用的小文件，见下面「启动器」
  state/                        控制面的状态目录，只在控制面所在的机器上有
```

正在运行的代码所在目录是某个安装目录的 `versions/<ID>`，而且里面的 `release.json` 写的正是这个 ID 时，才算「按发布版安装」（`releases/release.ts` 的 `installation`）。从仓库检出直接运行的控制面和客户端（开发时、测试里）不算，它们从不自己更新。

按发布版安装的控制面，状态目录默认是安装目录下的 `state/`，不在任何一个发布版的目录里，所以换发布版不会动它；`BRIDGE_STATE` 仍然可以另外指定。客户端的配置文件和本机 socket 本来就在代码目录之外（`~/.config/herdr-bridge/client.json`、`~/.local/state/herdr-bridge/client.sock`），位置不变。

## 启动器

控制面和客户端的服务都不直接运行某个发布版，而是运行启动器：`node ~/apps/norn/launcher.mts server`（控制面）或 `... client`（客户端）。启动器每次启动时读 `current`，运行那个发布版里对应的入口（`bin/bridge-server.ts` 或 `bin/bridge-client.ts`），把收到的 `SIGTERM`、`SIGINT`、`SIGHUP` 转给它，它退出时启动器以同样的退出码退出，由 systemd 或 launchd 再启动（服务配置成任何退出之后都重新启动，见 [部署和配置](setup.md)）。

一个发布版切换到另一个发布版时，先在 `update/trial-<角色>.json` 里写下 `{"release": <新的>, "previous": <自己>}`，再把 `current` 换成新的（换链接用改名完成，服务任何时候启动都能读到一个完整的 `current`），然后退出。启动器下次启动时看到这个「试运行」记录，就在运行新发布版的同时盯着它：

- 新发布版在 3 分钟内报告「起来了」，并且之后又运行了 30 秒，试运行通过，记录删掉。客户端在握手成功后报告，控制面在开始监听端口后报告：启动器在环境变量 `NORN_UP_FILE` 里给出一个文件路径，入口把自己的 ID 写进这个文件就算报告。启动器每次启动前先删掉这个文件，所以上一次留下的不算。
- 新发布版在通过之前退出，或者 3 分钟内没有报告（启动器先发 `SIGTERM`，5 秒后还在就 `SIGKILL`），试运行失败：启动器把 `current` 换回 `previous`，把新发布版记进 `update/failed-<角色>.json`（每个角色最多记 20 个，最新的在最后），删掉试运行记录，以退出码 1 退出，服务再启动时运行的就是原来的发布版。客户端以后不会再自动切换到记在这里的发布版，只在控制面换成另一个发布版时才再切换。
- 新发布版在试运行期间自己又开始了一次切换（试运行记录换成了别的发布版），或者服务正在被停止，都不算失败；被停止打断的试运行在下次启动时继续。

控制面所在的机器上，控制面和客户端共用一个 `current`，各自有自己的试运行和失败记录。

启动器只用 Node.js 自带的模块，不引用任何发布版里的文件。发布版写的试运行记录、读的失败记录，用的是自己那份 `releases/launcher.mts` 里的函数，和机器上装着的启动器是同一份代码，所以这个文件必须保持不变：测试固定了它的 SHA-256，改动它就意味着要在每台机器上手动换掉启动器。

## 准备一个发布版

机器准备一个发布版（`releases/release.ts` 的 `stage`）的步骤：

1. 已经准备过（`versions/<ID>/release.json` 写的是这个 ID，`assets/` 里有它的安装包，记下的 SHA-256 一致）就直接用。
2. 下载安装包到 `assets/` 下的临时文件，算 SHA-256，和预期的不一致就删掉并报错。控制面从 GitHub 下载，客户端从控制面下载。
3. 解开到 `versions/` 下的一个临时目录，确认 `release.json` 写的是这个 ID，再整个改名成 `versions/<ID>`，所以 `versions/<ID>` 不会是半个发布版。任何一步失败，临时文件和目录都会删掉。
4. 检查它能在这台机器上加载（`check`）：用这台机器的 Node.js 运行 `node versions/<ID>/bin/bridge-<角色>.ts --check`。`--check` 让入口加载它运行时要用的全部模块后立即以 0 退出：客户端不读配置、不连接控制面；控制面在读环境变量、碰状态目录和监听端口之前退出。加载失败（语法、缺依赖、这台机器的 Node.js 太旧）时报错，带上入口在标准错误里写的最后一段。

每次准备之后清理 `versions/` 和 `assets/`：保留 `current` 指向的、试运行记录里的两个，以及除此之外最近准备的 4 个，其余连同安装包删掉；准备中断留下的临时文件和目录一小时后删掉。
