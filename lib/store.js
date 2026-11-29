// 本地金库：SQLite 存元数据 + 密文；仓库目录存一份可 git 同步的按条导出。
// 明文只存在于进程内存（unlock 后持有的 key）与一次调用的返回值里。
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { deriveSubkey, hmacHex, isLegacyBlob, newDataKey, open as openBlob, openRaw, seal, sha256Hex } from './crypto.js'
import { isReservedEnvKey, reservedKeyMessage } from './envkeys.js'

export const KEY_RE = /^[A-Z][A-Z0-9_]*$/
export const LEVELS = ['none', 'read', 'write']

// 分组 id 会进入仓库路径 <repo>/secrets/<group>/：禁止 /、\、.. 等能逃出 secrets/ 的字符。
export const GROUP_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

export function isSafeGroupId (id) {
  return typeof id === 'string' && GROUP_RE.test(id)
}

export function assertGroup (id) {
  if (!isSafeGroupId(id)) {
    throw new Error(`分组 id 不合法：${JSON.stringify(id)}（字母或数字开头，只能包含字母、数字、. _ -，最长 64 字符）`)
  }
  return id
}

const VERIFIER_TEXT = 'dsh-bws-vault-v1'
const VERIFIER_AAD = 'dsh-bws/verifier/v2'
const MANIFEST_VERSION = 1
const BLOB_FORMAT = '2'
// 信封加密：口令派生的是 KEK，只用它包裹随机生成的金库密钥（vaultKey）。
// 换口令只换包裹，不碰任何一条密文；第二台机器拉取时也能用同一口令解出 vaultKey。
const WRAP_AAD = 'dsh-bws/vaultkey/v1'

/** 密文 v2 的 AAD：键名 + 分组 + revision 三元组，任何元数据搬运都会导致解密失败。 */
export function blobAad (keyName, groupId, revision) {
  return `dsh-bws/blob/v2|${keyName}|${groupId}|${Number(revision) || 0}`
}

function manifestCanonical (manifest) {
  return JSON.stringify({
    version: manifest.version,
    seq: manifest.seq,
    at: manifest.at,
    digests: manifest.digests,
    items: manifest.items
  })
}

export function nowIso () {
  return new Date().toISOString()
}

export function normalizeLevel (level) {
  return LEVELS.includes(level) ? level : 'none'
}

/** 只校验键名格式（供历史数据读取/导出/清单校验用，不拦保留键名）。 */
export function assertKeyFormat (key) {
  if (typeof key !== 'string' || !KEY_RE.test(key)) {
    throw new Error(`键名不合法：${JSON.stringify(key)}（需 ^[A-Z][A-Z0-9_]*$）`)
  }
  return key
}

/**
 * 写入时校验：格式 + 不能是系统环境变量。
 *
 * 保留键名（PATH / LD_PRELOAD / NODE_OPTIONS…）不禁止**已经存在**于旧库里（那是历史数据，
 * 导出/同步照旧），但新写入、改名、导入都会拒绝：它们只会毁掉注入后的子进程环境。
 */
export function assertKey (key) {
  assertKeyFormat(key)
  if (isReservedEnvKey(key)) throw new Error(reservedKeyMessage(key))
  return key
}

function ensureDir (dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  // 目录可能早已存在（用户先建了、或者上一版用别的 umask 创建）：mkdir 的 mode
  // 对已存在目录不生效，所以显式收紧一次。金库目录里的密文虽然加密，但目录可列
  // 会泄露「有哪些键、哪些项目」（文件名就是分分组/键名）。
  try {
    const mode = fs.statSync(dir).mode & 0o777
    if (mode !== 0o700) fs.chmodSync(dir, 0o700)
  } catch {
    // 权限改不动（例如只读挂载）就保持原样，别让建库失败。
  }
}

/** SQLite 的 -wal / -shm 不受建库时的 mode 控制，打开后统一收紧；目录本身已是 0700。 */
function hardenDbFiles (dbPath) {
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      fs.chmodSync(dbPath + suffix, 0o600)
    } catch {
      // 文件可能还没被创建（例如 -shm 在只读连接下不存在），忽略。
    }
  }
}

