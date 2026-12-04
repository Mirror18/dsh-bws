# 更新记录

## 0.4.3 (2026-12-01)

首次公开发布准备：可发布到 npm，并可被 DSH 插件市场发现。

### 变更

- `package.json` 补 `engines.dsh: ">=0.2.2-rc.5"`。此前只有 `engines.node`，没有任何
  DSH 版本兼容声明，`plugin_manager` 安装与升级时无法拦截不兼容的大版本。注意：DSH 的
  engine 键**必须**叫 `dsh`，叫 `engines['dsh-plugin']` 会被校验器直接忽略。
- 发布包补入 `CHANGELOG.md`；`.gitignore` 忽略 `*.tgz`。
- `locale/zh.json`、`locale/en.json` 的 `meta.title` / `meta.description` 更新为当前插件
  的真实定位。原文案停留在早期「Bitwarden Secrets 只读查看器」阶段，与实际功能不符
  （面板早已是自建本地加密金库，`bws` 只用于一次性迁移的导入）。

## 0.4.2 (2026-12-01)

把「锁定」变成 agent 侧真正的闸门，同时让自动锁第一次真正生效。

### 行为变更

- **锁 = agent 一律不能用**：`bws_list` / `bws_run` / `bws_grant` 走统一的 `agentGate`，
  锁着一律拒绝（连分组与键名都不列、授权也不能改）。拒绝文案写明「人工在面板解锁」，
  并显式告知不要改走 CLI。CLI 与服务器脚本**不受影响**（它们用钥匙文件自行开库）。
- **空闲自动锁修好了**：以前 `tickAutoLock` 在 `lastActivityAt === 0` 时直接 return，
  而只有非 status 的 HTTP 请求才会登记活动——纯 agent 会话永远不锁，等于自动锁对 agent
  路径不存在。现在解锁即记录 `sessionStartedAt`，未锁的 agent 调用也会续期。
- **锁定时 agent 的调用不续期**：否则 agent 反复撞门就能把「永不锁」自己撬开。
- **`autoLockMinutes = 0` 明确为「永不自动锁」**；非法值（负数/非数字）回落 15，
  不会因为一个坏配置悄悄关掉闸门。面板下拉框改为「5/15/30/60/120 分钟 / 永不自动锁」。
- `GET /bws/status` 新增 `lockedReason`（manual / idle / relock）与 `agentAllowed`；
  面板显示当前锁定原因，拒绝文案据此区分「你锁的」和「超时锁的」。
- 面板解锁后 agent 自动恢复，不需要额外确认。

### 测试

新增 `test/agentgate.test.js` 7 条（锁定全拒 / 空闲自动锁 / 永不锁 / 被拒不续期 /
纯 agent 会话也会锁 / CLI 不受影响 / 坏配置回落）。全量 67 个用例通过。
`test/e2e.test.js` 的空闲锁定用例按新语义（解锁即重置时钟）更新。


## 0.4.1 (2026-11-28)

沙盒「新机器首次使用」体验的整改：4 个 P0 全部修掉（两个直接击穿「项目层只给被授权
工作区」的承诺），另外 10 条 P1/P2 一并处理。测试 29 → 55 个，全部通过；黑盒复核脚本
`.sandbox/sim/verify-all.mjs` 11 项 PASS。

### 安全（授权模型）

- **`bws_grant` 不再允许自我提权**：改授权要求调用方自己对目标分组有 `write`。
  0.4.0 之前它完全不校验调用方，任何会话都能把自己挂到项目层分组上、再用 `bws_run`
  读明文——授权这项「人的决策」被交给了被授权方。`write` 是权限上限，所以这条判断
  天然挡住提权（`none`/`read` 连门都进不去）。文档与 skill 里「新工作区用 bws_grant
  接入」的说法同步改成「这一步是人的动作」。
- **解析不到工作区 = 一律拒绝**：`workspaceOf()` 改为返回 `null`，`canAccess()` 对空身份
  直接 false。0.4.0 之前空串会退化成「匿名身份」，而通用层默认全员可读写，于是任何
  cwd 在沙盒外的会话都能读到通用层里的全部 token / SSH key。
- **`POST /bws/run` 的定位说清楚了**：这条面板路由不做工作区授权判定，因为它服务的是
  「本人已坐在本机并已解锁」的人（loopback + 解锁态 + 自定义头），同机提权不在威胁模型内。
  行为不变，README 路由表与「Agent 工具」一节改为按「同机信任边界内的便利入口」表述，
  并把防护重点明确指向**环境污染**（键名、体积、进程残留、凭据外溢），而不是调用者身份。

