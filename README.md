# dsh-bws

DSH Web GUI 里的**本地加密凭证金库**：口令包裹金库密钥，密文落 SQLite，索引随 git 推到你自己的远端。

设置 → 内置插件 → **凭证金库**。

![面板](docs/img/panel-locked.png)

## 安装（DSH 用户）

前提：DSH `0.2.2` 或更高；Node `>= 24.9`（用到内置的 `node:sqlite`）。

```bash
git clone https://github.com/Mirror18/dsh-bws.git ~/src/dsh-bws
dsh plugin --profile <你的 profile> add "link:$HOME/src/dsh-bws"
# 重启 dsh web（host 侧代码要重启才生效）
systemctl --user restart dsh-web      # 或你自己的启动方式
```

刷新 Web GUI → 设置 → 内置插件 → **凭证金库** → 设主口令（会同时在本机写两个 0600 文件）。

不需要金库时：`dsh plugin --profile <profile> remove dsh-bws`。

命令行在 `~/.local/bin` 之外也能直接用：

```bash
node ~/src/dsh-bws/bin/dsh-bws.mjs --help
```

## 它解决什么

机器上原本散着多处明文：`~/.dsh/.credentials.yaml`、各项目的 `.env`、systemd unit 里的环境变量、`~/server-keys/*/secret.env`。dsh-bws 把这些收进一个金库，机器上只留密文。

- **没有云端依赖**：不联网也能解锁、取值；同步只在推送/拉取时发生。
- **没有主密码服务器**：口令只用于 `scrypt` 派生解锁密钥（KEK），不保存、不上传。（0.4 起新库用信封加密：口令派生 KEK，只包裹随机的 vaultKey；换口令不用重加密。）
- **明文只在一次调用内出现**：面板「显示值」的那次响应，或 `dsh-bws run` 注入的那次子进程环境。不写日志、不落盘、不进会话记录。

## 分层与授权

金库里的条目按**分组**分层，分组分两级：

| 层级 | 默认权限 | 用途 |
|---|---|---|
| 通用层（`shared`） | 全员可读写 | 跨项目复用：token、ssh key、pem |
| 项目层（`project`） | 仅被授权的工作区 | 某个项目自己的数据库密码、JWT、云托管密钥 |

分组由用户在面板「授权」页**自己创建**（新库是 0 组 0 条）：建组 → 迁移或新建凭证时选分组。分组与授权都保存在金库里，随 git 同步。

授权页以**工作区为主**：每个工作区一行，点分组标签切换 无 / 只读 / 读写，**一个工作区可选多个分组**；另有「全部可读写 / 清空」一键操作。新出现的工作区会带「新」标记与「未授权」提示。删除还有凭证的分组会被拒绝。

> 授权是 DSH 内部的约束，不是密码学隔离——能读金库文件的人自然能拿到全部密文（还得有口令）。真正的硬隔离要靠多把口令 + 多份金库。

## 数据放在哪

```
$DSH_HOME/dsh-bws/            # 默认 ~/.dsh/dsh-bws
├── vault.db                  # SQLite：密文 + 元数据（0600）
├── config.json               # 远端 URL（不含凭据）
└── repo/                     # git 仓库：只有密文与元数据
    ├── meta/{kdf,groups,grants,index}.json
    └── secrets/<分组>/<KEY>.enc
```

`DSH_BWS_DATA_DIR` 可以整体改目录。

密文用 AES-256-GCM，AAD 绑定「键名 + 分组 + revision」：把一条密文搬到另一条、改名或改版本都会解不开。
每次导出还会写 `meta/manifest.json`（各文件与每条密文的 SHA-256 + HMAC），拉取时先验清单再落库，
能拒绝篡改、旧快照回滚和删清单降级；新机首次拉取的清单会挂起，等用远端口令解锁时补验。
有密钥且加密格式一致时会先试算 HMAC：空库同 KDF 验过就直接接受，验不过且本地有凭证则直接拒绝。
补验失败会保持挂起并拒绝解锁，连续重试不会绕过；确认远端修复后，可在锁定状态下点「重新拉取远端清单」再解锁。
如果拉取途中被锁定（且此前没有待补验的挂起项），本次拉取会直接中止，解锁后重新拉取即可。
经典库跨机换口令后，挂起的旧机无法自动恢复，会提示清空本地金库后重新拉取（信封库不需要）。

