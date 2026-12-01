/**
 * Host half of dsh-bws (v2) — 本地优先的凭证金库，git 双远同步。
 *
 * 设计契约（与用户确认）：
 * - 明文只在「解锁后的进程内存」里存在；落盘一律是 AES-256-GCM 密文。
 * - 密钥由口令 scrypt 派生，口令不落盘，只在 setup/unlock 的那一次请求里经过内存。
 * - 仓库里只有密文与元数据，可安全推到 GitHub / Gitee 私有库。
 * - bws 只在一次性迁移时读取，迁移完成后不再是运行时依赖。
 *
 * @module dsh-bws
 */
import { execFile, execFileSync } from 'node:child_process'
import { mkdir, readFile, realpath, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import { openStore, normalizeLevel, KEY_RE, isSafeGroupId, nowIso, blobAad } from './lib/store.js'
import { deriveKey, newSalt, KDF_DEFAULTS, open as openBlobForCheck } from './lib/crypto.js'
import * as git from './lib/sync.js'
import { registerTools } from './lib/tools.js'
import { SKILL_TEXT } from './lib/skill.js'
import { runDetached, partitionInjectable, checkEnvBudget, describeSpawnError } from './lib/exec.js'
import { isReservedEnvKey, reservedKeyMessage } from './lib/envkeys.js'

/** Cordis plugin name. */
export const name = 'dsh-bws'

/** Services consumed from the host. */
export const inject = ['webServer', 'workspaceRegistry', 'tools']

const ROUTE_PREFIX = '/bws'
const CONFIG_VERSION = 1

const CONNECT_FAILURE = /tls handshake|client error \(Connect\)|error sending request|dns error|connection refused|network is unreachable/i
const AMBIGUOUS_FAILURE = /timed out|reset by peer|broken pipe|unexpected eof|connection closed/i
const RETRY_DELAYS_MS = [250, 700, 1600]

let mountedInProcess = false

// ---------------------------------------------------------------- 路径与小工具

/** 把凭证规范写成 `$DSH_HOME/skills/dsh-bws/SKILL.md`（内容变了才写，skill provider 会热加载）。 */
async function installSkill () {
  try {
    const dir = dshHomePath('skills', 'dsh-bws')
    const file = join(dir, 'SKILL.md')
    await mkdir(dir, { recursive: true })
    const current = await readFile(file, 'utf8').catch(() => null)
    if (current === SKILL_TEXT) return
    await writeFile(file, SKILL_TEXT, { mode: 0o644 })
    console.log('[dsh-bws] 已安装凭证规范 skill: ' + file)
  } catch (err) {
    console.warn('[dsh-bws] 安装 skill 失败：' + describeFailure(err))
  }
}

function dshHomePath (...segments) {
  const home = process.env.DSH_HOME ? resolve(process.env.DSH_HOME) : join(homedir(), '.dsh')
  return join(home, ...segments)
}

function expandHome (p) {
  if (typeof p !== 'string') return p
  if (p === '~') return homedir()
  if (p.startsWith('~/')) return join(homedir(), p.slice(2))
  return p
}

function dataDir () {
  return process.env.DSH_BWS_DATA_DIR
    ? resolve(process.env.DSH_BWS_DATA_DIR)
    : dshHomePath('dsh-bws')
}

function configPath () { return join(dataDir(), 'config.json') }
function dbPath () { return join(dataDir(), 'vault.db') }
function defaultRepoPath () { return join(dataDir(), 'repo') }

/**
 * 本机口令文件：装了插件、建了金库就写到这，服务/CLI 默认从这里取口令。
 * 权限 0600、目录 0700；口令变了覆盖写。
 */
function passphraseFile () {
  return process.env.DSH_BWS_PASSPHRASE_FILE
    ? resolve(expandHome(process.env.DSH_BWS_PASSPHRASE_FILE))
    : join(homedir(), '.config', 'dsh-bws', 'passphrase')
}

async function savePassphraseFile (passphrase) {
  const file = passphraseFile()
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  await writeFile(file, `${passphrase}\n`, { mode: 0o600 })
  return file
}

/** 本机密钥文件：与口令文件等价的一把钥匙，但生成时不需要知道口令（解锁后直接写出）。 */
function keyFile () {
  return process.env.DSH_BWS_KEY_FILE
    ? resolve(expandHome(process.env.DSH_BWS_KEY_FILE))
    : join(homedir(), '.config', 'dsh-bws', 'key')
}

async function saveKeyFile (keyBuf) {
  const file = keyFile()
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  await writeFile(file, `${Buffer.from(keyBuf).toString('base64')}\n`, { mode: 0o600 })
  return file
}

/** 读本机 key 文件（base64 的 32 字节）；缺失/损坏返回 null。 */
async function readKeyFile () {
  try {
    const raw = (await readFile(keyFile(), 'utf8')).trim()
    const buf = Buffer.from(raw, 'base64')
    return buf.length === 32 ? buf : null
  } catch { return null }
}

async function hasKeyFile () {
  try { const st = await stat(keyFile()); return st.isFile() } catch { return false }
}

async function readPassphraseFile () {
  try { return (await readFile(passphraseFile(), 'utf8')).replace(/\r?\n$/, '') } catch { return null }
}

function describeFailure (err) {
  const text = `${err?.stderr ?? ''}`.trim() || `${err?.message ?? err}`
  return text
    .replace(/^Command failed:[^:]*:/, '')
    .replace(/^Error:\s*/i, '')
    .replace(/\s+/g, ' ')
    .replace(/Location:.*$/i, '')
    .slice(0, 200)
    .trim() || '未知错误'
}

function sleep (ms) { return new Promise((r) => setTimeout(r, ms)) }

function sendJson (res, code, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    // 金库响应（尤其是 reveal 的明文）不能被任何中间层缓存：no-store 给现代客户端，
    // pragma 给还在看它的老代理。
    'cache-control': 'no-store',
    pragma: 'no-cache',
    'content-length': Buffer.byteLength(body)
  })
  res.end(body)
}

function hostIsLoopback (req) {
  const host = String(req.headers.host ?? '')
  const hostname = host.startsWith('[') ? host.slice(1, host.indexOf(']')) : host.replace(/:\d+$/, '')
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === ''
}

/** 请求体超限的专用错误：路由层据此回 413，而不是笼统的 400。 */
class BodyTooLargeError extends Error {
  constructor (limit) {
    super('请求体过大')
    this.name = 'BodyTooLargeError'
    this.limit = limit
  }
}

/**
 * 读完请求体并解析 JSON。
 *
 * 超限时必须**把剩余字节读完再报错**（drain）：直接 throw 会让未读的 body 留在 socket 里，
 * keep-alive 的下一个请求会从这段残留字节开始解析，表现为莫名其妙的 ECONNRESET
 * 或解析错位（0.4.1 之前就踩过，见 drive7 的复现）。
 */
async function readJsonBody (req, limit = 8 * 1024 * 1024) {
  const chunks = []
  let size = 0
  let overflow = false
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) {
      // 继续消费但不保留：丢掉超限的部分，保证连接能干净地走到下一个请求。
      overflow = true
      continue
    }
    chunks.push(chunk)
    if (overflow) continue
  }
  if (overflow) throw new BodyTooLargeError(limit)
  if (chunks.length === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  return JSON.parse(text)
}

/** 写操作必须带自定义头（浏览器跨站无法伪造）且是 JSON。 */
function guardWrite (req, res) {
  if (req.headers['x-dsh-bws'] !== '1') { sendJson(res, 403, { ok: false, error: 'missing x-dsh-bws header' }); return false }
  if (!String(req.headers['content-type'] ?? '').includes('application/json')) { sendJson(res, 415, { ok: false, error: 'content-type must be application/json' }); return false }
  return true
}

// ---------------------------------------------------------------- 状态

const state = {
  store: null,
  unlockedAt: null,
  // 'manual' | 'idle' | 'relock' | null：agent 的拒绝文案据此说明是谁锁的。
  lockedReason: null,
  config: null,
  lastSync: null,
  lastError: null
}

function getStore () {
  if (!state.store) {
    state.store = openStore(dbPath())
    if (!state.store.kdf()) {
      // 未初始化：不自动建盐，等 setup
    }
  }
  return state.store
}