### 修复

- **`bws_grant` 传工作区路径直接 500**：`index.js` 用了未导入的 `path` 命名空间
  （文件头只导入了 `{ dirname, join, resolve }`）。改为 `resolve(input)`。自带测试只覆盖
  id 分支，所以一直没发现。
- **带凭据的远端 URL 落盘明文**：`https://user:token@host/...` 以前会原样写进 `config.json`
  与 `<repo>/.git/config`，与 README「远端 URL 不含凭据」「插件不保存任何 git token」矛盾。
  现在保存时剥离 userinfo（`lib/sync.js:sanitizeRemoteUrl`），并在启动时迁移旧配置与旧的
  git remote URL。
- **128KB 以上的凭证让 `bws_run` 抛裸 `spawn E2BIG`**：新增 `lib/exec.js` 做注入前的体积
  预检（单条 128KB / 总量 1MB）。超限返回可读中文错误并列出是哪几条、多大；面板 `/bws/run`
  返回 413。因为默认注入全部，以前库里只要有一条超大 PEM，之后所有 `bws_run` 都会失败。
- **超时只杀顶层 bash**：`execWithEnv` 与 CLI `run` 都改成 `detached` + 对**进程组**发信号
  （SIGTERM，2 秒后补 SIGKILL）。命令自己 fork 的后台进程不会带着注入的凭证继续跑。
- **系统环境变量被当成凭证键名**：`PATH` / `LD_PRELOAD` / `NODE_OPTIONS` / `BASH_ENV` 等现在
  写入即拒绝（`lib/envkeys.js`），注入侧也会再过滤一次。以前它们能通过键名校验，默认全量
  注入后把子进程的加载行为改掉，命令以 `exitCode 1` + 空输出失败且没有可读原因。
- **第二台机器拉取后口令文件是占位口令**：采纳远端 KDF 并 relock 时，删掉已经不可能正确的
  口令文件（留着只会让 systemd/CLI 反复「口令不正确」）；用口令解锁成功时把该口令补写回本机。
- **CLI `--help` / `-h` 退出码 2**：`--help` 被当成命令名，走「未知命令」分支并把用法打到
  stderr，`set -e` 脚本探测 CLI 可用性会误判失败。现在 `--help` / `-h` / `help` 都是 0 且走 stdout。
- **CLI `run --file` 的 SIGKILL 残留明文**：`exit` 钩子覆盖不到 SIGKILL。改为每轮启动先清空
  自己的 runtime 目录（`$XDG_RUNTIME_DIR/dsh-bws`）再物化本轮文件。
- **CLI 在超大无关环境变量下同步抛 `E2BIG`**：`run` 现在也做体积预检；`spawn` 的同步
  throw 统一经 `describeSpawnError` 翻成人话。
- **金库目录权限**：`ensureDir` 对已存在目录也显式 `chmod 0700`（`mkdir` 的 mode 对已存在
  目录不生效；目录可列会泄露「有哪些键、属于哪个项目」）。
- **reveal 响应补 `pragma: no-cache`**：与已有的 `cache-control: no-store` 一起覆盖老代理。

### 测试

- 新增 `test/fixes.test.js`（23 个用例），按报告编号覆盖上述每一条：体积预检边界、
  进程组清理、URL 清洗（含 SSH/本地路径的负例）、保留键名、自我提权拒绝、匿名会话拒绝、
  二机口令文件生命周期、`--help` 退出码、陈旧明文清理、目录权限、响应头。
- `test/e2e.test.js` 的授权用例从「允许自我提权」改写为新语义：拒绝自授权 → 面板授权后可用
  → 有 `write` 才能授给别人 → `read` 不能改授权。29 → 52 个用例全绿。

### 0.4.1 复查补修（用最新代码重跑沙盒时新发现）

- **体积预检只看注入值，漏掉继承环境**：`spawn` 传的是 `...process.env` + 注入值的合并结果，
  所以继承环境里已经有一个 128KB 变量时，哪怕凭证很小，spawn 照样 E2BIG。
  `checkEnvBudget` 现在默认合并 `process.env` 检查，并区分两种措辞（「凭证太大」vs
  「当前进程环境里已有超大变量」），提示的处置方式也不同。
  原来那条 P2-13 测试是空测（只在正常环境跑了一次 `list`），已换成三条真实用例：
  合并环境检出、`runDetached` 返回可读错误、面板 413。