## 同步

远端可配一个或两个（面板默认给 `origin` / `gitee` 两个名字），在「同步」页填 URL 后推送/拉取；只填一个也行。

- 推送用的是**本机已有的 git 凭据**（SSH key 或 credential helper），插件不保存任何 git token，也不碰远端账号。
- 同一台机器：面板编辑带 `ifRevision`（打开编辑框时的 revision），别人先改过就 409 提示刷新，
  不会无声覆盖；脚本/CLI 不带该字段时仍是 last-write-wins。两台机器改同一条时，拉取会报
  冲突并保留本地版本，需要人工择一。
- git 历史抹不掉：删掉的条目在旧提交里仍有密文。真正作废要**轮换**该密钥本身。

## 凭证规范 skill

插件启动时会把一份规范写到 `$DSH_HOME/skills/dsh-bws/SKILL.md`（内容变了才重写，skill provider 会热加载）。它规定了键名、备注格式（`type=/owner=/host=/consumer=/path=`）、放哪个分组、只用 `bws_run` 注入取值、新工作区如何用 `bws_grant` 接入、入库后清理明文与轮换边界——新项目照着做即可。

## 命令行

给脚本和 systemd 服务用（`bin/dsh-bws.mjs`，装了插件就是 `node_modules/.bin/dsh-bws`）：

```bash
dsh-bws list [--group <项目>] [--json]     # 键名/分组/备注，无值
dsh-bws groups                               # 分组与条数
dsh-bws has GITHUB_TOKEN                     # 存在则退出码 0
dsh-bws get GITHUB_TOKEN [--raw]             # 打印一条值
dsh-bws run --group <项目> -- ./service    # 注入环境变量后执行
dsh-bws run --file SSH_KEY -- ssh -i "$DSH_BWS_FILE_SSH_KEY" …   # 物化成 0600 临时文件
dsh-bws passwd                               # 改主口令（重新封装全部密文并写回本机钥匙与口令文件）
dsh-bws key path                             # 本机钥匙文件位置
dsh-bws key export --out <文件>              # 导出可搬运的钥匙（给另一台机器）
dsh-bws key import <文件>                    # 导入钥匙（先验能不能开库）
dsh-bws check                                # 校验本机钥匙/口令能否打开金库
```

解锁材料按优先级：`--key-file` → `~/.config/dsh-bws/key` → `--passphrase-*` → `DSH_BWS_PASSPHRASE` → TTY 提示。
数据目录：`--data-dir` → `$DSH_BWS_DATA_DIR` → `$DSH_HOME/dsh-bws` → `~/.dsh/dsh-bws`。

**钥匙落在本机**：面板里「创建金库」时会自动写两个 0600 文件——
`~/.config/dsh-bws/key`（解锁密钥，CLI 与服务优先用它，不需要口令）与
`~/.config/dsh-bws/passphrase`（口令备份）。已建过库的机器在解锁后会出现一行提示，点一下即补写。
可用 `DSH_BWS_KEY_FILE` / `DSH_BWS_PASSPHRASE_FILE` 改位置。
锁定态的口令门会多出「用本机钥匙解锁」（服务端读 key 文件，一次性解锁本进程）。