async function loadConfig () {
  let raw = null
  try {
    raw = JSON.parse(await readFile(configPath(), 'utf8'))
  } catch {
    raw = null
  }
  state.config = { version: CONFIG_VERSION, repoDir: defaultRepoPath(), branch: 'main', remotes: [], autoSync: true, autoLockMinutes: 15, ...(raw ?? {}) }

  // 迁移：0.4 之前保存的远端 URL 可能内嵌了 user:token。这里就地清洗并回写，
  // 免得旧机器升级后 config.json / .git/config 里继续躺着明文令牌。
  const cleaned = sanitizeConfigRemotes(state.config.remotes)
  if (cleaned.changed) {
    state.config = { ...state.config, remotes: cleaned.remotes }
    console.warn('[dsh-bws] 远端 URL 里检测到内嵌凭据，已移除（认证请走本机 git 凭据）')
    saveConfig({ remotes: cleaned.remotes }).catch(() => {})
  }

  if (!state.lastSync && state.config.lastSync) state.lastSync = state.config.lastSync
  return state.config
}

/** 把配置里的远端 URL 逐个清洗；返回是否有改动。 */
function sanitizeConfigRemotes (remotes) {
  let changed = false
  const out = (Array.isArray(remotes) ? remotes : []).map((r) => {
    if (!r || typeof r.url !== 'string') return r
    const safe = git.sanitizeRemoteUrl(r.url)
    if (safe.stripped) changed = true
    return safe.stripped ? { ...r, url: safe.url } : r
  })
  return { remotes: out, changed }
}