- **请求体超限会破坏 keep-alive 连接**：`readJsonBody` 超限直接 `throw`，未读的 body 留在
  socket 里，连接复用后下一个请求从残留字节开始解析 → 偶发 `ECONNRESET`。
  现在超限时先把剩余 body **drain 掉**再抛 `BodyTooLargeError`，路由层映射成 413
  （而不是笼统的 400）。新增 keep-alive 复用回归用例（同一连接连发两次）。
- 沙盒驱动脚本同步修正：`drive2` 的 200KB 用例建完即删（避免掩盖后续边界用例）；
  `drive4`/`drive5` 不再用「driver 自己 spawn 大环境」的伪测法，改为直接验证预检函数；
  `drive.mjs` 的 SIGKILL 检查改为验证「下一轮启动清场」（SIGKILL 当场清理内核层面做不到）。
- **面板「试运行」的超时被硬编码成 120 秒**：`POST /bws/run` 以前写死 `timeoutMs: 120000`，
  请求里传的一律被忽略——面板上跑一条卡住的命令只能干等两分钟。现在接受 `timeoutMs`
  （1s–120s，默认 30s，与 `bws_run` 同区间），并在响应里回显生效值。
  沙盒实测同一场景从 120822ms 降到 2009ms，且无残留进程。
- **`shell: false` 那条路径从没被测过，且有三处问题**：①按空格切分参数，`sh -c 'echo "a b"'`
  会被切坏（引号散架）；②`execFile` 的 `timeout` 只打直接子进程，`SIGKILL` 还排在
  `timeoutMs + 2000` 之后再补，中间两秒孙进程带着凭证照跑；③命令正常退出后那个定时器
  照样会触发，对**已回收的 pid** 发一次 `kill(-pid)`，pid 被复用就会误伤无关进程。
  现在统一交给自己的定时器：`sh -c` 做词法解析、超时 SIGTERM 后 2 秒补 SIGKILL、
  按时清理定时器。新增两条用例（超时清树、正常退出不被误杀）。
- **进程组在容器里可能根本不存在**：`detached: true` 在 PID 命名空间里未必真的建出独立
  进程组（沙盒实测 pgid 仍与父进程相同），`kill(-pid)` 直接 `ESRCH`，孙进程永远收不掉，
  `close` 事件也等不来——整条路由挂死。`runDetached` 与 `runExecFile` 现在都在进程组失败后
  退化成「`ps --ppid` 递归清树」。
- **超时定时器不能 `unref()`**：命令只剩后台子进程占着 stdio 时，事件循环里没有别的 ref，
  定时器一 unref，超时永远不触发。已在两条执行路径里去掉。

### 多工作区日常使用复查（沙盒第十一轮）

按「一台机器上四个项目并行、各自有 Agent 会话」的日常姿势跑了一遍（`drive11.mjs`）：
隔离、最长前缀、嵌套工作区、跨工作区授权、锁定一致性都正常；顺手修掉三处日常最容易踩的：

- **并发改同一条凭证会无声丢更新**：两个会话（或两个面板标签）同时保存同一条时，
  后写的覆盖先写的，两边都看到 200。面板编辑现在带上「打开编辑框时的 revision」，
  别人先改过就 409 并提示刷新（`ifRevision`）；脚本/CLI 不带该字段，仍是 last-write-wins。
  沙盒复现：`[200,200]` 只留最后一次的值 → 现在第二个写入明确 409。
- **并发落库会撞 git ref lock**：两个工作区同时保存时，`git commit` 抢
  `.git/refs/heads/<branch>.lock`，面板冒一条 `cannot lock ref 'HEAD': … but expected …`。
  数据本身安全（先写 sqlite），但很吓人，且后一次提交可能把前一次导出的快照一起吞掉。
  现在 `commitChange` / `syncPush` / 拉取都排进同一条 promise 队列（`serializeRepoWork`）。
- **符号链接目录里的会话认不出工作区**：`/home/me/proj -> /mnt/data/proj` 这种日常布局，
  以前纯字符串前缀比较，cwd 用链接路径、注册表存真实路径（或反之）就解析不到身份，
  而「解析不到 = 一律拒绝」，用户会看到莫名的「无法确定当前会话的工作区」。
  `workspaceOf` 现在先 `realpath` 再比较，两条路径任一方向都能对上；目录被删时退回原值，
  仍按注册路径认身份。

### 已知边界（未改）

- `bws_run` 命令自身的 stdout 仍会回到会话：这是工具语义，不是缺陷。别让命令把值打印出来。
- `--file` 在 SIGKILL 下无法当场清理（进程没机会跑钩子），只能靠下一轮启动清场。
- `POST /bws/run` 不做工作区授权判定，这是**有意的**：它服务「本人已坐在本机并已解锁」的场景
  （loopback + 解锁态 + 自定义头），同机提权不在威胁模型内。它设防的是**环境污染**——
  保留键名写入即拒、合并环境超限即拒、超时清整棵树、`--file` 每轮先清场、远端 URL 摘掉凭据。