**多机（甲方案：搬钥匙，不搬仓）**：`dsh-bws key export --out <文件>` → 另一台机器
`dsh-bws key import <文件>`（导入前会先验证能不能开库，对不上 exit 3）→ 面板点「用本机钥匙解锁」。
钥匙文件就是解锁凭据（信封库存 KEK，经典库存数据密钥），等同于金库钥匙：用 scp / 密码管理器搬，
别放进仓库。信封库的 vaultKey 用 KEK 包裹后随仓库同步，所以同一口令在所有机器通用；
换口令只重新包裹 vaultKey，旧口令立即失效，其它机器解锁状态下 pull 后用新口令解锁即可。
经典库（0.4 之前建的）换口令仍会逐条重加密，多机需要重建本地金库（见 DEPLOY §6），
也可以先用 `dsh-bws upgrade-envelope` 一次性升级成信封库。

**自启动/无人在场**怎么取用（口令文件、systemd-creds、系统级 unit、ssh 隧道改法）见
[`docs/SERVICES.md`](docs/SERVICES.md)。

## 文档

- `docs/DEPLOY.md` —— 从零在新机器部署（含第二台机器的同步与换口令）。
- `docs/SERVICES.md` —— 让 systemd 服务 / 脚本在开机时取到凭证（含 ssh 隧道改法）。
- `docs/DETAIL.md` —— 面板各页做什么、密钥怎么来、安全边界。

## Agent 工具

装了插件后，会话里多三个工具（Host 侧注册，`lib/tools.js`）：

| 工具 | 做什么 | 边界 |
|---|---|---|
| `bws_list` | 列条目：键名、分组、备注、长度 | 只列调用方 workspace 有权读的分组；**不返回值** |
| `bws_run` | 把值注入环境变量，`bash -c` 执行一条命令，回 exit/stdout/stderr | 值不进参数、不进日志；被拒的键列在 `skipped`，保留键名列在 `reserved` |
| `bws_grant` | 给一个工作区授权某个项目层分组（read / write / none） | **调用方自己对该分组必须有 write** 才能改授权；通用层分组拒绝单独授权 |

权限用的是面板「授权」里那份配置：调用方 workspace 由 `exec.agent.session.header.cwd` 经 `workspaceRegistry.resolveByPath()`（async）解析，解析不到再按已注册工作区做最长路径前缀匹配（两侧都先 `realpath`，符号链接目录也能对上）。

**解析不到工作区 = 一律拒绝。** 这不是「退化成匿名身份」：一个连工作区都认不出来的会话（cwd 在沙盒外、或临时目录）拿不到任何分组——包括通用层。通用层对「所有工作区」可读写，前提是你确实是一个工作区。0.4 之前这里返回空串并放行，导致任何沙盒外的会话都能读到通用层里的全部 token。

**授权是管理员动作。** `bws_grant` 会先检查调用方对该分组的级别，不是 `write` 就拒绝（`write` 是权限上限，所以这条判断同时挡住了自我提权）。真要做授权变更，请在面板「授权」页由人操作，或在本来就有 `write` 的会话里执行。

### 锁定 = agent 闸门（0.4.2）

面板上的「锁定」不只是清空面板进程里的密钥：**锁着的时候三个 agent 工具一律被拒**——
`bws_list` 连键名都不给、`bws_run` 不注入、`bws_grant` 不能改授权。拒绝理由里会写明
「请人工在面板解锁」，模型没法自救，也不该改走 CLI。

- **只约束 agent。** CLI（`bin/dsh-bws.mjs`）和服务器上的凭证脚本用钥匙文件自行开库，
  不看这个状态，任何时候都能用。这正是两者的分工：agent 是不可控的一侧，要有人管的闸门；
  脚本是可预期的自动化，要的是稳定可用。
- **自动锁三态**：`autoLockMinutes = 0` 是**永不自动锁**（长任务、确认无影响时用），
  5/15/30/60/120 是空闲锁定，手动「锁定」随时可锁。面板「同步」页的下拉框同时提供这几种。