async function saveConfig (patch = {}) {
  const next = { ...(state.config ?? await loadConfig()), ...patch }
  state.config = next
  await mkdir(dirname(configPath()), { recursive: true, mode: 0o700 })
  await writeFile(configPath(), JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
  return next
}

/**
 * 启动时修一次 .git/config 里的远端 URL：旧版本的 setRemote 会原样写入带凭据的地址。
 * 失败只警告——不能因为一次清理失败就把插件挂掉。
 */
async function healGitRemoteCredentials () {
  const cfg = state.config ?? await loadConfig()
  const repoDir = cfg.repoDir
  if (!repoDir) return
  try {
    for (const name of await git.remotes(repoDir)) {
      const url = await git.remoteUrl(repoDir, name)
      if (!url) continue
      const safe = git.sanitizeRemoteUrl(url)
      if (safe.stripped) {
        await git.setRemote(repoDir, name, safe.url)
        console.warn(`[dsh-bws] 远端 ${name} 的 URL 里内嵌了凭据，已替换为 ${safe.url}（认证请走本机 git 凭据）`)
      }
    }
  } catch (err) {
    console.warn('[dsh-bws] 清理 git 远端凭据失败：' + describeFailure(err))
  }
}

// ---------------------------------------------------------------- 空闲自动锁定
/**
 * 最近一次访问时间；0 表示「本会话还没登记过活动」。
 *
 * 两种来源：面板的 HTTP 请求（`touchActivity`）和 agent 工具调用（`agentGate`，
 * 仅在**未锁**时登记）。没有这一步，纯 agent 的会话绕过了所有 HTTP 请求，
 * 自动锁的时钟永远停在 0，等于自动锁对整个 agent 路径不存在。
 */
let lastActivityAt = 0

/** 面板侧的活动：任何非 status 的 HTTP 请求。 */
function touchActivity () {
  lastActivityAt = Date.now()
}

/** 实际钟的 idle 毫秒数；默认读 `Date.now`，测试可覆盖以推进时间。 */
let idleClock = () => Date.now()

/** 测试用：把空闲时钟偏移到「现在 + ms」，模拟这段时间没人碰金库。 */
export function __advanceIdleClock (ms) {
  const base = Date.now()
  idleClock = () => base + Number(ms || 0)
}

/** autoLockMinutes 的默认值（配置里没写、或写得不可信时用它）。 */
const DEFAULT_AUTO_LOCK_MINUTES = 15

/**
 * 解析空闲锁定分钟数。
 *
 * - 0 = 永不自动锁：用户明确选了「永不」，长任务跑测试时需要这个（锁了就不再碰金库，
 *   但也不要被时间打断）。
 * - 负数 / 非数字 = 当成没设置，回落到默认值，**不能**退化成 0——0 是「关闭自动锁」，
 *   一个坏配置不应该悄悄把闸门关掉。
 */
function autoLockMinutes () {
  const raw = state.config?.autoLockMinutes
  const minutes = Number(raw)
  if (raw === undefined || raw === null || raw === '' || !Number.isFinite(minutes) || minutes < 0) {
    return DEFAULT_AUTO_LOCK_MINUTES
  }
  return minutes
}

/**
 * 解锁时刻的基准。启用时钟的起点取 max(解锁时间, 首次对话动)，所以：
 * 解锁后一次都不碰 → 从解锁算起；碰过 → 从最后一次碰算起。
 */
let sessionStartedAt = 0

function resetSessionClock () {
  sessionStartedAt = Date.now()
  lastActivityAt = 0
}

/**
 * 检查一次空闲状态；拆出来是为了能在测试里直接推进时间。
 *
 * 0 必须是真正的「永不」：早期版本在 `lastActivityAt === 0` 时直接 return，
 * 结果是「解锁后什么都没做」反而永远不会被锁，闸门形同不存在。
 */
function tickAutoLock () {
  const store = state.store
  if (!store || store.isLocked()) return false
  const minutes = autoLockMinutes()
  if (!(minutes > 0)) return false
  const base = sessionStartedAt || lastActivityAt
  if (!base) return false
  if (idleClock() - base < minutes * 60_000) return false
  store.lock()
  markLocked('idle')
  console.log('[dsh-bws] 空闲超过 ' + minutes + ' 分钟，已自动锁定')
  return true
}

/**
 * agent 工具的统一入口闸。锁着就一律拒绝；没锁就登记一次活动（并把自动锁时钟推后）。
 *
 * 关键的一条：**锁定时绝不登记活动**。否则 agent 只要不停调工具（哪怕每次都被拒），
 * 时间戳就永远新鲜，「永不锁」会被 agent 自己撬开。
 */
function agentGate () {
  const store = state.store
  if (!store) return { ok: false, error: '凭证金库还没有初始化：请到 设置 → 内置插件 → 凭证金库 设置主口令' }
  if (store.isLocked()) {
    const why = state.lockedReason === 'idle'
      ? '（空闲超时自动锁定）'
      : (state.lockedReason === 'manual' ? '（人工手动锁定）' : '')
    return {
      ok: false,
      lockedReason: state.lockedReason,
      error: '凭证金库已锁定' + why + '：这是人工设的闸门，锁着的时候 agent 不能读凭证、不能执行注入命令、不能改授权。' +
        '请等人在 设置 → 内置插件 → 凭证金库 解锁；本工具不能自己解锁，也不要用 CLI 绕过。'
    }
  }
  // 解析不出配置时 autoLockMinutes() 会回落到默认值，这里只要确认它不是「永不锁」即可。
  // 无论如何都推后时间戳：这是 agent 正在使用金库的事实。
  lastActivityAt = idleClock()
  return { ok: true }
}

/** 解锁后的统一收尾：重置空闲时钟，并清掉上一次锁定的原因。 */
function markUnlocked () {
  state.unlockedAt = nowIso()
  state.lockedReason = null
  resetSessionClock()
}

/**
 * 锁定的统一收尾。`reason` 为 'manual' / 'idle' / 'relock'（换密钥后内存密钥失效）。
 * agent 的拒绝文案会带上原因，让人一眼看出是「我锁的」还是「超时锁的」。
 */
function markLocked (reason) {
  state.lockedReason = reason
  state.unlockedAt = null
  lastActivityAt = 0
  sessionStartedAt = 0
}

/** 每 30 秒检查一次：超过 autoLockMinutes 没有访问就锁定（0 = 永不自动锁）。 */
function startAutoLockTimer () {
  const timer = setInterval(tickAutoLock, 30_000)
  timer.unref?.()   // 不因为这个定时器把宿主进程挂住
  return () => clearInterval(timer)
}

/** 测试用钩子：读内部状态、手动推进一次空闲检查（不影响生产路径）。 */
export const __testing = {
  state,
  lastActivityAt: () => lastActivityAt,
  setLastActivityAt (value) { lastActivityAt = Number(value) || 0 },
  tickAutoLock,
  // 面板「试运行」关掉 shell 时走这条；以前从没被测过。
  runExecFile
}

// ---------------------------------------------------------------- 仓库读写

async function exportRepo () {
  const cfg = state.config ?? await loadConfig()
  await mkdir(cfg.repoDir, { recursive: true, mode: 0o700 })
  const store = getStore()
  const result = store.exportTo(cfg.repoDir)
  return result
}

async function commitRepo (message) {
  const cfg = state.config ?? await loadConfig()
  await git.ensureRepo(cfg.repoDir, { branch: cfg.branch })
  return git.commitAll(cfg.repoDir, message)
}

/**
 * 仓库写操作串行化。
 *
 * 多个工作区的会话（或多个面板标签）同时落库时，`git commit` 会去抢
 * `.git/refs/heads/<branch>.lock`，并发下直接报
 * 「cannot lock ref 'HEAD': is at … but expected …」——数据本身是安全的（先写 sqlite），
 * 但每次并发都会在面板上冒一条吓人的 warning，而且后一次提交可能把前一次导出的快照
 * 一起吞掉。这里用一条 promise 链把它们排成一队。
 */
let repoQueue = Promise.resolve()
function serializeRepoWork (fn) {
  const run = repoQueue.then(fn, fn)
  // 无论成功失败都让队列继续，不要把整条链吊死在一个异常上。
  repoQueue = run.then(() => undefined, () => undefined)
  return run
}

/**
 * 落库之后再导出 + 提交仓库。仓库失败不回滚本地数据（那会让用户以为没保存），
 * 而是返回一条 warning 让面板显示；真正的数据问题仍由调用方决定。
 */
async function commitChange (message) {
  try {
    await serializeRepoWork(async () => {
      await exportRepo()
      await commitRepo(message)
    })
    return null
  } catch (err) {
    state.lastError = describeFailure(err)
    console.warn('[dsh-bws] 仓库导出/提交失败：' + describeFailure(err))
    return '已写入本机金库，但导出/提交仓库失败：' + describeFailure(err)
  }
}

async function rememberLastSync (value) {
  state.lastSync = value
  try { await saveConfig({ lastSync: value }) } catch (err) {
    console.warn('[dsh-bws] 记录 lastSync 失败：' + describeFailure(err))
  }
}

async function syncPush () {
  const cfg = state.config ?? await loadConfig()
  // 与 commitChange 共用同一条队列：否则「面板刚保存一条」和「点推送」并发时
  // 两边会抢 .git 的 ref lock。
  const { commit, push } = await serializeRepoWork(async () => {
    await exportRepo()
    const c = await commitRepo(`chore: sync ${new Date().toISOString()}`)
    const names = (cfg.remotes ?? []).map((r) => r.name)
    if (names.length === 0) return { commit: c, push: { results: [] } }
    const p = await git.pushAll(cfg.repoDir, names, cfg.branch)
    return { commit: c, push: p }
  })
  const names = (cfg.remotes ?? []).map((r) => r.name)
  if (names.length === 0) return { ok: true, commit, push, remotes: [] }
  await rememberLastSync({ at: nowIso(), push })
  return { ok: push.results.every((r) => r.ok), commit, push }
}

async function syncPull () {
  const cfg = state.config ?? await loadConfig()
  // 已锁定时通常拒绝拉取；但 pendingManifest 失败后，重新拉取是唯一的恢复路径。
  const pendingRecovery = Boolean(getStore().meta('pendingManifest'))
  const lockedPull = getStore().isLocked()
  if (lockedPull && !pendingRecovery) throw new Error('金库已锁定：拉取前请先解锁，以便校验仓库完整性清单。')
  await git.ensureRepo(cfg.repoDir, { branch: cfg.branch })
  const names = (cfg.remotes ?? []).map((r) => r.name)
  if (names.length === 0) return { ok: false, error: '还没有配置远端仓库' }
  // 本机还是完全空库（没有凭证、分组或授权）时，允许把远端当成「初始历史」整体采纳；
  // 一旦本地有任何配置，就绝不能用 reset 覆盖，只做正常 merge。
  const localStore = getStore()
  const allowUnrelated = localStore.list({ includeDeleted: true }).length === 0 &&
    localStore.groups().length === 0 && localStore.grants().length === 0
  const beforePull = await git.head(cfg.repoDir)
  const pull = await git.pullAll(cfg.repoDir, names, cfg.branch, { allowUnrelated })
  let imported = null
  if (pull.results.some((r) => r.ok)) {
    try {
      imported = getStore().importFrom(cfg.repoDir, { manifestOnly: lockedPull })
    } catch (err) {
      // 合并已经把远端新盐/新密文带进本机仓库，但 import 失败（例如盐不一致）。
      // 不把工作区留在「新仓库 + 旧数据库」的半截状态：回滚到拉取前，下一次 push
      // 也不会拿旧盐内容去覆盖远端。
      try {
        if (beforePull) await git.resetHard(cfg.repoDir, beforePull)
      } catch (rollbackErr) {
        console.warn('[dsh-bws] 拉取失败后回滚仓库失败：' + describeFailure(rollbackErr))
      }
      throw err
    }
  }
  // 新机器用远端的盐重设了 KDF：内存里那把密钥已经对不上，必须重新解锁。
  if (imported?.relock) {
    getStore().lock()
    markLocked('relock')
    // 本机口令文件此刻大概率还是「建占位库时随手设的那个口令」，用它解锁只会一直
    // 「口令不正确」。留一个已知失效的口令文件比没有更糟：systemd/CLI 会静默失败。
    // 这里直接清掉，DEPLOY §6 也据此提示「解锁一次即可重新写入」。
    const cleared = await clearStalePassphraseFile()
    const refreshed = await refreshKeyFileIfUsable()
    imported.passphraseFileCleared = cleared
    imported.keyFileRefreshed = refreshed
  }
  await rememberLastSync({ at: nowIso(), pull, imported })
  return { ok: pull.results.every((r) => r.ok), pull, imported, relock: Boolean(imported?.relock) }
}

/** 删掉本机口令文件（值已经不可能正确时）。返回是否真的删了。 */
async function clearStalePassphraseFile () {
  try {
    const file = passphraseFile()
    const existed = await readPassphraseFile()
    if (existed === null) return false
    await unlink(file)
    return true
  } catch (err) {
    console.warn('[dsh-bws] 清理失效的口令文件失败：' + describeFailure(err))
    return false
  }
}

/**
 * 采纳远端 KDF 后，本机钥匙文件如果还能开新库就留着（信封库跨机同口令的场景），
 * 开着不动；打不开就删掉，避免 CLI 用一把废钥匙静默失败。
 */
async function refreshKeyFileIfUsable () {
  try {
    const file = keyFile()
    const raw = await readKeyFile()
    if (!raw) return false
    if (getStore().checkKey(raw) === true) return false
    await unlink(file)
    return true
  } catch (err) {
    console.warn('[dsh-bws] 检查本机钥匙文件失败：' + describeFailure(err))
    return false
  }
}

// ---------------------------------------------------------------- bws 迁移（一次性）

function bwsTokenPath () { return join(homedir(), '.config', 'bws', 'access-token') }

async function bwsEnv () {
  if (process.env.BWS_ACCESS_TOKEN) return { ...process.env }
  try {
    const token = (await readFile(bwsTokenPath(), 'utf8')).trim()
    if (token) return { ...process.env, BWS_ACCESS_TOKEN: token }
  } catch {}
  return { ...process.env }
}

function execBws (args, env, { retry = 3 } = {}) {
  return new Promise((resolvePromise, reject) => {
    const attempt = (left) => {
      execFile('bws', args, { env, timeout: 30000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (!err) return resolvePromise({ stdout, stderr })
        const text = `${stderr ?? ''}${err.message ?? ''}`
        const transient = CONNECT_FAILURE.test(text) || AMBIGUOUS_FAILURE.test(text)
        if (retry > 0 && transient && left > 1) {
          setTimeout(() => attempt(left - 1), RETRY_DELAYS_MS[Math.min(RETRY_DELAYS_MS.length - 1, 3 - left)])
          return
        }
        reject(Object.assign(new Error(describeFailure({ stderr, message: err.message })), { stdout, stderr }))
      })
    }
    attempt(retry)
  })
}

async function readBwsSecrets () {
  const env = await bwsEnv()
  const { stdout } = await execBws(['secret', 'list', '-o', 'json'], env)
  const parsed = JSON.parse(stdout)
  if (!Array.isArray(parsed)) throw new Error('bws 返回的不是数组')
  return parsed.map((s) => ({
    key: String(s.key),
    value: String(s.value ?? ''),
    note: String(s.note ?? '')
  }))
}

function inferGroup (key) {
  if (/^SSH_/.test(key) || /^GEMINI_VM_SSH_KEY/.test(key) || key === 'GITHUB_TOKEN' || key === 'TENCENT_CITYWALK_PEM') return 'common'
  if (key === 'GEMINI_LITELLM_ENV' || key === 'GEMINI_VERTEX_SA') return 'litellm'
  if (key.startsWith('GEMINI_')) return 'gemini-gateway'
  if (key.startsWith('CITYWALK_')) return 'citywalk'
  if (key.startsWith('WXCLOUD_')) return 'wxcloud'
  return 'common'
}

async function importFromBws (defaultGroup = '') {
  const store = getStore()
  if (store.isLocked()) throw new Error('金库未解锁')
  const secrets = await readBwsSecrets()
  const groups = store.groups()
  if (groups.length === 0) {
    throw new Error('还没有分组：请先在「授权」页新建至少一个分组，再迁移')
  }
  const known = new Set(groups.map((g) => g.id))
  const fallback = known.has(defaultGroup) ? defaultGroup : groups[0].id
  let created = 0
  let updated = 0
  let skipped = 0
  for (const item of secrets) {
    if (!KEY_RE.test(item.key)) { skipped += 1; continue }
    const inferred = inferGroup(item.key)
    const group = known.has(inferred) ? inferred : fallback
    const existing = store.get(item.key)
    if (existing && !existing.deleted) {
      if (existing.valueLength === Buffer.byteLength(item.value)) { skipped += 1; continue }
      store.update(item.key, { value: item.value, group, note: item.note || existing.note })
      updated += 1
    } else {
      store.put({ key: item.key, value: item.value, group, note: item.note })
      created += 1
    }
  }
  await exportRepo()
  return { total: secrets.length, created, updated, skipped }
}

// ---------------------------------------------------------------- 访问控制

function levelRank (level) {
  return ({ none: 0, read: 1, write: 2 })[normalizeLevel(level)] ?? 0
}

function groupById (id) { return getStore().groups().find((g) => g.id === id) ?? null }

/**
 * 工作区对某分组的最终权限：shared 默认全员可读写；project 默认只有被授权者。
 *
 * `workspace` 为 null/空（调用方身份解析不出来）时一律拒绝，连通用层也不给：
 * 「所有工作区可读写」的前提是「你确实是一个工作区」。
 */
function canAccess (workspace, group, want = 'read') {
  if (!group) return false
  if (!workspace) return false
  const store = getStore()
  const grant = store.grants().find((g) => g.workspace === workspace && g.group === group.id)
  let level = grant ? grant.level : (group.tier === 'shared' ? 'write' : 'none')
  if (group.tier === 'shared' && grant) level = grant.level
  return levelRank(level) >= levelRank(want)
}

/**
 * 从工具调用上下文解析调用方工作区 id。
 *
 * 解析不出来时返回 **null**（不是空串）：调用方身份未知就该按「无授权」处理，
 * 而不是退化成一个匿名身份去拿通用层。通用层虽然对「所有工作区」可读写，但
 * 一个连工作区都认不出来的会话并不是「某个工作区」——0.4 之前的空串退化会让
 * 任何沙盒外的会话读到全部通用层 token。
 *
 * `resolveByPath` 是 async 且只做 realpath 精确匹配，所以再补一层「最长路径前缀」兜底，
 * 让在子目录里启动的会话也能归到它的工作区。
 */
/** realpath 一次；路径不存在/无权限时退回原值（工作区目录被删也要能识别）。 */
async function realOrRaw (p) {
  try { return await realpath(p) } catch { return p }
}

async function workspaceOf (exec) {
  try {
    const cwd = exec?.agent?.session?.header?.cwd
    if (!cwd) return null
    const registry = ctxRef?.get?.('workspaceRegistry')
    let found = null
    try { found = await registry?.resolveByPath?.(cwd) } catch { found = null }
    if (found?.id) return found.id

    // 符号链接兜底：日常里 /home/me/proj → /mnt/data/proj 很常见，
    // 注册表存的是真实路径、会话 cwd 是链接路径（或反过来）时，纯字符串比较认不出来。
    const realCwd = await realOrRaw(cwd)
    try { found = await registry?.resolveByPath?.(realCwd) } catch { found = null }
    if (found?.id) return found.id

    const list = registry?.list?.() ?? []
    const cwds = cwd === realCwd ? [cwd] : [cwd, realCwd]
    let best = null
    let bestLen = -1
    for (const w of list) {
      const wsPath = String(w?.path ?? '')
      if (!wsPath) continue
      const wsReal = await realOrRaw(wsPath)
      const wsPaths = wsReal === wsPath ? [wsPath] : [wsPath, wsReal]
      for (const p of wsPaths) {
        for (const c of cwds) {
          // 只按「整段路径」比较：`/x/app` 不能吃掉 `/x/app-extra`。
          if (c === p || c.startsWith(p + '/')) {
            if (p.length > bestLen) { best = w; bestLen = p.length }
          }
        }
      }
    }
    return best?.id ?? null
  } catch {
    return null
  }
}

/**
 * 把凭证注入子进程后执行一条命令。
 *
 * 体积预检 + 进程组清理都在 lib/exec.js：早期这里直接用 execFile，一条 128KB 的
 * 凭证会让 spawn 同步抛 E2BIG（连 JSON 都拼不出来），超时后命令 fork 的进程
 * 还会带着凭证继续跑。
 */
async function execWithEnv (command, env, { timeoutMs = 30000, maxBytes = 100000 } = {}) {
  const { injectable, reserved } = partitionInjectable(env)
  const result = await runDetached(command, injectable, { timeoutMs, maxBytes })
  return {
    exitCode: result.exitCode === null ? 1 : result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
    timedOut: result.timedOut,
    error: result.error,
    injectable,
    reserved
  }
}

/** 收集某个 pid 的全部后代（含自身），用 ps --ppid 递归。 */
function collectDescendants (pid) {
  const seen = new Set()
  const queue = [pid]
  while (queue.length) {
    const cur = queue.shift()
    if (seen.has(cur)) continue
    seen.add(cur)
    try {
      const out = execFileSync('ps', ['-o', 'pid=', '--ppid', String(cur)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      for (const line of out.split('\n')) {
        const p = Number(line.trim())
        if (Number.isInteger(p) && p > 0 && !seen.has(p)) queue.push(p)
      }
    } catch {
      // ps 不可用时只能靠自己这一步，不阻塞主流程。
      break
    }
  }
  return [...seen]
}

/** `shell: false` 那条路径：外层不经过 shell，命令行交给 `sh -c` 做词法解析。 */
async function runExecFile (command, env, { timeoutMs = 120000, maxBytes = 100000 } = {}) {
  // 不按空格切分：`sh -c 'echo "a b"'` 会被切坏（引号散架成多个参数）。
  // 交给 `sh -c` 再做一次词法解析，与用户写命令行时的预期一致；
  // 区别只在于外层这次调用本身不经过 shell，命令名不会被展开/别名。
  const line = String(command ?? '').trim()
  if (!line) {
    return { exitCode: null, stdout: '', stderr: '', timedOut: false, error: 'command 不能为空', truncated: false }
  }
  const program = '/bin/sh'
  const parts = ['-c', line]
  const budget = checkEnvBudget(env)
  if (!budget.ok) {
    return { exitCode: null, stdout: '', stderr: '', timedOut: false, error: budget.error, truncated: false }
  }
  return new Promise((resolvePromise) => {
    let child
    let settled = false
    let timedOutFlag = false
    let graceTimer = null
    const done = (payload) => {
      if (settled) return
      settled = true
      clearTimeout(graceTimer)
      resolvePromise(payload)
    }
    /**
     * 收掉整棵树。先试进程组（`kill(-pid)`），失败再按 pid 递归清理。
     *
     * 为什么要兜底：容器/PID 命名空间里 `detached: true` 有时拿不到独立进程组
     * （沙盒实测 pgid 仍是父进程的组，`kill(-pid)` 直接 ESRCH），那时只靠进程组
     * 会留下带凭证的孙进程。递归 ps 慢但可靠。
     */
    const signalTree = (sig) => {
      if (!child?.pid) return
      let groupOk = false
      try { process.kill(-child.pid, sig); groupOk = true } catch {}
      if (groupOk) return
      for (const p of collectDescendants(child.pid).reverse()) {
        try { process.kill(p, sig) } catch {}
      }
    }
    try {
      child = execFile(program, parts, {
        env: { ...process.env, ...env },
        // 超时交给我们自己处理：execFile 的 timeout 只打直接子进程，
        // 而且它的 SIGKILL 与我们的进程组清理会互相抢（同一 pid 被回收后再 kill 会误伤）。
        timeout: 0,
        maxBuffer: maxBytes * 4,
        detached: true
      }, (err, stdout, stderr) => {
        // err.killed 由我们主动置位，见下面定时器；这里只负责收敛结果。
        const timedOut = Boolean(timedOutFlag)
        done({
          exitCode: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout: String(stdout ?? '').slice(0, maxBytes),
          stderr: String(stderr ?? '').slice(0, maxBytes),
          timedOut,
          error: timedOut ? `命令超过 ${timeoutMs}ms 未结束，已终止进程组。` : null,
          truncated: false
        })
      })
    } catch (err) {
      // spawn 同步抛（E2BIG 之类）不能让异常冒到路由层。
      done({ exitCode: null, stdout: '', stderr: '', timedOut: false, error: describeSpawnError(err), truncated: false })
      return
    }
    // 这个定时器**不能 unref**：命令只剩后台子进程占着 stdio 时，事件循环会没有别的 ref，
    // 进程直接退出或挂住，超时永远不触发（沙盒实测：unref 后整条路由卡死）。
    const timer = setTimeout(() => {
      timedOutFlag = true
      signalTree('SIGTERM')
      // 无视 SIGTERM 的进程补一刀，避免带凭证的孙进程继续跑。
      graceTimer = setTimeout(() => signalTree('SIGKILL'), 2000)
    }, timeoutMs)
    child.on('close', () => clearTimeout(timer))
  })
}

// ---------------------------------------------------------------- 路由

function workspaceList () {
  try {
    const registry = ctxRef?.get?.('workspaceRegistry')
    const list = registry?.list?.() ?? []
    return list.map((w) => ({ id: w.id, title: w.title ?? w.name ?? w.id, path: w.path ?? w.cwd ?? '' }))
  } catch {
    return []
  }
}

/**
 * 把一个「工作区路径或 id」解析成工作区记录；省略则取当前会话的工作区。
 * @param {string|undefined} input
 * @param {object} exec
 * @returns {Promise<{id:string,title:string,path:string}|null>}
 */
async function resolveWorkspace (input, exec) {
  const registry = ctxRef?.get?.('workspaceRegistry')
  const list = registry?.list?.() ?? []
  const shape = (w, fallbackPath) => ({ id: w.id, title: w.title ?? w.name ?? w.id, path: w.path ?? fallbackPath ?? '' })
  if (!input) {
    const id = await workspaceOf(exec)
    if (!id) return null
    const hit = list.find((w) => w.id === id)
    return hit ? shape(hit) : { id, title: id, path: '' }
  }
  if (!registry) return null
  const byId = list.find((w) => w.id === input)
  if (byId) return shape(byId)
  // 路径形式：`resolve` 已从 node:path 导入（早期版本误用了未导入的 `path` 命名空间，
  // 导致传路径时直接 ReferenceError）。
  const abs = resolve(input)
  try {
    const exact = await registry.resolveByPath?.(abs)
    if (exact) return shape(exact, abs)
  } catch { /* 继续按前缀匹配 */ }
  const prefix = list
    .filter((w) => abs === w.path || abs.startsWith(String(w.path ?? '\u0000') + '/'))
    .sort((a, b) => String(b.path ?? '').length - String(a.path ?? '').length)[0]
  return prefix ? shape(prefix) : null
}

let ctxRef = null

function buildVaultPayload () {
  const store = getStore()
  const groups = store.groups()
  const counts = Object.fromEntries(groups.map((g) => [g.id, 0]))
  const secrets = store.list().map((s) => {
    counts[s.group] = (counts[s.group] ?? 0) + 1
    return {
      id: s.id,
      key: s.key,
      group: s.group,
      note: s.note,
      valueLength: s.valueLength,
      revision: s.revision,
      updatedAt: s.updatedAt
    }
  })
  return { groups, secrets, counts, total: secrets.length }
}

async function handle (req, res) {
  if (!hostIsLoopback(req)) { sendJson(res, 403, { ok: false, error: 'loopback only' }); return }
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  const path = url.pathname
  const method = req.method ?? 'GET'

  if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return }

  // 面板每 30 秒轮询一次 /status 只是为了看「有没有被锁」；轮询不是用户活动，
  // 不能给它续期，否则自动锁定永远不会触发（0.3.x 的 bug）。
  if (!(method === 'GET' && path === `${ROUTE_PREFIX}/status`)) touchActivity()

  try {
    if (path === `${ROUTE_PREFIX}/status` && method === 'GET') {
      const store = getStore()
      const initialized = Boolean(store.kdf())
      const payload = buildVaultPayload()
      const cfg = state.config ?? await loadConfig()
      sendJson(res, 200, {
        ok: true,
        initialized,
        locked: store.isLocked(),
        groups: payload.groups.length,
        secrets: payload.total,
        counts: payload.counts,
        remotes: (cfg.remotes ?? []).map((r) => ({ name: r.name, url: r.url })),
        lastSync: state.lastSync,
        lastError: state.lastError,
        autoLockMinutes: autoLockMinutes(),
        lockedReason: store.isLocked() ? state.lockedReason : null,
        // agent 能用 ≠ 面板能用：这个字段回答「现在 agent 调 bws_* 会不会被挡」。
        agentAllowed: !store.isLocked(),
        passphraseFile: (await readPassphraseFile()) ? passphraseFile() : null,
        keyFile: (await hasKeyFile()) ? keyFile() : null,
        version: 3
      })
      return
    }

    if (path === `${ROUTE_PREFIX}/config/save` && method === 'POST') {
      if (!guardWrite(req, res)) return
      const body = await readJsonBody(req)
      const patch = {}
      if (body.autoLockMinutes !== undefined) {
        const minutes = Number(body.autoLockMinutes)
        if (!Number.isFinite(minutes) || minutes < 0 || minutes > 240) {
          sendJson(res, 400, { ok: false, error: '空闲锁定时间要在 0–240 分钟之间（0 表示关闭）' })
          return
        }
        patch.autoLockMinutes = Math.round(minutes)
      }
      const cfg = await saveConfig(patch)
      sendJson(res, 200, { ok: true, autoLockMinutes: Number(cfg.autoLockMinutes ?? 15) })
      return
    }

    if (path === `${ROUTE_PREFIX}/setup` && method === 'POST') {
      if (!guardWrite(req, res)) return
      const body = await readJsonBody(req)
      const passphrase = String(body.passphrase ?? '')
      if (passphrase.length < 8) { sendJson(res, 400, { ok: false, error: '口令至少 8 个字符' }); return }
      const store = getStore()
      if (store.kdf()) { sendJson(res, 409, { ok: false, error: '金库已初始化' }); return }
      const salt = newSalt()
      store.seekdf(salt, KDF_DEFAULTS)
      // 新库默认信封加密：口令只派生 KEK，数据用随机 vaultKey 加密，换口令不再重加密。
      store.setEnvelope(deriveKey(passphrase, salt))
      store.setMeta('createdAt', nowIso())
      const savedTo = await savePassphraseFile(passphrase)
      await saveKeyFile(store.credentialSnapshot())
      const warning = await commitChange('chore: 初始化金库')
      markUnlocked()
      sendJson(res, 200, { ok: true, initialized: true, locked: false, passphraseFile: savedTo, ...(warning ? { warning } : {}) })
      return
    }

    // 检查本机保存的钥匙/口令是否真的能打开这个金库（文件存在 ≠ 有效）
    if (path === `${ROUTE_PREFIX}/credential/check` && method === 'POST') {
      if (!guardWrite(req, res)) return
      const store = getStore()
      const out = { keyFileValid: false, passphraseFileValid: false }
      const rawKey = await readKeyFile()
      if (rawKey) out.keyFileValid = store.checkKey(rawKey) === true
      const pp = await readPassphraseFile()
      if (pp) {
        const kdf = store.kdf()
        try { out.passphraseFileValid = store.checkKey(deriveKey(pp, kdf.salt, kdf.params)) === true } catch { out.passphraseFileValid = false }
      }
      sendJson(res, 200, { ok: true, ...out })
      return
    }

    // 解锁后一键把密钥写到本机（不需要重新输入口令）
    if (path === `${ROUTE_PREFIX}/keyfile/save` && method === 'POST') {
      if (!guardWrite(req, res)) return
      const store = getStore()
      const snapshot = store.credentialSnapshot()
      if (!snapshot) { sendJson(res, 423, { ok: false, error: '金库已锁定：先解锁再保存' }); return }
      const savedTo = await saveKeyFile(snapshot)
      sendJson(res, 200, { ok: true, keyFile: savedTo })
      return
    }

    // 已经建过库的机器：把主口令补写到本机（面板解锁后可一键调用）
    if (path === `${ROUTE_PREFIX}/passphrase/save` && method === 'POST') {
      if (!guardWrite(req, res)) return
      const body = await readJsonBody(req)
      const store = getStore()
      const kdf = store.kdf()
      if (!kdf) { sendJson(res, 409, { ok: false, error: '金库尚未初始化' }); return }
      if (store.isLocked()) { sendJson(res, 423, { ok: false, error: '金库已锁定：先解锁再保存口令' }); return }
      const passphrase = String(body.passphrase ?? '')
      if (!passphrase) { sendJson(res, 400, { ok: false, error: '缺少口令' }); return }
      const candidate = deriveKey(passphrase, kdf.salt, kdf.params)
      const snapshot = store.credentialSnapshot()
      const same = snapshot ? snapshot.equals(candidate) : store.checkKey(candidate) === true
      if (!same) { sendJson(res, 401, { ok: false, error: '口令不正确' }); return }
      const savedTo = await savePassphraseFile(passphrase)
      await saveKeyFile(snapshot)
      sendJson(res, 200, { ok: true, passphraseFile: savedTo })
      return
    }

    if (path === `${ROUTE_PREFIX}/passwd` && method === 'POST') {
      if (!guardWrite(req, res)) return
      const body = await readJsonBody(req)
      const store = getStore()
      const kdf = store.kdf()
      if (!kdf) { sendJson(res, 409, { ok: false, error: '金库尚未初始化' }); return }
      const next = String(body.next ?? '')
      if (next.length < 8) { sendJson(res, 400, { ok: false, error: '新口令至少 8 个字符' }); return }
      let oldKey
      if (body.useKeyFile === true) {
        // 已经用钥匙文件解锁的机器，不必再让用户回忆旧口令
        oldKey = await readKeyFile()
        if (!oldKey) { sendJson(res, 401, { ok: false, error: '本机没有可用的钥匙文件' }); return }
        if (store.checkKey(oldKey) === false) { sendJson(res, 401, { ok: false, error: '本机的钥匙文件打不开这个金库' }); return }
      } else {
        oldKey = deriveKey(String(body.current ?? ''), kdf.salt, kdf.params)
        const verified = store.checkKey(oldKey)
        const probe = verified === null ? store.list({ includeDeleted: true })[0] : null
        const probeBlob = probe ? store.blobOf(probe.key) : null
        if (verified === false || (probeBlob && (() => { try { openBlobForCheck(oldKey, probeBlob, blobAad(probe.key, probe.group, probe.revision)); return false } catch { return true } })())) {
          sendJson(res, 401, { ok: false, error: '当前口令不正确' }); return
        }
      }
      const salt = newSalt()
      let pendingCheck
      try {
        // 首次拉取挂起的清单如果还没验过，换口令会把未验证的数据继续封下去，先拦住。
        pendingCheck = store.verifyPendingManifest()
      } catch (err) {
        sendJson(res, 409, { ok: false, error: describeFailure(err) }); return
      }
      if (pendingCheck && pendingCheck.relock) {
        store.lock()
        markLocked('relock')
        sendJson(res, 409, { ok: false, error: '远端金库已更换密钥包裹，请先用新口令重新解锁后再换口令。' }); return
      }
      const nextKey = deriveKey(next, salt)
      const rotated = store.rotate(nextKey, salt, KDF_DEFAULTS)
      const savedTo = await savePassphraseFile(next)
      await saveKeyFile(store.credentialSnapshot())
      const warning = await commitChange('chore: 修改主口令')
      // 换口令后内存里已经是新密钥，之前那次锁定原因不再适用；空闲计时重新开始。
      markUnlocked()
      sendJson(res, 200, { ok: true, rotated, passphraseFile: savedTo, ...(warning ? { warning } : {}) })
      return
    }

    if (path === `${ROUTE_PREFIX}/upgrade-envelope` && method === 'POST') {
      if (!guardWrite(req, res)) return
      const body = await readJsonBody(req)
      const store = getStore()
      const kdf = store.kdf()
      if (!kdf) { sendJson(res, 409, { ok: false, error: '金库尚未初始化' }); return }
      if (store.isLocked()) { sendJson(res, 423, { ok: false, error: '金库已锁定：先解锁再升级' }); return }
      if (store.kdfFormat() === 'envelope') { sendJson(res, 409, { ok: false, error: '这个金库已经是信封加密' }); return }
      const keK = deriveKey(String(body.passphrase ?? ''), kdf.salt, kdf.params)
      const verified = store.checkKey(keK)
      if (verified === false) { sendJson(res, 401, { ok: false, error: '当前口令不正确' }); return }
      if (verified === null) {
        // 更老的库没有验证锚：用一条真实密文探测。
        const probe = store.list({ includeDeleted: true })[0]
        const blob = probe ? store.blobOf(probe.key) : null
        if (blob) {
          try { openBlobForCheck(keK, blob, blobAad(probe.key, probe.group, probe.revision)) } catch { sendJson(res, 401, { ok: false, error: '当前口令不正确' }); return }
        }
      }
      let pendingCheck
      try { pendingCheck = store.verifyPendingManifest() } catch (err) { sendJson(res, 409, { ok: false, error: describeFailure(err) }); return }
      if (pendingCheck && pendingCheck.relock) {
        store.lock()
        markLocked('relock')
        sendJson(res, 409, { ok: false, error: '远端金库已更换密钥包裹，请先用新口令重新解锁后再升级。' }); return
      }
      let result
      try {
        result = store.upgradeToEnvelope(keK)
      } catch (err) {
        sendJson(res, 400, { ok: false, error: describeFailure(err) }); return
      }
      const savedTo = await savePassphraseFile(String(body.passphrase))
      await saveKeyFile(store.credentialSnapshot())
      const warning = await commitChange('chore: 升级为信封加密')
      sendJson(res, 200, { ok: true, upgraded: result.upgraded, rows: result.rows, passphraseFile: savedTo, ...(warning ? { warning } : {}) })
      return
    }

    if (path === `${ROUTE_PREFIX}/unlock` && method === 'POST') {
      if (!guardWrite(req, res)) return
      const body = await readJsonBody(req)
      const store = getStore()
      const kdf = store.kdf()
      if (!kdf) { sendJson(res, 409, { ok: false, error: '金库尚未初始化' }); return }
      const key = body.useKeyFile
        ? await readKeyFile()
        : deriveKey(String(body.passphrase ?? ''), kdf.salt, kdf.params)
      if (!key) { sendJson(res, 401, { ok: false, error: '本机没有可用的钥匙文件' }); return }
      const verified = store.checkKey(key)
      if (verified === false) { sendJson(res, 401, { ok: false, error: body.useKeyFile ? '本机的钥匙文件打不开这个金库' : '口令不正确' }); return }
      if (verified === null) {
        // 旧库没有验证锚：退回用一条真实密文探测
        const probe = store.list({ includeDeleted: true })[0]
        const blob = probe ? store.blobOf(probe.key) : null
        if (blob) {
          try { openBlobForCheck(key, blob, blobAad(probe.key, probe.group, probe.revision)) } catch { sendJson(res, 401, { ok: false, error: '口令不正确' }); return }
        }
      }
      store.unlock(key)
      let verifiedPending = null
      try {
        // 新机首次拉取时采纳了远端盐，清单 HMAC 只能等用远端口令解锁后补验。
        verifiedPending = store.verifyPendingManifest()
      } catch (err) {
        store.lock()
        sendJson(res, 409, { ok: false, error: describeFailure(err) })
        return
      }
      if (verifiedPending && verifiedPending.relock) {
        store.lock()
        sendJson(res, 409, { ok: false, error: '远端金库已更换密钥包裹：数据已按已验证清单重放，请用新口令重新解锁。' })
        return
      }
      let warning = null
      try {
        // 旧库解锁后把 v1 密文原位升级成带 AAD 的 v2；失败不影响本次解锁，只提示。
        store.migrateBlobFormat()
      } catch (err) {
        warning = '密文格式升级失败：' + describeFailure(err)
      }
      try {
        // 解锁即保存本机钥匙文件：之后 CLI / systemd 才能零输入使用（面板文案也是这么说的）。
        await saveKeyFile(store.credentialSnapshot())
        // 用口令解锁成功时，把该口令补写到本机口令文件。这样「第二台机器拉取后要用
        // 远端口令解锁一次」的流程走完，--passphrase-file / systemd 的消费者立刻可用，
        // 不需要再手动点一次「保存到本机」。
        if (!body.useKeyFile && String(body.passphrase ?? '').length > 0) {
          await savePassphraseFile(String(body.passphrase))
        }
      } catch (err) {
        warning = (warning ? warning + '；' : '') + '保存本机凭据文件失败：' + describeFailure(err)
      }
      markUnlocked()
      state.lastError = null
      sendJson(res, 200, { ok: true, locked: false, lockedReason: null, ...(warning ? { warning } : {}) })
      return
    }

    if (path === `${ROUTE_PREFIX}/lock` && method === 'POST') {
      if (!guardWrite(req, res)) return
      getStore().lock()
      markLocked('manual')
      sendJson(res, 200, { ok: true, locked: true, lockedReason: 'manual' })
      return
    }

    if (path === `${ROUTE_PREFIX}/vault` && method === 'GET') {
      const payload = buildVaultPayload()
      const store = getStore()
      sendJson(res, 200, { ok: true, source: 'local', locked: store.isLocked(), ...payload })
      return
    }

    if (path === `${ROUTE_PREFIX}/groups` && method === 'GET') {
      const store = getStore()
      const payload = buildVaultPayload()
      sendJson(res, 200, {
        ok: true,
        groups: payload.groups,
        grants: store.grants(),
        counts: payload.counts,
        total: payload.total,
        workspaces: workspaceList()
      })
      return
    }

    if (path === `${ROUTE_PREFIX}/groups/save` && method === 'POST') {
      if (!guardWrite(req, res)) return
      const body = await readJsonBody(req)
      const store = getStore()
      if (Array.isArray(body.groups)) {
        // 分组 id 会直接变成仓库里的目录名；带 /、\ 或 .. 的 id 会写出 secrets/ 之外。
        const invalid = body.groups
          .map((g) => g && g.id)
          .filter((id) => !isSafeGroupId(id))
        if (invalid.length > 0) {
          sendJson(res, 400, {
            ok: false,
            error: `分组 id 不合法（字母或数字开头，只能包含字母、数字、. _ -，最长 64 字符）：${invalid.map((v) => JSON.stringify(v)).join('、')}`
          })
          return
        }
        // 删除一个分组前先确认没有凭证还挂在里面，否则会出现「分组不存在」的孤儿条目。
        const nextIds = new Set(body.groups.filter((g) => g && typeof g.id === 'string').map((g) => g.id))
        const orphans = new Map()
        for (const item of store.list()) {
          if (!nextIds.has(item.group)) orphans.set(item.group, (orphans.get(item.group) ?? 0) + 1)
        }
        if (orphans.size > 0) {
          const detail = [...orphans.entries()].map(([id, n]) => `${id}（${n} 条）`).join('、')
          sendJson(res, 400, { ok: false, error: `这些分组里还有凭证，先把它们改到别的分组再删：${detail}` })
          return
        }
        const next = body.groups
          .filter((g) => g && typeof g.id === 'string' && g.id.length > 0 && g.id.length <= 64)
          .map((g, i) => ({
            id: g.id,
            title: String(g.title ?? g.id).slice(0, 80),
            tier: g.tier === 'shared' ? 'shared' : 'project',
            order: Number.isFinite(g.order) ? g.order : i
          }))
        store.saveGroups(next)
      }
      if (Array.isArray(body.grants)) {
        const ids = new Set(store.groups().map((g) => g.id))
        const grants = body.grants
          .filter((g) => g && ids.has(g.group) && ['read', 'write'].includes(g.level))
          .map((g) => ({ workspace: String(g.workspace), group: String(g.group), level: g.level }))
        store.saveGrants(grants)
      }
      const warning = await commitChange('chore: 更新分组与授权')
      sendJson(res, 200, { ok: true, groups: store.groups(), grants: store.grants(), ...(warning ? { warning } : {}) })
      return
    }

    const revealMatch = path.match(/^\/bws\/secret\/([A-Z][A-Z0-9_]*)\/reveal$/)
    if (revealMatch && method === 'POST') {
      if (!guardWrite(req, res)) return
      const store = getStore()
      if (store.isLocked()) { sendJson(res, 423, { ok: false, error: '金库已锁定，请先解锁' }); return }
      const existing = store.get(revealMatch[1])
      if (!existing || existing.deleted) { sendJson(res, 404, { ok: false, error: '凭证不存在或已删除' }); return }
      const value = store.reveal(revealMatch[1])
      sendJson(res, 200, { ok: true, key: revealMatch[1], value, length: Buffer.byteLength(value) })
      return
    }

    if (path === `${ROUTE_PREFIX}/secrets` && method === 'POST') {
      if (!guardWrite(req, res)) return
      const body = await readJsonBody(req)
      const store = getStore()
      if (store.isLocked()) { sendJson(res, 423, { ok: false, error: '金库已锁定，请先解锁' }); return }
      const key = String(body.key ?? '')
      if (!KEY_RE.test(key)) { sendJson(res, 400, { ok: false, error: '键名需匹配 ^[A-Z][A-Z0-9_]*$' }); return }
      if (isReservedEnvKey(key)) { sendJson(res, 400, { ok: false, error: reservedKeyMessage(key) }); return }
      const existing = store.get(key)
      if (existing && !existing.deleted) { sendJson(res, 409, { ok: false, error: `键名已存在：${key}` }); return }
      const known = store.groups()
      if (known.length === 0) { sendJson(res, 400, { ok: false, error: '还没有分组：请先在「授权」页新建一个分组' }); return }
      const wanted = String(body.group ?? '')
      if (wanted && !known.some((g) => g.id === wanted)) { sendJson(res, 400, { ok: false, error: `没有这个分组：${wanted}` }); return }
      const group = wanted || known[0].id
      const item = store.put({ key, value: String(body.value ?? ''), group, note: String(body.note ?? '') })
      const warning = await commitChange(`feat: add ${key}`)
      sendJson(res, 200, { ok: true, secret: item, ...(warning ? { warning } : {}) })
      return
    }

    const secretMatch = path.match(/^\/bws\/secret\/([A-Z][A-Z0-9_]*)$/)
    if (secretMatch && method === 'POST') {
      if (!guardWrite(req, res)) return
      const body = await readJsonBody(req)
      const store = getStore()
      if (store.isLocked()) { sendJson(res, 423, { ok: false, error: '金库已锁定，请先解锁' }); return }
      const existing = store.get(secretMatch[1])
      if (!existing || existing.deleted) { sendJson(res, 404, { ok: false, error: '凭证不存在或已删除' }); return }
      // 可选乐观锁：调用方带上「我打开编辑框时看到的 revision」，别人先改过就 409。
      // 不带就仍是 last-write-wins（CLI/脚本兼容），面板会带。
      if (body.ifRevision !== undefined && body.ifRevision !== null) {
        const expected = Number(body.ifRevision)
        if (!Number.isFinite(expected) || expected !== existing.revision) {
          sendJson(res, 409, {
            ok: false,
            error: `这条凭证已经被改过（你看到的是 rev ${body.ifRevision}，现在是 rev ${existing.revision}）：请关掉编辑框、刷新后重新修改。`,
            revision: existing.revision
          })
          return
        }
      }
      const patch = {}
      if (body.value !== undefined) patch.value = String(body.value)
      if (body.note !== undefined) patch.note = String(body.note)
      if (body.group !== undefined) {
        if (!store.groups().some((g) => g.id === body.group)) { sendJson(res, 400, { ok: false, error: `没有这个分组：${body.group}` }); return }
        patch.group = String(body.group)
      }
      if (body.newKey !== undefined && body.newKey !== '') {
        const newKey = String(body.newKey)
        if (!KEY_RE.test(newKey)) { sendJson(res, 400, { ok: false, error: '新键名需匹配 ^[A-Z][A-Z0-9_]*$' }); return }
        if (isReservedEnvKey(newKey)) { sendJson(res, 400, { ok: false, error: reservedKeyMessage(newKey) }); return }
        patch.newKey = newKey
      }
      const item = store.update(secretMatch[1], patch)
      const warning = await commitChange(`feat: update ${item.key}`)
      sendJson(res, 200, { ok: true, secret: item, ...(warning ? { warning } : {}) })
      return
    }

    const deleteMatch = path.match(/^\/bws\/secret\/([A-Z][A-Z0-9_]*)\/delete$/)
    if (deleteMatch && method === 'POST') {
      if (!guardWrite(req, res)) return
      const store = getStore()
      if (store.isLocked()) { sendJson(res, 423, { ok: false, error: '金库已锁定，请先解锁' }); return }
      const existing = store.get(deleteMatch[1])
      if (!existing || existing.deleted) { sendJson(res, 404, { ok: false, error: '凭证不存在或已删除' }); return }
      const item = store.remove(deleteMatch[1])
      const warning = await commitChange(`feat: delete ${deleteMatch[1]}`)
      sendJson(res, 200, { ok: true, secret: item, ...(warning ? { warning } : {}) })
      return
    }

    // 面板「运行」页：按分组/键名注入凭证后执行命令。
    //
    // 注意它与 Agent 工具 bws_run 的边界不同：这条路由**不做工作区授权矩阵判定**，
    // 因为面板本身就是「人已经解锁金库后」的管理员界面（同机 + 解锁态 + 自定义头）。
    // 授权矩阵是给 Agent 会话用的：会话身份来自 cwd，而 HTTP 请求没有会话身份。
    // 这条差异在 README「路由」一节里明确写出来，避免被误当成两条等价的入口。
    if (path === `${ROUTE_PREFIX}/run` && method === 'POST') {
      if (!guardWrite(req, res)) return
      const body = await readJsonBody(req)
      const store = getStore()
      if (store.isLocked()) { sendJson(res, 423, { ok: false, error: '金库已锁定，请先解锁' }); return }
      const groupIds = Array.isArray(body.groups) && body.groups.length > 0
        ? body.groups.map(String)
        : (body.group ? [String(body.group)] : null)
      const wanted = Array.isArray(body.keys) && body.keys.length > 0 ? new Set(body.keys.map(String)) : null
      const injected = {}
      for (const item of store.list()) {
        if (wanted) {
          if (!wanted.has(item.key)) continue
        } else if (groupIds && !groupIds.includes(item.group)) {
          continue
        }
        injected[item.key] = store.reveal(item.key)
      }
      const missing = wanted ? [...wanted].filter((key) => !(key in injected)) : []
      if (missing.length > 0) {
        sendJson(res, 400, { ok: false, error: `这些凭证不存在或没有权限：${missing.join('、')}`, missing })
        return
      }
      const command = String(body.command ?? '').trim()
      if (!command) { sendJson(res, 400, { ok: false, error: 'command 不能为空' }); return }

      // 保留键（PATH/LD_PRELOAD…）不进子进程环境：它们只用来改变加载行为，
      // 不该作为凭证承载值；静默跳过并把名字回给面板，避免「注入成功但命令跑不了」。
      const { injectable, reserved } = partitionInjectable(injected)
      const budget = checkEnvBudget(injectable)
      if (!budget.ok) { sendJson(res, 413, { ok: false, error: budget.error, oversized: budget.oversized }); return }

      const useShell = body.shell !== false
      // 超时可由面板传（与 bws_run 工具同一区间：1s–120s，默认 30s）。
      // 以前这里硬编码 120000，面板上跑一条卡住的命令只能干等两分钟。
      const timeoutMs = Math.min(Math.max(Number.parseInt(body.timeoutMs, 10) || 30000, 1000), 120000)
      const started = Date.now()
      const result = useShell
        ? await runDetached(command, injectable, { timeoutMs, maxBytes: 100000 })
        : await runExecFile(command, injectable, { timeoutMs, maxBytes: 100000 })
      sendJson(res, 200, {
        ok: true,
        success: result.exitCode === 0 && !result.error,
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        timedOut: result.timedOut,
        timeoutMs,
        error: result.error,
        truncated: result.truncated,
        skipped: reserved,
        durationMs: Date.now() - started,
        injected: Object.keys(injectable)
      })
      return
    }

    if (path === `${ROUTE_PREFIX}/sync` && method === 'POST') {
      if (!guardWrite(req, res)) return
      const body = await readJsonBody(req)
      const direction = String(body.direction ?? 'push')
      // 拉取同样排进仓库队列：它与「保存凭证触发的提交」并发时会抢同一把 ref lock。
      const result = direction === 'pull' ? await serializeRepoWork(() => syncPull()) : await syncPush()
      sendJson(res, 200, { ok: true, success: result.ok !== false, direction, ...result })
      return
    }

    if (path === `${ROUTE_PREFIX}/remotes/save` && method === 'POST') {
      if (!guardWrite(req, res)) return
      const body = await readJsonBody(req)
      const list = Array.isArray(body.remotes) ? body.remotes : []
      // 内嵌凭据（user:token@host）一律剥掉：config.json 与 .git/config 都不该出现明文 token。
      const stripped = []
      const remotes = list
        .filter((r) => r && typeof r.url === 'string' && /^(https?:\/\/|git@|ssh:\/\/|file:\/\/|\/)/.test(r.url))
        .map((r, i) => {
          const name = String(r.name ?? (i === 0 ? 'origin' : `remote${i}`))
          const safe = git.sanitizeRemoteUrl(r.url)
          if (safe.stripped) stripped.push({ name, url: safe.url })
          return { name, url: safe.url }
        })
      await saveConfig({ remotes })
      const cfg = state.config
      await git.ensureRepo(cfg.repoDir, { branch: cfg.branch })
      for (const r of remotes) await git.setRemote(cfg.repoDir, r.name, r.url)
      // 面板里删掉的远端，本机 git 配置里也要删，否则下次 push 还会推到旧地址
      for (const name of await git.remotes(cfg.repoDir)) {
        if (!remotes.some((r) => r.name === name)) {
          try { await git.removeRemote(cfg.repoDir, name) } catch (err) { console.warn('[dsh-bws] 删除旧远端失败：' + describeFailure(err)) }
        }
      }
      sendJson(res, 200, {
        ok: true,
        remotes,
        ...(stripped.length > 0
          ? {
              credentialsStripped: true,
              warning: 'URL 里的用户名/令牌已移除，不会写入 config.json 或 git 配置；' +
                '推送认证请用本机 git 凭据（credential helper / gh auth setup-git / SSH key）。'
            }
          : {})
      })
      return
    }

    if (path === `${ROUTE_PREFIX}/import-bws` && method === 'POST') {
      if (!guardWrite(req, res)) return
      const store = getStore()
      if (store.isLocked()) { sendJson(res, 423, { ok: false, error: '金库已锁定，请先解锁' }); return }
      const body = await readJsonBody(req).catch(() => ({}))
      const result = await importFromBws(String(body?.group ?? ''))
      const warning = await commitChange('chore: 从 bws 迁移')
      sendJson(res, 200, { ok: true, ...result, ...(warning ? { warning } : {}) })
      return
    }

    if (path === `${ROUTE_PREFIX}/events` && method === 'GET') {
      sendJson(res, 200, { ok: true, events: getStore().events(100) })
      return
    }

    sendJson(res, 404, { ok: false, error: `no route: ${method} ${path}` })
  } catch (err) {
    // 请求体超限是 413（Payload Too Large），不是笼统的 400：客户端应据此改小 payload，
    // 而不是以为请求格式错了。
    if (err instanceof BodyTooLargeError) {
      sendJson(res, 413, {
        ok: false,
        error: `请求体过大（上限 ${Math.round(err.limit / 1024 / 1024)}MB）。大对象请改用文件形态或拆小。`,
        limitBytes: err.limit
      })
      return
    }
    state.lastError = describeFailure(err)
    sendJson(res, 400, { ok: false, error: describeFailure(err) })
  }
}

/** 测试/热重载用：把模块级宿主状态全部复位，允许同一进程重新 apply。 */
function resetHostState () {
  try { state.store?.close?.() } catch {}
  state.store = null
  state.unlockedAt = null
  state.lockedReason = null
  state.config = null
  state.lastSync = null
  state.lastError = null
  lastActivityAt = 0
  sessionStartedAt = 0
  ctxRef = null
  mountedInProcess = false
}

/** 首次 apply 时把 /bws 挂到宿主 webServer；重复 apply 直接跳过。 */
export function apply (ctx, config = {}) {
  if (mountedInProcess) {
    console.warn('[dsh-bws] /bws 路由已在本进程注册过，跳过重复注册')
    return undefined
  }
  ctxRef = ctx
  mountedInProcess = true
  getStore()
  loadConfig().then(() => healGitRemoteCredentials()).catch(() => {})

  let disposeTools = null
  try {
    disposeTools = registerTools(ctx, {
      store: getStore,
      groups: () => getStore().groups(),
      canAccess,
      agentGate,
      workspaceOf,
      resolveWorkspace,
      exec: execWithEnv,
      commit: commitChange
    })
    console.log('[dsh-bws] agent 工具已注册: bws_list, bws_run, bws_grant')
  } catch (err) {
    console.warn('[dsh-bws] agent 工具注册失败：' + describeFailure(err))
  }

  void installSkill()

  const stopAutoLock = startAutoLockTimer()

  try {
    const dispose = ctx.webServer.register({ kind: 'prefix', path: ROUTE_PREFIX, handler: handle })
    return () => {
      try { stopAutoLock?.() } catch {}
      try { disposeTools?.() } catch {}
      disposeTools = null
      if (typeof dispose === 'function') dispose()
      resetHostState()
    }
  } catch (err) {
    if (/duplicate .* route/i.test(String(err?.message ?? err))) {
      console.warn('[dsh-bws] /bws 已被占用，跳过重复注册')
      try { stopAutoLock?.() } catch {}
      // 路由属于另一个已挂载的实例；这里不能复位它的 mountedInProcess 或关掉它的 store。
      return undefined
    }
    mountedInProcess = false
    throw err
  }
}
