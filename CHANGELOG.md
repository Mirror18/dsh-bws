# 更新记录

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