- **空闲计时含 agent 活动**：以前只有面板 HTTP 请求会续期，纯 agent 会话的时钟永远停在 0，
  自动锁对 agent 路径等于不存在。现在未锁的 agent 调用也续期；但**被拒的调用绝不续期**，
  否则 agent 反复撞门就能把「永不锁」自己撬开。
- 锁 → 面板解锁 → agent 自动恢复，不需要额外操作。

**刻意不提供「把值交给模型」的工具。** 明文一旦回到会话，就会永久留在会话记录里，与这个插件存在的理由冲突。要让命令用上凭证就交给 `bws_run`；需要落地到文件就在命令里重定向。

## 路由（同源，仅 loopback Host）

| 路由 | 作用 |
|---|---|
| `GET /bws/status` | initialized / locked / `lockedReason`(manual·idle·relock) / `agentAllowed` / 条数 / 远端 / 最近同步 / 空闲锁定分钟数 |
| `POST /bws/setup` | 首次建库（口令 ≥ 8；同时写 key / passphrase 文件） |
| `POST /bws/unlock` · `POST /bws/lock` | 解锁/锁定（解锁状态只在进程内；`unlock` 支持 `useKeyFile`） |
| `POST /bws/passwd` | 换主口令（`current`+`next`，或 `useKeyFile`+`next`；信封库只换包裹） |
| `POST /bws/passphrase/save` · `POST /bws/keyfile/save` | 把当前口令/钥匙保存到本机（0600） |
| `POST /bws/credential/check` | 本机保存的钥匙/口令是否还能开库 |
| `POST /bws/upgrade-envelope` | 把经典库一次性升级为信封加密（需要当前口令） |
| `GET /bws/vault` · `GET /bws/groups` | 元数据索引（**无值**） |
| `POST /bws/groups/save` | 保存分组层级与授权 |
| `POST /bws/secret/<KEY>/reveal` | 取一次明文（未解锁 423） |
| `POST /bws/secrets` · `POST /bws/secret/<KEY>` · `POST /bws/secret/<KEY>/delete` | 新建/修改/删除 |
| `POST /bws/run` | 注入环境变量执行命令，返回 exit/stdout/stderr（**面板速查入口，同机信任边界内**；可传 `timeoutMs` 1s–120s，见下） |
| `POST /bws/sync` · `POST /bws/remotes/save` | 推送/拉取、保存远端 |
| `POST /bws/import-bws` | 从 Bitwarden Secrets Manager 一次性迁移 |
| `POST /bws/config/save` | 面板设置（`autoLockMinutes` 0–240，**0=永不自动锁**；非法值回落 15） |

空闲超过 `autoLockMinutes`（默认 15 分钟，可在面板「同步」页改；0 = 永不自动锁）没有活动时，服务端会自动 `lock()`。活动 = **非状态轮询**的 `/bws/*` 请求 + 未锁状态下成功的 agent 工具调用；面板每 30 秒的 `GET /bws/status` 不算，CLI 不经过 HTTP 所以也不参与。计时基准取「解锁时刻」与「最后一次活动」中的较晚者，`0` 时整段计时直接关闭。锁定后 agent 工具全部被拒、面板路由返回 423，解锁后恢复。

写操作要求 `x-dsh-bws: 1` 头 + `application/json`（浏览器会先发 CORS 预检，跨站页面伪造不了）。宿主路由不在 `/api` 的 cookie 认证之后，所以还要求 Host 头是 loopback。

**`POST /bws/run` 是给人在面板上用的速查入口，不是安全控制点。**

它要求 loopback + 解锁态 + `x-dsh-bws` 头，天然只在「本人已经坐在本机、刚刚解开库」的场合可用。
同一台机器上的提权本来就不在威胁模型里——能改 `vault.db`、能读进程内存的人早就不需要走这条路了。
所以这条路由**不做工作区授权矩阵判定**（HTTP 请求没有会话身份，硬套只会制造假安全）：授权矩阵约束的是
Agent 会话，对应 `bws_run` 工具。保留它是因为勾选几个键、跑一条命令看返回值，在面板上确实比让模型代劳方便。