/** 打开（必要时创建）一个金库。dbPath 为 SQLite 文件路径。 */
export function openStore (dbPath) {
  ensureDir(path.dirname(dbPath))
  const db = new DatabaseSync(dbPath)
  hardenDbFiles(dbPath)
  db.exec('PRAGMA journal_mode = WAL')
  hardenDbFiles(dbPath)
  db.exec('PRAGMA synchronous = FULL')
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS kdf (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      salt BLOB NOT NULL, n INTEGER NOT NULL, r INTEGER NOT NULL, p INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS groups (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, tier TEXT NOT NULL, ord INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS secrets (
      id TEXT PRIMARY KEY,
      key TEXT NOT NULL UNIQUE,
      group_id TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      blob BLOB,
      value_len INTEGER NOT NULL DEFAULT 0,
      revision INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0,
      deleted_at TEXT
    );
    CREATE INDEX IF NOT EXISTS secrets_group_idx ON secrets(group_id);
    CREATE TABLE IF NOT EXISTS grants (
      workspace TEXT NOT NULL, group_id TEXT NOT NULL, level TEXT NOT NULL,
      PRIMARY KEY (workspace, group_id)
    );
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL,
      action TEXT NOT NULL, secret_key TEXT, detail TEXT
    );
  `)

  let key = null // unlock 后持有数据密钥 Buffer
  let material = null // 解锁时用的凭据（经典库=数据密钥；信封库=KEK，用于写 key 文件）

  function kdfFormat () {
    return api.meta('kdfFormat') === 'envelope' ? 'envelope' : 'classic'
  }

  const api = {
    dbPath,
    close () { try { db.close() } catch {} },
    isLocked () { return key === null },
    kdfFormat,
    /** 数据密钥副本（解密用）。 */
    keySnapshot () { return key ? Buffer.from(key) : null },
    /** 解锁凭据副本：信封库存 KEK，经典库存数据密钥。key 文件写这个。 */
    credentialSnapshot () { return material ? Buffer.from(material) : null },
    unlock (candidate) {
      if (!candidate) throw new Error('金库未解锁')
      if (kdfFormat() === 'envelope') {
        const wrapped = api.meta('vaultKeyWrapped')
        if (!wrapped) throw new Error('信封金库缺少包裹后的金库密钥')
        let dataKey
        try { dataKey = openRaw(candidate, Buffer.from(wrapped, 'base64'), WRAP_AAD) } catch { throw new Error('口令不正确') }
        key = Buffer.from(dataKey)
        material = Buffer.from(candidate)
      } else {
        key = Buffer.from(candidate)
        material = Buffer.from(candidate)
      }
    },
    /** 建新库时生成随机金库密钥，并用口令派生的 KEK 包裹。 */
    setEnvelope (keK) {
      if (key) throw new Error('金库已解锁')
      const dataKey = newDataKey()
      const wrapped = seal(keK, dataKey, WRAP_AAD).toString('base64')
      db.exec('BEGIN')
      try {
        api.setMeta('kdfFormat', 'envelope')
        api.setMeta('vaultKeyWrapped', wrapped)
        api.setMeta('blobFormat', BLOB_FORMAT)
        key = dataKey
        material = Buffer.from(keK)
        api.setVerifier()
        db.exec('COMMIT')
      } catch (err) {
        key = null
        material = null
        db.exec('ROLLBACK')
        throw err
      }
    },
    /**
     * 显式把经典库升级成信封库（一次性重加密；之后换口令只换包裹）。
     * 需要当前口令派生的 KEK == 经典数据密钥。
     */
    upgradeToEnvelope (keK) {
      if (!keK) throw new Error('升级需要当前口令')
      if (kdfFormat() === 'envelope') return { upgraded: false, rows: 0 }
      if (!key) throw new Error('金库未解锁')
      const dataKey = newDataKey()
      const oldKey = key
      const oldMaterial = material
      const rows = db.prepare('SELECT key, group_id, revision, blob FROM secrets WHERE blob IS NOT NULL').all()
      db.exec('BEGIN')
      try {
        const update = db.prepare('UPDATE secrets SET blob = ? WHERE key = ?')
        for (const row of rows) {
          const aad = blobAad(row.key, row.group_id, row.revision)
          const plain = openBlob(key, Buffer.from(row.blob), aad)
          update.run(seal(dataKey, plain, aad), row.key)
        }
        api.setMeta('kdfFormat', 'envelope')
        api.setMeta('vaultKeyWrapped', seal(keK, dataKey, WRAP_AAD).toString('base64'))
        api.setMeta('blobFormat', BLOB_FORMAT)
        key = dataKey
        material = Buffer.from(keK)
        api.setVerifier()
        api.logEvent('upgrade', null, '金库已升级为信封加密')
        db.exec('COMMIT')
      } catch (err) {
        // 内存里的密钥也要回滚，否则库是经典格式、进程却拿着新数据密钥。
        key = oldKey
        material = oldMaterial
        db.exec('ROLLBACK')
        throw err
      }
      return { upgraded: true, rows: rows.length }
    },
    lock () { key = null; material = null },

    // ---- KDF ----
    kdf () {
      const row = db.prepare('SELECT salt, n, r, p, created_at FROM kdf WHERE id = 1').get()
      if (!row) return null
      return {
        salt: Buffer.from(row.salt),
        params: { N: row.n, r: row.r, p: row.p },
        createdAt: row.created_at
      }
    },
    seekdf (salt, params) {
      db.prepare('INSERT OR REPLACE INTO kdf (id, salt, n, r, p, created_at) VALUES (1, ?, ?, ?, ?, ?)')
        .run(Buffer.from(salt), params.N, params.r, params.p, nowIso())
    },

    /** 口令验证锚：与条目无关，空金库也能区分对口令/错口令。 */
    setVerifier () {
      if (!key) throw new Error('金库未解锁')
      db.prepare('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)')
        .run('verifier', seal(key, VERIFIER_TEXT, VERIFIER_AAD).toString('base64'))
      return true
    },
    verifierBlob () {
      const v = api.meta('verifier')
      return v ? Buffer.from(v, 'base64') : null
    },
    /** true=凭据对，false=不对，null=没有锚（旧库，退回按密文探测）。 */
    checkKey (candidate) {
      if (!candidate) return false
      if (kdfFormat() === 'envelope') {
        const wrapped = api.meta('vaultKeyWrapped')
        if (!wrapped) return null
        let dataKey
        try { dataKey = openRaw(candidate, Buffer.from(wrapped, 'base64'), WRAP_AAD) } catch { return false }
        const blob = api.verifierBlob()
        if (!blob) return true
        try { return openBlob(dataKey, blob, VERIFIER_AAD).toString() === VERIFIER_TEXT } catch { return false }
      }
      const blob = api.verifierBlob()
      if (!blob) return null
      try { return openBlob(candidate, blob, VERIFIER_AAD).toString() === VERIFIER_TEXT } catch { return false }
    },

    /**
     * 新机首次拉取时采纳了远端盐，但当时手里还是旧密钥，无法验清单 HMAC。
     * 清单先挂在 meta.pendingManifest；用远端口令解锁成功后必须调这里补验。
     * 校验失败直接抛错，调用方应保持锁定。
     */
    verifyPendingManifest () {
      const clearPending = () => {
        db.exec('BEGIN')
        try {
          api.setMeta('pendingManifest', '')
          api.setMeta('pendingSeq', '')
          api.setMeta('pendingRepo', '')
          api.setMeta('pendingMode', '')
          db.exec('COMMIT')
        } catch (err) {
          db.exec('ROLLBACK')
          throw err
        }
      }
      let raw = api.meta('pendingManifest')
      if (!raw) {
        // 没有待验清单时顺手清掉可能残留的锚点字段，避免过期状态影响下一次拉取。
        if (api.meta('pendingSeq') || api.meta('pendingRepo') || api.meta('pendingMode')) clearPending()
        return { verified: true }
      }
      if (!key) throw new Error('金库未解锁')
      let manifest
      try { manifest = JSON.parse(raw) } catch { throw new Error('待校验的仓库完整性清单损坏。') }
      const repo = api.meta('pendingRepo')
      // 旧版本挂起没有 pendingMode：凡是带 pendingRepo 的挂起都按首次拉取处理（需要重放）。
      const mode = api.meta('pendingMode') || (repo ? 'first' : 'recovery')

      // 经典库跨机换口令后本地还是旧盐：给出可操作的恢复说明，而不是笼统的「口令不正确/校验失败」。
      if (mode === 'first' && repo && kdfFormat() !== 'envelope' && api.kdf()) {
        try {
          const kdfFile = JSON.parse(fs.readFileSync(path.join(repo, 'meta', 'kdf.json'), 'utf8'))
          const remoteSalt = Buffer.from(String(kdfFile.salt), 'base64')
          if (!remoteSalt.equals(api.kdf().salt)) {
            throw new Error('远端经典库已更换口令（KDF 盐不同）：本机挂起的旧密钥无法自动恢复，请清空本地金库后重新拉取（信封库无需重建）。')
          }
        } catch (err) {
          if (err.code === 'ENOENT') throw err
          if (!String(err.message).includes('经典库已更换口令')) throw err
          throw err
        }
      }

      const expected = hmacHex(deriveSubkey(key, 'dsh-bws/manifest/v1'), manifestCanonical(manifest))
      if (expected !== String(manifest.mac)) {
        // 不清 pending：否则下一次解锁就会放过这份未验签的数据（fail closed）。
        // 恢复路径是锁定状态下重新拉取：远端修复后会覆盖 pending，再解锁重验。
        throw new Error('首次拉取的仓库完整性清单校验失败：远端数据可能被篡改。可在锁定状态下重新拉取以更新清单。')
      }
      // 清单通过了：如果数据是在验签前落库的（首次拉取），按已验签清单强制重放一遍，
      // 清掉首次导入可能写入的篡改行；重放使用当前仓库文件，导入前会重新验摘要与 HMAC。
      // 但旧版本挂起没有 pendingMode，无法区分「首拉」与「拉取途中锁定」：
      // 只有当本地状态完全被仓库清单覆盖（没有本地独有的凭证/分组/授权）时才允许重放，
      // 否则静默删除本地未推送数据，按 recovery 处理。
      const explicitMode = api.meta('pendingMode')
      const localCoveredByRepo = () => {
        try {
          const idx = JSON.parse(fs.readFileSync(path.join(repo, 'meta', 'index.json'), 'utf8'))
          const gs = JSON.parse(fs.readFileSync(path.join(repo, 'meta', 'groups.json'), 'utf8'))
          const gr = JSON.parse(fs.readFileSync(path.join(repo, 'meta', 'grants.json'), 'utf8'))
          const normGroups = (list) => (Array.isArray(list) ? list : [])
            .map((g) => ({
              id: String(g.id ?? ''),
              title: String(g.title ?? ''),
              tier: String(g.tier ?? 'project'),
              order: Number(g.order ?? 0)
            }))
            .sort((a, b) => a.id.localeCompare(b.id))
          const normGrants = (list) => (Array.isArray(list) ? list : [])
            .map((x) => ({ workspace: String(x.workspace ?? ''), group: String(x.group ?? ''), level: String(x.level ?? '') }))
            .sort((a, b) => `${a.workspace}|${a.group}`.localeCompare(`${b.workspace}|${b.group}`))
          if (JSON.stringify(normGroups(api.groups())) !== JSON.stringify(normGroups(gs))) return false
          if (JSON.stringify(normGrants(api.grants())) !== JSON.stringify(normGrants(gr))) return false
          const localRows = api.list({ includeDeleted: true })
          const byKey = new Map(localRows.map((row) => [row.key, row]))
          // 必须与仓库的 index 完全相等：本地多一条（未推送的新凭证）或少一条（本地删除）
          // 都说明本地有独立变更，不能拿仓库整份覆盖。
          if (localRows.length !== Object.keys(idx).length) return false
          for (const [key, entry] of Object.entries(idx)) {
            const row = byKey.get(key)
            if (!row) return false
            if (Boolean(entry.deleted) !== Boolean(row.deleted)) return false
            if (String(entry.group ?? 'common') !== String(row.group)) return false
            if (Number(entry.revision) !== Number(row.revision)) return false
            if (!row.deleted) {
              const blob = api.blobOf(row.key)
              if (!blob || sha256Hex(Buffer.from(blob)) !== manifest.items[key]) return false
            }
          }
          return true
        } catch { return false }
      }
      const shouldReplay = Boolean(repo) && (explicitMode === 'first' || (!explicitMode && localCoveredByRepo()))
      let relock = false
      if (shouldReplay) {
        const replay = api.importFrom(repo, { forceData: true })
        // 远端在挂起期间合法轮换了口令：本地 kdf 已换成远端的新包裹，
        // 当前会话手里的还是旧 KEK，必须锁定后用新口令重新解锁。
        relock = Boolean(replay.saltAdopted)
      }
      const seq = Number(api.meta('pendingSeq')) || 0
      clearPending()
      if (seq > 0) {
        if (shouldReplay) {
          // 重放已经把回滚锚点重置为已验签的真实 seq（forceData 会跳过旧 seq 检查）。
          api.setMeta('repoSeq', String(seq))
        } else {
          // 恢复模式没有重放，不能把可信锚点无条件降低。
          const current = Number(api.meta('repoSeq')) || 0
          if (seq > current) api.setMeta('repoSeq', String(seq))
        }
      }
      return { verified: true, relock }
    },

    /** 把所有 v1 密文原位升级成 v2（不 bump revision）；已经升级过则直接返回 0。 */
    migrateBlobFormat () {
      if (!key) throw new Error('金库未解锁')
      if (api.meta('blobFormat') === BLOB_FORMAT) return 0
      const rows = db.prepare('SELECT key, group_id, revision, blob FROM secrets WHERE blob IS NOT NULL').all()
      const update = db.prepare('UPDATE secrets SET blob = ? WHERE key = ?')
      db.exec('BEGIN')
      try {
        for (const row of rows) {
          const blob = Buffer.from(row.blob)
          if (!isLegacyBlob(blob)) continue
          const plain = openBlob(key, blob)
          update.run(seal(key, plain, blobAad(row.key, row.group_id, row.revision)), row.key)
        }
        api.setMeta('blobFormat', BLOB_FORMAT)
        if (!api.meta('verifier')) api.setVerifier()
        db.exec('COMMIT')
      } catch (err) {
        db.exec('ROLLBACK')
        throw err
      }
      return rows.length
    },

    // ---- meta ----
    meta (k) {
      const row = db.prepare('SELECT v FROM meta WHERE k = ?').get(String(k))
      return row ? row.v : null
    },
    setMeta (k, v) {
      db.prepare('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)').run(String(k), String(v))
    },

    // ---- 分组 / 授权 ----
    groups () {
      return db.prepare('SELECT id, title, tier, ord FROM groups ORDER BY ord, id').all()
        .map((r) => ({ id: r.id, title: r.title, tier: r.tier, order: r.ord }))
    },
    saveGroups (list, { transaction = true } = {}) {
      const ids = list.map((g) => g?.id)
      for (const id of ids) assertGroup(id)
      if (new Set(ids).size !== ids.length) throw new Error('分组 id 不能重复')
      if (transaction) db.exec('BEGIN')
      try {
        db.prepare('DELETE FROM groups').run()
        const ins = db.prepare('INSERT INTO groups (id, title, tier, ord) VALUES (?, ?, ?, ?)')
        list.forEach((g, i) => {
          ins.run(String(g.id), String(g.title ?? g.id), g.tier === 'shared' ? 'shared' : 'project',
            Number.isFinite(g.order) ? g.order : i)
        })
        api.setMeta('groupsRevision', String((Number(api.meta('groupsRevision')) || 0) + 1))
        api.setMeta('groupsUpdatedAt', nowIso())
        if (transaction) db.exec('COMMIT')
      } catch (err) {
        if (transaction) db.exec('ROLLBACK')
        throw err
      }
    },
    grants () {
      return db.prepare('SELECT workspace, group_id, level FROM grants ORDER BY workspace, group_id').all()
        .map((r) => ({ workspace: r.workspace, group: r.group_id, level: r.level }))
    },
    saveGrants (list, { transaction = true } = {}) {
      const rows = []
      const seen = new Set()
      for (const g of list) {
        const level = normalizeLevel(g.level)
        if (level === 'none' || !g.workspace || !g.group) continue
        const key = `${g.workspace}\u0000${g.group}`
        if (seen.has(key)) throw new Error(`同一工作区的同一分组不能重复授权：${g.workspace} / ${g.group}`)
        seen.add(key)
        rows.push([String(g.workspace), String(g.group), level])
      }
      if (transaction) db.exec('BEGIN')
      try {
        db.prepare('DELETE FROM grants').run()
        const ins = db.prepare('INSERT INTO grants (workspace, group_id, level) VALUES (?, ?, ?)')
        for (const row of rows) ins.run(...row)
        api.setMeta('grantsRevision', String((Number(api.meta('grantsRevision')) || 0) + 1))
        api.setMeta('grantsUpdatedAt', nowIso())
        if (transaction) db.exec('COMMIT')
      } catch (err) {
        if (transaction) db.exec('ROLLBACK')
        throw err
      }
    },

    // ---- 凭证 ----
    list ({ includeDeleted = false } = {}) {
      const sql = includeDeleted
        ? 'SELECT id, key, group_id, note, value_len, revision, created_at, updated_at, deleted, deleted_at FROM secrets ORDER BY key'
        : 'SELECT id, key, group_id, note, value_len, revision, created_at, updated_at, deleted, deleted_at FROM secrets WHERE deleted = 0 ORDER BY key'
      return db.prepare(sql).all().map((r) => ({
        id: r.id,
        key: r.key,
        group: r.group_id,
        note: r.note,
        valueLength: r.value_len,
        revision: r.revision,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        deleted: r.deleted === 1,
        deletedAt: r.deleted_at
      }))
    },
    get (keyName) {
      const r = db.prepare('SELECT * FROM secrets WHERE key = ?').get(String(keyName))
      if (!r) return null
      return {
        id: r.id,
        key: r.key,
        group: r.group_id,
        note: r.note,
        valueLength: r.value_len,
        revision: r.revision,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        deleted: r.deleted === 1,
        deletedAt: r.deleted_at
      }
    },
    blobOf (keyName) {
      const r = db.prepare('SELECT blob FROM secrets WHERE key = ? AND deleted = 0').get(String(keyName))
      return r ? r.blob : null
    },
    /**
     * 换口令时只做一件事：把每条密文用新密钥重新封装一遍。
     * 调用方负责新盐/新参数与落盘、提交；这里保证原子（失败回滚）。
     */
    rotate (newKey, newSalt, params) {
      if (!key) throw new Error('金库未解锁')
      if (kdfFormat() === 'envelope') {
        // 信封库：只把 vaultKey 用新 KEK 重新包裹，密文一条都不动，换口令是 O(1)。
        const wrapped = seal(newKey, key, WRAP_AAD)
        db.exec('BEGIN')
        try {
          if (newSalt && params) {
            db.prepare('INSERT OR REPLACE INTO kdf (id, salt, n, r, p, created_at) VALUES (1, ?, ?, ?, ?, ?)')
              .run(Buffer.from(newSalt), params.N, params.r, params.p, nowIso())
          }
          api.setMeta('vaultKeyWrapped', wrapped.toString('base64'))
          db.exec('COMMIT')
        } catch (err) {
          db.exec('ROLLBACK')
          throw err
        }
        material = Buffer.from(newKey)
        api.setVerifier()
        api.logEvent('rotate', null, '金库密钥已用新口令重新包裹')
        return 0
      }
      const rows = db.prepare('SELECT key, group_id, revision, blob FROM secrets WHERE blob IS NOT NULL').all()
      const update = db.prepare('UPDATE secrets SET blob = ? WHERE key = ?')
      db.exec('BEGIN')
      try {
        for (const row of rows) {
          const aad = blobAad(row.key, row.group_id, row.revision)
          const plain = openBlob(key, Buffer.from(row.blob), aad)
          update.run(seal(newKey, plain, aad), row.key)
        }
        if (newSalt && params) {
          db.prepare('INSERT OR REPLACE INTO kdf (id, salt, n, r, p, created_at) VALUES (1, ?, ?, ?, ?, ?)')
            .run(Buffer.from(newSalt), params.N, params.r, params.p, nowIso())
        }
        db.exec('COMMIT')
      } catch (err) {
        db.exec('ROLLBACK')
        throw err
      }
      key = Buffer.from(newKey)
      material = Buffer.from(newKey)
      api.setVerifier()
      api.setMeta('blobFormat', BLOB_FORMAT)
      api.logEvent('rotate', null, `${rows.length} 条密文已换钥`)
      return rows.length
    },

    reveal (keyName) {
      if (!key) throw new Error('金库未解锁')
      const row = api.get(keyName)
      if (!row || row.deleted) throw new Error(`凭证不存在：${keyName}`)
      const blob = api.blobOf(keyName)
      if (!blob) throw new Error(`凭证不存在：${keyName}`)
      return openBlob(key, blob, blobAad(row.key, row.group, row.revision))
    },
    put ({ key: keyName, value, group, note }) {
      if (!key) throw new Error('金库未解锁')
      assertKey(keyName)
      const groupId = assertGroup(String(group ?? 'common'))
      const ts = nowIso()
      const existing = api.get(keyName)
      if (existing) {
        const revision = existing.revision + 1
        db.prepare('UPDATE secrets SET group_id = ?, note = ?, blob = ?, value_len = ?, revision = ?, updated_at = ?, deleted = 0, deleted_at = NULL WHERE key = ?')
          .run(groupId, String(note ?? existing.note ?? ''), seal(key, value, blobAad(keyName, groupId, revision)), Buffer.byteLength(String(value)), revision, ts, keyName)
        api.logEvent('update', keyName, `group=${groupId} rev=${revision}`)
        return api.get(keyName)
      }
      db.prepare(`INSERT INTO secrets (id, key, group_id, note, blob, value_len, revision, created_at, updated_at, deleted, deleted_at)
                  VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, 0, NULL)`)
        .run(randomUUID(), keyName, groupId, String(note ?? ''), seal(key, value, blobAad(keyName, groupId, 1)), Buffer.byteLength(String(value)), ts, ts)
      api.logEvent('create', keyName, `group=${groupId}`)
      return api.get(keyName)
    },
    update (keyName, patch = {}) {
      if (!key) throw new Error('金库未解锁')
      const existing = api.get(keyName)
      if (!existing) throw new Error(`凭证不存在：${keyName}`)
      if (existing.deleted) throw new Error(`凭证已删除，不能再修改：${keyName}`)
      const nextKey = patch.newKey ? assertKey(patch.newKey) : keyName
      if (nextKey !== keyName && api.get(nextKey)) {
        const clash = api.get(nextKey)
        throw new Error(clash.deleted
          ? `键名被一条已删除的凭证占着：${nextKey}（先新建同名凭证复活它，或换一个键名）`
          : `键名已存在：${nextKey}`)
      }
      if (patch.group !== undefined) assertGroup(String(patch.group))
      const ts = nowIso()
      const revision = existing.revision + 1
      const currentBlob = db.prepare('SELECT blob FROM secrets WHERE key = ?').get(keyName).blob
      // AAD 绑定了键名/分组/revision，所以哪怕只改备注或改名，也必须用新上下文重新封装。
      const plain = patch.value !== undefined
        ? String(patch.value)
        : openBlob(key, currentBlob, blobAad(existing.key, existing.group, existing.revision))
      const nextGroup = patch.group ?? existing.group
      db.prepare('UPDATE secrets SET key = ?, group_id = ?, note = ?, blob = ?, value_len = ?, revision = ?, updated_at = ? WHERE key = ?')
        .run(nextKey, nextGroup, patch.note ?? existing.note, seal(key, plain, blobAad(nextKey, nextGroup, revision)), Buffer.byteLength(plain), revision, ts, keyName)
      api.logEvent('update', nextKey, `rev=${revision}${nextKey !== keyName ? ` renamed-from=${keyName}` : ''}`)
      return api.get(nextKey)
    },
    remove (keyName) {
      const existing = api.get(keyName)
      if (!existing) throw new Error(`凭证不存在：${keyName}`)
      const ts = nowIso()
      db.prepare('UPDATE secrets SET deleted = 1, deleted_at = ?, revision = revision + 1, blob = NULL, value_len = 0, updated_at = ? WHERE key = ?')
        .run(ts, ts, keyName)
      api.logEvent('delete', keyName, '')
      return api.get(keyName)
    },

    // ---- 事件 ----
    logEvent (action, secretKey, detail) {
      db.prepare('INSERT INTO events (at, action, secret_key, detail) VALUES (?, ?, ?, ?)')
        .run(nowIso(), String(action), secretKey ? String(secretKey) : null, detail ? String(detail) : null)
    },
    events (limit = 100) {
      return db.prepare('SELECT id, at, action, secret_key, detail FROM events ORDER BY id DESC LIMIT ?').all(Number(limit) || 100)
        .map((r) => ({ id: r.id, at: r.at, action: r.action, key: r.secret_key, detail: r.detail }))
    },

    // ---- 仓库导出 / 导入 ----
    exportTo (repoDir) {
      if (!key) throw new Error('金库已锁定：无法生成仓库完整性清单，请先解锁再同步')
      const metaDir = path.join(repoDir, 'meta')
      const secretsDir = path.join(repoDir, 'secrets')
      ensureDir(metaDir)
      ensureDir(secretsDir)
      const fileDigests = {}
      const writeMeta = (name, text) => {
        fs.writeFileSync(path.join(metaDir, name), text)
        fileDigests[name] = sha256Hex(Buffer.from(text))
        return text
      }

      const kdfInfo = api.kdf()
      if (!kdfInfo) throw new Error('金库尚未初始化')
      const format = kdfFormat()
      writeMeta('kdf.json', JSON.stringify({
        version: 1,
        algo: 'scrypt+aes-256-gcm',
        format,
        salt: kdfInfo.salt.toString('base64'),
        N: kdfInfo.params.N,
        r: kdfInfo.params.r,
        p: kdfInfo.params.p,
        createdAt: kdfInfo.createdAt,
        verifier: api.meta('verifier') || null,
        ...(format === 'envelope' ? { vaultKeyWrapped: api.meta('vaultKeyWrapped') || null } : {})
      }, null, 2) + '\n')
      writeMeta('groups.json', JSON.stringify(api.groups(), null, 2) + '\n')
      writeMeta('grants.json', JSON.stringify(api.grants(), null, 2) + '\n')
      // 分组/授权的多机合并需要版本号；单独放 meta 文件，旧版本读 groups.json 仍然不受影响。
      writeMeta('groups.meta.json', JSON.stringify({
        revision: Number(api.meta('groupsRevision')) || 0,
        updatedAt: api.meta('groupsUpdatedAt') || null
      }, null, 2) + '\n')
      writeMeta('grants.meta.json', JSON.stringify({
        revision: Number(api.meta('grantsRevision')) || 0,
        updatedAt: api.meta('grantsUpdatedAt') || null
      }, null, 2) + '\n')

      const rows = api.list({ includeDeleted: true })
      const index = {}
      const written = []
      const removed = []
      const live = new Set()
      const items = {}
      for (const row of rows) {
        // 旧库或手改的仓库可能带非法键名/分组；宁可直接报错，也不能把文件写到 secrets/ 之外。
        // 这里只校验格式：保留键名（PATH 之类）是历史数据，导出/同步不该因此整仓失败。
        assertKeyFormat(row.key)
        assertGroup(row.group)
        index[row.key] = {
          id: row.id,
          group: row.group,
          note: row.note,
          revision: row.revision,
          updatedAt: row.updatedAt,
          valueLength: row.valueLength,
          deleted: row.deleted
        }
        const dir = path.join(secretsDir, row.group)
        const file = path.join(dir, `${row.key}.enc`)
        if (row.deleted) {
          if (fs.existsSync(file)) { fs.unlinkSync(file); removed.push(file) }
          continue
        }
        ensureDir(dir)
        const blob = api.blobOf(row.key)
        if (!blob) continue
        const bytes = Buffer.from(blob)
        fs.writeFileSync(file, bytes, { mode: 0o600 })
        written.push(file)
        live.add(`${row.group}/${row.key}`)
        items[row.key] = sha256Hex(bytes)
      }
      for (const g of fs.readdirSync(secretsDir, { withFileTypes: true })) {
        if (!g.isDirectory()) continue
        for (const f of fs.readdirSync(path.join(secretsDir, g.name))) {
          if (!f.endsWith('.enc')) continue
          const rel = `${g.name}/${f.slice(0, -4)}`
          if (!live.has(rel)) {
            fs.unlinkSync(path.join(secretsDir, g.name, f))
            removed.push(`${rel}.enc`)
          }
        }
      }
      writeMeta('index.json', JSON.stringify(index, null, 2) + '\n')

      // 仓库清单：把 meta 文件与每条密文的摘要放进一个用主密钥 HMAC 的文件。
      // 远端/仓库只能改文件，改不了 mac；导入前先验清单，能挡住替换、伪造 revision 和重放旧快照。
      const seq = (Number(api.meta('repoSeq')) || 0) + 1
      const manifest = {
        version: MANIFEST_VERSION,
        seq,
        at: nowIso(),
        digests: {
          kdf: fileDigests['kdf.json'],
          groups: fileDigests['groups.json'],
          grants: fileDigests['grants.json'],
          groupsMeta: fileDigests['groups.meta.json'],
          grantsMeta: fileDigests['grants.meta.json'],
          index: fileDigests['index.json']
        },
        items
      }
      manifest.mac = hmacHex(deriveSubkey(key, 'dsh-bws/manifest/v1'), manifestCanonical(manifest))
      fs.writeFileSync(path.join(metaDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
      api.setMeta('repoSeq', String(seq))
      api.setMeta('manifestSeen', '1')
      return { written, removed, count: rows.length, seq }
    },

    importFrom (repoDir, options = {}) {
      // 锁定状态只能刷新清单；即使调用方漏传，也不能在验签前写数据。
      const manifestOnly = Boolean(options.manifestOnly) || api.isLocked()
      const forceData = Boolean(options.forceData)
      const metaDir = path.join(repoDir, 'meta')
      const readJson = (p, fallback) => {
        try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return fallback }
      }
      const readRaw = (p) => {
        try { return fs.readFileSync(p, 'utf8') } catch { return null }
      }

      // ---- 1. 完整性清单：先验清单，再改本地任何状态 ----
      const manifestRaw = readRaw(path.join(metaDir, 'manifest.json'))
      let manifest = null
      if (manifestRaw !== null) {
        try { manifest = JSON.parse(manifestRaw) } catch { throw new Error('仓库完整性清单无法解析：可能被篡改。') }
        const manifestSeq = Number(manifest?.seq)
        if (!manifest || manifest.version !== MANIFEST_VERSION || !manifest.digests || !manifest.items ||
            !manifest.mac || !Number.isSafeInteger(manifestSeq) || manifestSeq <= 0) {
          throw new Error('仓库完整性清单格式不对：可能被篡改。')
        }
        const localSeq = Number(api.meta('repoSeq')) || 0
        // 锁定恢复允许重新采纳一份更低 seq 的清单（旧实现可能已把 pendingSeq 推进过头）；
        // 该清单在解锁时仍要过 HMAC，没通过之前不会成为可信状态。
        if (!manifestOnly && !forceData && manifestSeq < localSeq) {
          throw new Error(`仓库清单比本机旧（seq ${manifestSeq} < ${localSeq}）：可能被回滚，已拒绝拉取。`)
        }
      } else if (api.meta('manifestSeen') === '1') {
        // 见过清单之后突然没有清单，按降级篡改处理；首次拉旧仓库时没有清单是合法的。
        throw new Error('仓库缺少完整性清单（meta/manifest.json）：可能被降级篡改，已拒绝拉取。')
      }

      const kdfRaw = readRaw(path.join(metaDir, 'kdf.json'))
      const kdfFile = kdfRaw === null ? null : (() => {
        try { return JSON.parse(kdfRaw) } catch { return null }
      })()
      const localKdf = api.kdf()
      const localFormat = kdfFormat()
      const remoteFormat = kdfFile ? (kdfFile.format === 'envelope' ? 'envelope' : 'classic') : null
      const remoteSalt = kdfFile ? Buffer.from(String(kdfFile.salt), 'base64') : null
      const localCount = api.list({ includeDeleted: true }).length
      const hasLocalState = localCount > 0 || api.groups().length > 0 || api.grants().length > 0
      const saltDiff = Boolean(kdfFile && localKdf && remoteSalt &&
        localKdf.salt.toString('base64') !== remoteSalt.toString('base64'))
      let adoptRemoteKdf = false
      let adoptFormat = false
      let relock = false
      if (kdfFile) {
        if (remoteFormat === 'envelope' && !kdfFile.vaultKeyWrapped) {
          throw new Error('仓库 kdf.json 缺少 vaultKeyWrapped：信封金库不完整，已拒绝拉取。')
        }
        if (!localKdf) {
          adoptRemoteKdf = true
          adoptFormat = true
          relock = true
        } else if (remoteFormat !== localFormat) {
          if (hasLocalState) {
            throw new Error(`仓库加密格式（${remoteFormat}）与本地（${localFormat}）不一致：不能直接合并。请先清空本地金库再拉取，或用支持信封加密的版本重新导出仓库。`)
          }
          adoptRemoteKdf = true
          adoptFormat = true
          relock = true
        } else if (saltDiff) {
          if (localFormat === 'classic') {
            // 经典库的数据密钥就是口令派生密钥，盐不同 = 另一把密钥；本地有条目就不能合并。
            if (hasLocalState) {
              throw new Error('仓库与本地金库的盐不一致：这看起来是另一个金库（本地已有凭证/分组/授权配置）。先清空本地金库再拉取。')
            }
            adoptRemoteKdf = true
            relock = true
          } else {
            // 信封库换口令只换包裹，金库密钥不变：清单验过后可以安全采纳远端 kdf。
            adoptRemoteKdf = true
            relock = true
          }
        }
      }

      let deferHmac = false
      if (manifest) {
        const verifyDigest = (label, raw, expected) => {
          if (!raw) throw new Error(`仓库缺少文件：${label}`)
          if (!expected || sha256Hex(Buffer.from(raw)) !== expected) {
            throw new Error(`仓库文件与完整性清单不一致：${label} 可能被篡改。`)
          }
        }
        verifyDigest('meta/kdf.json', kdfRaw, manifest.digests.kdf)
        verifyDigest('meta/groups.json', readRaw(path.join(metaDir, 'groups.json')), manifest.digests.groups)
        verifyDigest('meta/grants.json', readRaw(path.join(metaDir, 'grants.json')), manifest.digests.grants)
        verifyDigest('meta/groups.meta.json', readRaw(path.join(metaDir, 'groups.meta.json')), manifest.digests.groupsMeta)
        verifyDigest('meta/grants.meta.json', readRaw(path.join(metaDir, 'grants.meta.json')), manifest.digests.grantsMeta)
        const indexRaw = readRaw(path.join(metaDir, 'index.json'))
        verifyDigest('meta/index.json', indexRaw, manifest.digests.index)
        let indexForVerify
        try { indexForVerify = JSON.parse(indexRaw) } catch { throw new Error('仓库索引无法解析：可能被篡改。') }
        for (const [keyName, entry] of Object.entries(indexForVerify)) {
          if (!entry || entry.deleted) continue
          assertKeyFormat(keyName)
          assertGroup(String(entry.group ?? 'common'))
          const expected = manifest.items[keyName]
          if (!expected) throw new Error(`完整性清单缺少密文摘要：${keyName}`)
          const file = path.join(repoDir, 'secrets', String(entry.group ?? 'common'), `${keyName}.enc`)
          let bytes
          try { bytes = fs.readFileSync(file) } catch { throw new Error(`仓库缺少密文文件：${keyName}`) }
          if (sha256Hex(bytes) !== expected) throw new Error(`密文与完整性清单不一致：${keyName} 可能被替换。`)
        }

        // 有解锁密钥且格式一致时先尝试验 HMAC（信封库换口令后金库密钥不变，能直接验过）。
        // 验不过且本地已有数据 = 不是同一个金库，直接拒绝；本地为空 = 可能是新机首拉，挂起等解锁补验。
        let hmacOk = false
        const canTry = Boolean(key) && remoteFormat === localFormat
        if (canTry) {
          const expected = hmacHex(deriveSubkey(key, 'dsh-bws/manifest/v1'), manifestCanonical(manifest))
          if (expected === String(manifest.mac)) hmacOk = true
          else if (hasLocalState) throw new Error('仓库完整性清单校验失败：仓库可能被篡改。')
        }
        // 注意：这里不直接落 pendingManifest，等下方确定 deferHmac 后统一写。
        deferHmac = !hmacOk
      }

      if (manifestOnly) {
        // 锁定状态下的恢复拉取：只刷新待验清单，绝不改 kdf/分组/凭证。
        // 否则远端整仓替换可以在「解锁验 HMAC 之前」把本地 kdf 换掉，导致原金库再也解不开。
        if (!manifest) throw new Error('仓库缺少完整性清单，无法恢复。')
        if (!api.isLocked()) throw new Error('清单恢复拉取只能在锁定状态下进行。')
        const hadPending = Boolean(api.meta('pendingManifest'))
        if (!hadPending) {
          // 拉取途中被锁定：没有此前的挂起项，说明这是被中断的全量拉取。
          // 直接中止，不生成 recovery 挂起（否则解锁时需要本地密钥去验一个可能属于别的金库的清单）。
          throw new Error('拉取过程中金库被锁定，本次拉取已中止；请解锁后重新拉取。')
        }
        db.exec('BEGIN')
        try {
          api.setMeta('manifestSeen', '1')
          api.setMeta('pendingSeq', String(Number(manifest.seq)))
          api.setMeta('pendingRepo', repoDir)
          api.setMeta('pendingManifest', JSON.stringify(manifest))
          db.exec('COMMIT')
        } catch (err) {
          db.exec('ROLLBACK')
          throw err
        }
        return { manifestOnly: true, relock: true, manifestPending: true, manifestSeq: Number(manifest.seq) }
      }

      if (forceData && (!manifest || deferHmac)) {
        throw new Error('清单尚未通过 HMAC 校验，不能重放数据。')
      }

      // 从这里开始改本地库：验签已在上面完成，但新机/格式切换时 HMAC 还没验。
      // 整段放进一个事务，任何写入失败都回滚，绝不留下「半套远端数据」。
      db.exec('BEGIN')
      try {
      if (forceData) {
        // 重放：此前可能已把未验签的远端数据写进本地，先清空再按验签后的仓库重建。
        db.exec('DELETE FROM secrets')
        db.exec('DELETE FROM groups')
        db.exec('DELETE FROM grants')
      }
      if (kdfFile && adoptRemoteKdf) {
        api.seekdf(Buffer.from(String(kdfFile.salt), 'base64'), { N: kdfFile.N, r: kdfFile.r, p: kdfFile.p })
        if (remoteFormat === 'envelope') {
          api.setMeta('kdfFormat', 'envelope')
          api.setMeta('vaultKeyWrapped', String(kdfFile.vaultKeyWrapped))
          api.setMeta('blobFormat', BLOB_FORMAT)
        } else if (adoptFormat) {
          // 本地空库加入经典仓库：退回经典格式，避免留着对不上远端密钥的包裹。
          api.setMeta('kdfFormat', 'classic')
          api.setMeta('vaultKeyWrapped', '')
          // 本次 setup 可能已写过 blobFormat='2'；经典仓库的密文是 v1，必须让
          // 下一次解锁的 migrateBlobFormat 重新跑一遍。
          api.setMeta('blobFormat', '')
        }
      }
      if (kdfFile) {
        // 采纳远端 kdf 之后，本机的 verifier 是用旧凭据写的，必须换成远端的，
        // 否则下一次 unlock 会用旧锚校验新密钥，永远 401。远端没有 verifier 时清空，
        // 退回「用首条密文探测」的旧语义，避免本机旧锚把正确口令判成错。
        if (adoptRemoteKdf) {
          api.setMeta('verifier', kdfFile.verifier ? String(kdfFile.verifier) : '')
        } else if (kdfFile.verifier && !api.meta('verifier')) {
          api.setMeta('verifier', String(kdfFile.verifier))
        }
      }
      const groups = readJson(path.join(metaDir, 'groups.json'), null)
      const groupsMeta = readJson(path.join(metaDir, 'groups.meta.json'), null)
      const remoteGroupsRev = Number(groupsMeta?.revision) || 0
      const remoteGroupsAt = Date.parse(groupsMeta?.updatedAt || '') || 0
      const localGroupsRev = Number(api.meta('groupsRevision')) || 0
      const localGroupsAt = Date.parse(api.meta('groupsUpdatedAt') || '') || 0
      const groupsNewer = remoteGroupsRev > localGroupsRev ||
        (remoteGroupsRev === localGroupsRev && remoteGroupsRev > 0 && remoteGroupsAt > localGroupsAt)
      // 旧仓库没有 meta：保持旧语义，只在本地还没有分组时整份采纳。
      const adoptGroups = Array.isArray(groups) && (forceData || groupsNewer || (remoteGroupsRev === 0 && api.groups().length === 0))
      if (adoptGroups) {
        const safe = groups.filter((g) => g && isSafeGroupId(g.id))
        api.saveGroups(safe, { transaction: false })
        // 采纳远端版本后，本地版本号要跟远端一致（不能因为导入就比远端还新）。
        const adoptedRev = remoteGroupsRev > 0 ? remoteGroupsRev : (Number(api.meta('groupsRevision')) || 1)
        api.setMeta('groupsRevision', String(adoptedRev))
        api.setMeta('groupsUpdatedAt', groupsMeta?.updatedAt || nowIso())
      }

      const index = readJson(path.join(metaDir, 'index.json'), {})
      let added = 0
      let updated = 0
      let deleted = 0
      let skipped = 0
      const knownGroups = new Set(api.groups().map((g) => g.id))
      const unknownGroups = new Set()
      for (const [keyName, entry] of Object.entries(index)) {
        if (!entry || typeof entry !== 'object') continue
        if (!KEY_RE.test(keyName) || !isSafeGroupId(String(entry.group ?? 'common'))) { skipped += 1; continue }
        const entryGroup = String(entry.group ?? 'common')
        if (!knownGroups.has(entryGroup)) unknownGroups.add(entryGroup)
        const local = api.get(keyName)
        const remoteRev = Number(entry.revision) || 0
        if (local) {
          const localAt = Date.parse(local.updatedAt || '') || 0
          const remoteAt = Date.parse(entry.updatedAt || '') || 0
          if (remoteRev < local.revision) { skipped += 1; continue }
          // 同一版本号（例如两边各改一次都从 2 → 3）时用 updatedAt 决胜。
          if (remoteRev === local.revision && remoteAt <= localAt) { skipped += 1; continue }
        }
        if (entry.deleted) {
          db.prepare(`INSERT INTO secrets (id, key, group_id, note, blob, value_len, revision, created_at, updated_at, deleted, deleted_at)
                      VALUES (?, ?, ?, ?, NULL, 0, ?, ?, ?, 1, ?)
                      ON CONFLICT(key) DO UPDATE SET deleted = 1, blob = NULL, value_len = 0, revision = excluded.revision, updated_at = excluded.updated_at, deleted_at = excluded.deleted_at`)
            .run(entry.id || randomUUID(), keyName, entry.group || 'common', entry.note || '',
              remoteRev, entry.updatedAt || nowIso(), entry.updatedAt || nowIso(), entry.updatedAt || nowIso())
          deleted += 1
          continue
        }
        const file = path.join(repoDir, 'secrets', entry.group || 'common', `${keyName}.enc`)
        if (!fs.existsSync(file)) { skipped += 1; continue }
        const blob = fs.readFileSync(file)
        const len = Number(entry.valueLength) || 0
        if (local) {
          db.prepare('UPDATE secrets SET group_id = ?, note = ?, blob = ?, value_len = ?, revision = ?, updated_at = ?, deleted = 0, deleted_at = NULL WHERE key = ?')
            .run(entry.group || 'common', entry.note || '', blob, len, remoteRev, entry.updatedAt || nowIso(), keyName)
          updated += 1
        } else {
          db.prepare(`INSERT INTO secrets (id, key, group_id, note, blob, value_len, revision, created_at, updated_at, deleted, deleted_at)
                      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL)`)
            .run(entry.id || randomUUID(), keyName, entry.group || 'common', entry.note || '', blob, len,
              remoteRev, entry.updatedAt || nowIso(), entry.updatedAt || nowIso())
          added += 1
        }
      }
      // 凭证引用了本地不存在的分组（例如另一台机器刚建组就写入，分组还没同步过来）：
      // 自动补建，否则会留下孤儿凭证，让后续 groups/save 的孤儿检查一直 400。
      if (unknownGroups.size > 0) {
        const existing = api.groups()
        const extras = [...unknownGroups].map((id, i) => ({ id, title: id, tier: 'project', order: existing.length + i }))
        api.saveGroups([...existing, ...extras], { transaction: false })
      }
      const remoteGrants = readJson(path.join(metaDir, 'grants.json'), null)
      const grantsMeta = readJson(path.join(metaDir, 'grants.meta.json'), null)
      const remoteGrantsRev = Number(grantsMeta?.revision) || 0
      const remoteGrantsAt = Date.parse(grantsMeta?.updatedAt || '') || 0
      const localGrantsRev = Number(api.meta('grantsRevision')) || 0
      const localGrantsAt = Date.parse(api.meta('grantsUpdatedAt') || '') || 0
      const grantsNewer = remoteGrantsRev > localGrantsRev ||
        (remoteGrantsRev === localGrantsRev && remoteGrantsRev > 0 && remoteGrantsAt > localGrantsAt)
      const adoptGrants = Array.isArray(remoteGrants) && (forceData || grantsNewer || (remoteGrantsRev === 0 && api.grants().length === 0))
      if (adoptGrants) {
        const groupIds = new Set(api.groups().map((g) => g.id))
        api.saveGrants(remoteGrants.filter((g) => g && groupIds.has(String(g.group))), { transaction: false })
        const adoptedRev = remoteGrantsRev > 0 ? remoteGrantsRev : (Number(api.meta('grantsRevision')) || 1)
        api.setMeta('grantsRevision', String(adoptedRev))
        api.setMeta('grantsUpdatedAt', grantsMeta?.updatedAt || nowIso())
      }
      if (manifest) {
        api.setMeta('manifestSeen', '1')
        if (deferHmac) {
          // HMAC 没验之前不推进回滚锚点，避免伪造的大 seq 把后续合法清单挡成「比本机旧」。
          api.setMeta('pendingSeq', String(Number(manifest.seq)))
          api.setMeta('pendingRepo', repoDir)
          api.setMeta('pendingManifest', JSON.stringify(manifest))
          if (!api.meta('pendingMode')) api.setMeta('pendingMode', 'first')
          relock = true
        } else {
          const seq = Number(manifest.seq)
          api.setMeta('repoSeq', String(forceData ? seq : Math.max(Number(api.meta('repoSeq')) || 0, seq)))
          api.setMeta('pendingSeq', '')
          api.setMeta('pendingRepo', '')
          api.setMeta('pendingManifest', '')
        }
      }
      db.exec('COMMIT')
      return {
        added,
        updated,
        deleted,
        skipped,
        total: Object.keys(index).length,
        saltAdopted: adoptRemoteKdf,
        relock,
        groupsAdopted: adoptGroups,
        groupsCreated: unknownGroups.size,
        grantsAdopted: adoptGrants,
        manifestSeq: manifest ? Number(manifest.seq) : null,
        manifestPending: Boolean(manifest && deferHmac)
      }
      } catch (err) {
        db.exec('ROLLBACK')
        throw err
      }
    }
  }

  return api
}