## 0.4.0 (2026-11-25)

远端完整性与密钥生命周期（评审 P0-2 / P0-1）。测试从 5 个端到端用例扩到 29 个
（新增清单/AAD/信封/升级/CLI 升级/导入回滚/清单 fail-closed 与恢复/空库首拉/seq 污染等）。

- **密文 v2（AAD）**：GCM AAD 绑定「键名 + 分组 + revision」，把密文换名、换组或伪造 revision
  都会认证失败；v1 旧密文继续可解，解锁时懒迁移，不阻塞使用。
- **仓库完整性清单**：导出写 `meta/manifest.json`（kdf/groups/grants/index 与每条 live 密文的
  SHA-256 + vaultKey 派生的 HMAC）；拉取先验清单再改本地库。篡改、删清单降级、旧快照回滚
  都会被拒绝；新机首次拉取验不了 HMAC 时清单挂起，解锁后用 vaultKey 补验，失败即锁定并报告。
  校验失败会保留挂起状态（fail closed），连续重试不会绕过；锁定状态下重新拉取只刷新挂起清单
  （`manifestOnly`，不采纳 kdf/分组/凭证），避免整仓替换在验 HMAC 前劫持本机密钥。
  首次导入整段放在 SQLite 事务里，重复 id/授权等中途失败不会留下「半套远端数据」。
  新机首拉时数据虽先落库，但只是「挂起」；解锁补验通过后会按已验签清单强制重放一遍，
  清掉首次导入可能写入的篡改行（note、tombstone、grants 等）。重放只针对首次拉取的挂起，
  没有既有挂起项的「拉取途中被锁定」会直接中止，不会在解锁时删掉本地未推送内容。
  有密钥且格式一致时先尝试 HMAC：空库同 KDF 若验过就直接接受，不留下可读的未验签数据；
  验不过且本地有任何状态（凭证/分组/授权）就拒绝，不再只看凭证条数。
  未验签的 seq 只记在 `pendingSeq`，不推进回滚锚点；已验签后把 `repoSeq` 纠正为真实 seq，
  修复旧版本可能留下的 seq 污染。旧版本没有 `pendingMode` 的挂起按首次拉取处理并补重放；
  `pendingManifest/Seq/Repo/Mode` 的读取与清理放在同一事务里。恢复模式验签不会把可信锚点
  降到旧清单的 seq。经典库跨机换口令导致挂起无法自动恢复时，会明确提示「清空本地金库后重新
  拉取」，而不是笼统的校验失败。
- **信封加密（新库默认）**：随机 vaultKey 加密数据，口令只派生 KEK 包裹 vaultKey
  （`meta.kdfFormat='envelope'` + `vaultKeyWrapped`）。换口令只换包裹，`rotate` 返回 0，
  密文逐字节不变；新机器拉取后锁定、用同一口令解锁即可，不再需要重建。
- **显式升级**：新增 `POST /bws/upgrade-envelope {passphrase}` 与 `dsh-bws upgrade-envelope`，
  把经典库一次性重加密成信封库并更新本机钥匙文件；升级后其它机器需清空本地库重新拉取一次。
  经典库路径保持兼容，`rotate` 仍逐条重加密。
- **多机换口令闭环**：信封库 B 机解锁状态下 pull → 采纳远端 kdf/包裹并 relock → 新口令解锁，
  数据与清单都验证通过；`relock` 不再依赖 `saltAdopted`。密码文件与钥匙文件都改为写
  `credentialSnapshot()`（信封库为 KEK）；经典库 `rotate` 也同步更新内存凭据，
  不会再把旧钥写成钥匙文件。空库加入经典仓库时清掉 `blobFormat='2'`，让 v1 密文能继续迁移。
- **文档**：README/DETAIL/DEPLOY 说明信封加密、清单、升级路径与多机换口令差异；补
  `upgrade-envelope` 路由与 CLI 用法。


## 0.3.1 (2026-11-24)

整条业务线的闭环修复，所有改动都有 `test/e2e.test.js` 覆盖（5 个端到端用例）。

- **删除后可重建**：新建只拦同名「活」条目；已软删的同名键会复活并 `revision+1`，
  不再返回「键名已存在」。
- **自动锁定真的生效**：状态轮询不计入活动（否则面板每 30 秒探测会永远续期）；
  读写请求仍会续期，并导出 `__testing.tickAutoLock` 便于测试。