真正要在意的是**环境污染**，这也是本插件断言最重的地方：

- 键名污染：`PATH` / `LD_PRELOAD` / `NODE_OPTIONS` 这类名字写都写不进去（`lib/envkeys.js`）。
- 体积污染：合并后的环境（含继承来的变量）在 spawn 前就体检，超限明确说清是凭证大还是环境脏。
- 残留污染：子进程自成进程组，超时整组收掉；`--file` 每轮启动先清场。
- 凭据外溢：远端 URL 里的 token 摘掉再落盘。

换句话说，`/bws/run` 不设防的是「谁能调用」，设防的是「调用之后把什么留在机器上」。

## 边界

- **argv 会进进程表**：`dsh-bws run` 的命令行本身对同机其他用户可见；值只走环境变量，所以别在命令行里 `echo $SECRET`。
- **注入环境有体积上限**：单个环境变量上限 128KB（Linux `MAX_ARG_STRLEN`），总量也有限制。预检查的是**合并后的环境**（当前进程 + 注入值）——继承环境里已经有一个超大变量时，任何子进程都起不来，`bws_run` 会明确告诉你问题出在环境而不是凭证。PEM 证书链、大型 JSON 这类大对象不要当环境变量注入，请改用 `--file` 落成 0600 文件后用路径引用。面板 `/bws/run` 同样返回 413。
- **请求体上限 8MB**：超过返回 413（不是 400），且服务端会把剩余请求体读完再响应，不会影响同一条 keep-alive 连接上的后续请求。
- **键名不能用系统变量**：`PATH` / `LD_PRELOAD` / `NODE_OPTIONS` / `BASH_ENV` 这类名字在写入时就会被拒绝（见 `lib/envkeys.js`）。它们被注入会改掉子进程的加载行为，把命令环境整个毁掉。
- **超时会收掉整棵进程树**：`bws_run`、面板「试运行」与 `dsh-bws run` 都先试进程组（快且准），拿不到独立进程组时退化成按 `ps --ppid` 递归清理——容器/PID 命名空间里 `detached` 未必真能建出独立进程组，那时只靠进程组会留下带凭证的孙进程。超时值：`bws_run` 与面板都接受 1s–120s，默认 30s。
- **`run --file` 的明文清理**：正常情况下命令退出即删。进程被 `SIGKILL`/OOM 打断时清不掉，所以每次启动会先清空自己的 runtime 目录（`$XDG_RUNTIME_DIR/dsh-bws`）再物化本轮文件。
- **远端 URL 不含凭据**：`https://user:token@host/...` 这种写法会被自动剥离 userinfo 再保存，`config.json` 与 `<repo>/.git/config` 里都不会留明文 token。认证请用本机 git 凭据（`gh auth setup-git` / credential helper / SSH key）。旧配置里的凭据会在启动时迁移掉。
- **解锁状态在进程里**：dsh-web 重启后要重新解锁；依赖它的服务需要在解锁后再启动。
- **口令丢了就没了**：没有找回通道。换口令用面板「同步 → 主口令」或 `dsh-bws passwd`：信封库只重新包裹 vaultKey（不重加密），经典库会逐条重加密。两者都不需要重建金库；经典库的多机换口令仍需按 DEPLOY §6 重建各机本地库。
- 不提供 TOTP、浏览器自动填充——那是个人保险库（`bw`）的事，本插件管的是机器上服务的凭证。

## 开发

无构建步骤：Host 是 ESM（`index.js` + `lib/`），客户端是手写的 `window.__ModuleLoader__` 模块（`client.js`）。

```bash
node --test test/*.test.js   # e2e：单机 / 工具 / CLI / 双机同步 / 空闲锁定
```

装法（开发时用链接）：

```bash
plugin_manager install_bundle target=link:/path/to/dsh-bws
systemctl --user restart dsh-web
```