- **写操作不再「落库成功但返回 400」**：`commitChange()` 统一 export+commit，
  提交失败只回 `warning`，面板照实展示；`setup` / 换口令 / 增删改 / 分组授权 / 迁移都走它。
- **`lastSync` 持久化**：推送与拉取后写入 `config.json`，重启不再丢失。
- **新机首次拉取可用**：本地没有任何凭证时，接受「无共同历史」的远端并 `reset --hard`；
  采纳远端盐的同时替换 verifier（此前会因旧锚校验新钥而永远 401）；远端没有 verifier
  时清空本地旧锚，退回密文探测。本地已有凭证时仍拒绝，避免两个独立金库互相覆盖。
  拉取合并后 `importFrom` 失败（典型：另一端刚换口令）会把仓库回滚到拉取前，
  不会留下「新仓库 + 旧数据库」的半截状态，也不会让下一次 push 把远端新盐覆盖回旧版。
- **分组/授权多机同步**：新增 `meta/groups.meta.json`、`meta/grants.meta.json`（revision+updatedAt），
  按 LWW 采纳远端变更；旧仓库没有 meta 文件时保持兼容。凭证 LWW 也改为
  「revision 大者胜，相同 revision 比 updatedAt」；导入的凭证引用了本地没有的分组时
  自动补建，避免孤儿凭证卡死后续保存。
- **分组/授权写入事务化**：重复 id 或重复 (workspace, group) 授权整单拒绝并回滚，
  不再出现「DELETE 已执行、INSERT 主键冲突」把表清空的情况。
- **分组 id 校验收紧**：`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`，堵住 `../` 路径穿越；
  `groups/save` 立即提交，`bws_grant` 授权也会落仓库。
- **CLI**：默认钥匙文件打不开时回退到口令来源（显式 `--key-file` 仍硬失败）；
  `--file KEY=路径` 用独占方式创建，不再覆盖已存在文件（含符号链接），
  失败/退出时清理已物化的明文；`passwd` 结束自动 export+commit；`key export` 拒绝覆盖。
- **面板**：分组支持改名/删除（有凭证时拒绝删）；编辑凭证可「清空值」；
  提交类 warning 会显示；换口令支持「用本机钥匙文件」（不用再输当前口令）。
  解锁成功会自动保存本机钥匙文件，CLI / systemd 才能零输入使用。
- **测试**：新增 hermetic 端到端测试（临时 HOME / 数据目录 / file:// 远端），
  `npm test` 改为 `node --test test/*.test.js`。
- 文档对齐：DEPLOY 的 key/passphrase 说明、systemd 示例、面板取值方式；README 路由表、
  自动锁定语义、换口令说明。

## 0.3.0 (2026-11-23)

- **钥匙文件**：建库时自动写 `~/.config/dsh-bws/key`（base64 32 字节，0600）；CLI 与服务优先用它，
  不需要口令、不再每次跑 scrypt。已建库的机器在面板里一键补写。
- **`dsh-bws key path | export | import`**：多机「甲方案」——搬钥匙文件而不是钥匙仓库；导入前先验证。
- **`POST /bws/credential/check`**：本机钥匙/口令是否真的能开库；过期文件会在面板里提示并允许覆盖保存。
- **`POST /bws/unlock {useKeyFile:true}`**：锁定态可「用本机钥匙解锁」，不再必须敲口令。
- **`POST /bws/keyfile/save`**：解锁后直接导出密钥，无需重新输入口令。
- 自动锁定：空闲 N 分钟（默认 15，可关）后服务端主动 `lock()`；面板每 30 秒探测并回到口令门。
- 文档：SERVICES 的 systemd 示例改用 `%h` 与钥匙文件；DEPLOY 第二台机器改为搬钥匙四步。

## 0.2.0 (2026-11-22)

- 从「bws 云端代理」改为**本地加密金库**：SQLite + AES-256-GCM，scrypt 派生密钥；
  明文只在一次调用内出现。
- git 多远端同步：仓库里只有密文与元数据；`meta/index.json` 带 `valueLength`。
- 多机：盐与验证锚随仓库同步；空库拉到远端时自动采纳远端盐并锁定，提示重新解锁。
- CLI：`list/groups/has/get/run/check/passwd/version`，`run` 支持 `--file`（物化 0600 临时文件）、
  `--require`、`--passphrase-cred`（systemd-creds）。
- Agent 工具：`bws_list` / `bws_run` / `bws_grant`，按 workspace 走授权。
- 面板：口令门、凭证、授权（以工作区为主）、同步四个视图。
