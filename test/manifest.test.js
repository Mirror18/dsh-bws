// P0-2：仓库完整性清单与密文 AAD。
// 这些用例模拟「仓库被换文件 / 被回滚 / 被降级」的离线攻击，断言本机既不接受、
// 也不会把坏数据写进数据库。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cp, readFile, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  makeRoot, makeWorkspaces, makeBareRemote, startPanel, withHost, cleanupRoot, readJson, git
} from './_helpers.js'
import { openStore } from '../lib/store.js'
import { ensureRepo, commitAll } from '../lib/sync.js'
import { deriveKey, newSalt, KDF_DEFAULTS, sha256Hex } from '../lib/crypto.js'

test('仓库完整性清单：篡改、降级、回滚都拒绝，且不污染本地库', async () => {
  const root = await makeRoot()
  try {
    const workspaces = makeWorkspaces(root)
    const remote = await makeBareRemote(root)
    const remoteUrl = 'file://' + remote

    await withHost(root, 'a', async (host) => {
      const panel = await startPanel(workspaces)
      try {
        assert.equal((await panel.request('POST', '/bws/setup', { passphrase: 'correct-horse-A' })).status, 200)
        assert.equal((await panel.request('POST', '/bws/groups/save', {
          groups: [{ id: 'app', title: 'App', tier: 'project', order: 0 }]
        })).status, 200)
        assert.equal((await panel.request('POST', '/bws/secrets', {
          key: 'APP_TOKEN', value: 'alpha-secret', group: 'app'
        })).status, 200)
        assert.equal((await panel.request('POST', '/bws/remotes/save', {
          remotes: [{ name: 'origin', url: remoteUrl }]
        })).status, 200)

        const push = await panel.request('POST', '/bws/sync', { direction: 'push' })
        assert.equal(push.status, 200, push.text)

        const manifestFile = join(host.repoDir, 'meta', 'manifest.json')
        const manifest = await readJson(manifestFile)
        assert.equal(manifest.version, 1)
        assert.ok(manifest.seq >= 1)
        assert.ok(manifest.mac && manifest.mac.length >= 32, '清单必须有 HMAC')
        assert.ok(manifest.items.APP_TOKEN, '每条 live 密文都要有摘要')
        assert.equal((await git(host.repoDir, 'status', '--porcelain')).trim(), '', '导出后仓库应当干净')
        const firstSha = await git(host.repoDir, 'rev-parse', 'HEAD')

        // 1) 换掉密文文件：摘要对不上
        const encFile = join(host.repoDir, 'secrets', 'app', 'APP_TOKEN.enc')
        const original = await readFile(encFile)
        await writeFile(encFile, Buffer.concat([Buffer.from('x'), original]))
        const tampered = await panel.request('POST', '/bws/sync', { direction: 'pull' })
        assert.equal(tampered.status, 400, tampered.text)
        assert.match(tampered.json.error, /密文与完整性清单不一致/)
        assert.equal((await panel.request('POST', '/bws/secret/APP_TOKEN/reveal', {})).json.value, 'alpha-secret',
          '拉取失败不能动本地库')
        await git(host.repoDir, 'checkout', '--', '.')

        // 2) 改 index 里的 revision：index 摘要对不上
        const indexFile = join(host.repoDir, 'meta', 'index.json')
        const index = await readJson(indexFile)
        index.APP_TOKEN.revision += 1
        await writeFile(indexFile, JSON.stringify(index, null, 2) + '\n')
        const forged = await panel.request('POST', '/bws/sync', { direction: 'pull' })
        assert.equal(forged.status, 400, forged.text)
        assert.match(forged.json.error, /meta\/index\.json/)
        await git(host.repoDir, 'checkout', '--', '.')

        // 3) 删掉清单：见过清单之后再缺就是降级
        await rm(manifestFile)
        const downgraded = await panel.request('POST', '/bws/sync', { direction: 'pull' })
        assert.equal(downgraded.status, 400, downgraded.text)
        assert.match(downgraded.json.error, /完整性清单/)
        await git(host.repoDir, 'checkout', '--', '.')

        // 4) 锁定态不允许拉取（无法校验清单）
        assert.equal((await panel.request('POST', '/bws/lock', {})).status, 200)
        const lockedPull = await panel.request('POST', '/bws/sync', { direction: 'pull' })
        assert.equal(lockedPull.status, 400, lockedPull.text)
        assert.match(lockedPull.json.error, /已锁定/)
        assert.equal((await panel.request('POST', '/bws/unlock', { passphrase: 'correct-horse-A' })).status, 200)

        // 5) 回滚：远端和本机仓库都退回旧提交，数据库里的 repoSeq 更高
        assert.equal((await panel.request('POST', '/bws/secret/APP_TOKEN', {
          value: 'alpha-secret-v2'
        })).status, 200)
        assert.equal((await panel.request('POST', '/bws/sync', { direction: 'push' })).status, 200)
        const secondSha = await git(remote, 'rev-parse', 'main')
        assert.notEqual(secondSha, firstSha)
        await git(remote, 'update-ref', 'refs/heads/main', firstSha)
        await git(host.repoDir, 'reset', '--hard', firstSha)
        const rolledBack = await panel.request('POST', '/bws/sync', { direction: 'pull' })
        assert.equal(rolledBack.status, 400, rolledBack.text)
        assert.match(rolledBack.json.error, /比本机旧/)

        // 恢复远端后可以正常拉取
        await git(remote, 'update-ref', 'refs/heads/main', secondSha)
        const ok = await panel.request('POST', '/bws/sync', { direction: 'pull' })
        assert.equal(ok.status, 200, ok.text)
        assert.equal(ok.json.success, true, ok.text)
      } finally {
        await panel.close()
      }
    })
  } finally {
    await cleanupRoot(root)
  }
})

test('密文 v2 把键名/分组/revision 绑进 AAD，搬密文解不开；v1 懒迁移', async () => {
  const root = await makeRoot()
  try {
    await withHost(root, 'x', async () => {
      const { openStore, blobAad } = await import('../lib/store.js')
      const { deriveKey, newSalt, KDF_DEFAULTS, seal, isLegacyBlob } = await import('../lib/crypto.js')
      const { DatabaseSync } = await import('node:sqlite')
      const dir = process.env.DSH_BWS_DATA_DIR
      const dbFile = join(dir, 'vault.db')
      const salt = newSalt()
      const key = deriveKey('correct-horse-A', salt, KDF_DEFAULTS)

      const store = openStore(dbFile)
      store.seekdf(salt, KDF_DEFAULTS)
      store.unlock(key)
      store.setVerifier()
      store.saveGroups([{ id: 'app', title: 'App', tier: 'project', order: 0 }])
      store.put({ key: 'ONE', value: 'one', group: 'app' })
      store.put({ key: 'TWO', value: 'two', group: 'app' })
      const oneBlob = store.blobOf('ONE')
      store.close()

      // 把 ONE 的密文搬到 TWO 的记录上：AAD 里的键名对不上，reveal 必须失败
      const db = new DatabaseSync(dbFile)
      db.prepare('UPDATE secrets SET blob = ? WHERE key = ?').run(oneBlob, 'TWO')
      db.close()

      const reopened = openStore(dbFile)
      reopened.unlock(key)
      assert.throws(() => reopened.reveal('TWO'), /unable to authenticate|Unsupported state/i)
      assert.equal(reopened.reveal('ONE').toString(), 'one')

      // 旧 v1 密文：没有 AAD 也能解开，迁移后变成 v2
      const legacy = seal(key, Buffer.from('legacy-value'))
      assert.equal(isLegacyBlob(legacy), true)
      const db2 = new DatabaseSync(dbFile)
      db2.prepare('UPDATE secrets SET blob = ? WHERE key = ?').run(legacy, 'ONE')
      db2.prepare("DELETE FROM meta WHERE k = 'blobFormat'").run()
      db2.close()

      const migrated = openStore(dbFile)
      migrated.unlock(key)
      assert.equal(migrated.reveal('ONE').toString(), 'legacy-value')
      migrated.migrateBlobFormat()
      assert.equal(isLegacyBlob(migrated.blobOf('ONE')), false)
      assert.equal(migrated.reveal('ONE').toString(), 'legacy-value')
      assert.equal(Buffer.from(migrated.blobOf('ONE')).equals(legacy), false)
      migrated.close()
    })
  } finally {
    await cleanupRoot(root)
  }
})

// 首次从其它金库拉取时，本机还用旧密钥，无法当场验 HMAC；清单挂起，等用新口令
// 解锁后再验。验不过必须拒绝解锁，且不能把坏清单留在 meta 里。
test('挂起的首次拉取清单在解锁时补验：成功清空，失败拒绝', async () => {
  const root = await makeRoot()
  try {
    const dataDir = join(root, 'v')
    const dbFile = join(dataDir, 'vault.db')
    const repoDir = join(dataDir, 'repo')
    const store = openStore(dbFile)
    const salt = newSalt()
    store.seekdf(salt, KDF_DEFAULTS)
    const kek = deriveKey('pending-pass-123', salt, KDF_DEFAULTS)
    store.setEnvelope(kek)
    store.saveGroups([{ id: 'app', title: '应用', tier: 'project' }])
    store.put({ key: 'APP_TOKEN', value: 'alpha-secret', group: 'app' })
    store.exportTo(repoDir)

    const manifest = JSON.parse(await readFile(join(repoDir, 'meta', 'manifest.json'), 'utf8'))
    store.setMeta('pendingManifest', JSON.stringify(manifest))
    const verified = store.verifyPendingManifest()
  assert.equal(verified.verified, true)
  assert.equal(verified.relock, false)
    assert.equal(store.meta('pendingManifest'), '')

    const bad = { ...manifest, mac: '0'.repeat(64) }
    store.setMeta('pendingManifest', JSON.stringify(bad))
    assert.throws(() => store.verifyPendingManifest(), /校验失败|被篡改/)
    // fail closed：失败后挂起状态必须保留，第二次解锁不能借「已经清空」绕过。
    assert.notEqual(store.meta('pendingManifest'), '')
    assert.throws(() => store.verifyPendingManifest(), /校验失败|被篡改/)
    store.close()
  } finally {
    await cleanupRoot(root)
  }
})

// 首拉导入到一半失败（重复 id 触发 UNIQUE）时，SQLite 必须整段回滚：
// 不能出现「已经采纳远端 kdf、但只导入了一半密文」的半套状态。
test('首次拉取导入中途失败：SQLite 零污染，仓库回滚，本机口令仍可解锁', async () => {
  const root = await makeRoot()
  try {
    const workspaces = makeWorkspaces(root)
    const { DatabaseSync } = await import('node:sqlite')
    const snapshot = (dbFile) => {
      const db = new DatabaseSync(dbFile)
      try {
        return {
          kdf: db.prepare('SELECT salt, n, r, p FROM kdf WHERE id = 1').get() ?? null,
          meta: Object.fromEntries(db.prepare(
            "SELECT k, v FROM meta WHERE k IN ('kdfFormat','vaultKeyWrapped','verifier','pendingManifest','repoSeq','manifestSeen','groupsRevision','grantsRevision')"
          ).all().map((r) => [r.k, r.v])),
          groups: db.prepare('SELECT id, title, tier FROM groups ORDER BY id').all(),
          secrets: db.prepare('SELECT key, group_id, revision, deleted FROM secrets ORDER BY key').all()
        }
      } finally { db.close() }
    }

    // 另一套金库导出的仓库：index.json 里两条凭证复用同一个 id。
    const repoDir = join(root, 'foreign-repo')
    const foreign = openStore(join(root, 'foreign', 'vault.db'))
    const foreignSalt = newSalt()
    foreign.seekdf(foreignSalt, KDF_DEFAULTS)
    foreign.setEnvelope(deriveKey('foreign-pass-123', foreignSalt, KDF_DEFAULTS))
    foreign.saveGroups([{ id: 'app', title: '应用', tier: 'project' }])
    foreign.put({ key: 'FOREIGN_ONE', value: 'one', group: 'app' })
    foreign.put({ key: 'FOREIGN_TWO', value: 'two', group: 'app' })
    foreign.exportTo(repoDir)
    foreign.close()

    const indexPath = join(repoDir, 'meta', 'index.json')
    const index = JSON.parse(await readFile(indexPath, 'utf8'))
    for (const key of Object.keys(index)) index[key].id = 'duplicate-id'
    const indexText = JSON.stringify(index, null, 2) + '\n'
    await writeFile(indexPath, indexText)
    const manifestPath = join(repoDir, 'meta', 'manifest.json')
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
    manifest.digests.index = sha256Hex(Buffer.from(indexText))
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    await ensureRepo(repoDir, { branch: 'main' })
    await commitAll(repoDir, 'seed')

    await withHost(root, 'victim', async (host) => {
      const panel = await startPanel(workspaces)
      try {
        let res = await panel.request('POST', '/bws/setup', { passphrase: 'victim-pass-123' })
        assert.equal(res.status, 200, res.text)
        const dbFile = join(host.env.DSH_BWS_DATA_DIR, 'vault.db')
        const before = snapshot(dbFile)

        res = await panel.request('POST', '/bws/remotes/save', {
          remotes: [{ name: 'origin', url: 'file://' + repoDir }]
        })
        assert.equal(res.status, 200, res.text)
        res = await panel.request('POST', '/bws/sync', { direction: 'pull' })
        assert.equal(res.status, 400, res.text)
        assert.match(String(res.json.error), /UNIQUE|constraint/i)

        assert.deepEqual(snapshot(dbFile), before)
        res = await panel.request('GET', '/bws/vault')
        assert.equal(res.status, 200, res.text)
        assert.equal(res.json.groups.length, 0)
        assert.equal(res.json.total, 0)

        res = await panel.request('POST', '/bws/lock', {})
        assert.equal(res.status, 200, res.text)
        res = await panel.request('POST', '/bws/unlock', { passphrase: 'victim-pass-123' })
        assert.equal(res.status, 200, res.text)
      } finally {
        await panel.close()
      }
    })
  } finally {
    await cleanupRoot(root)
  }
})

// fail closed：挂起清单验不过后连续解锁都必须拒绝；锁定状态下重新拉取可覆盖挂起项恢复。
test('挂起清单失败不可绕过，锁定重拉可恢复', async () => {
  const root = await makeRoot()
  try {
    const workspaces = makeWorkspaces(root)
    const repoDir = join(root, 'owner-repo')
    const owner = openStore(join(root, 'owner', 'vault.db'))
    const ownerSalt = newSalt()
    owner.seekdf(ownerSalt, KDF_DEFAULTS)
    owner.setEnvelope(deriveKey('owner-pass-123', ownerSalt, KDF_DEFAULTS))
    owner.saveGroups([{ id: 'common', title: '通用', tier: 'shared' }])
    owner.put({ key: 'OWNER_TOKEN', value: 'owner-secret', group: 'common' })
    owner.exportTo(repoDir)
    owner.close()
    await ensureRepo(repoDir, { branch: 'main' })
    await commitAll(repoDir, 'seed')
    const manifest = JSON.parse(await readFile(join(repoDir, 'meta', 'manifest.json'), 'utf8'))

    await withHost(root, 'joiner', async (host) => {
      const panel = await startPanel(workspaces)
      try {
        let res = await panel.request('POST', '/bws/setup', { passphrase: 'joiner-pass-123' })
        assert.equal(res.status, 200, res.text)
        res = await panel.request('POST', '/bws/remotes/save', {
          remotes: [{ name: 'origin', url: 'file://' + repoDir }]
        })
        assert.equal(res.status, 200, res.text)
        res = await panel.request('POST', '/bws/sync', { direction: 'pull' })
        assert.equal(res.status, 200, res.text)
        assert.equal(res.json.relock, true)

        // 篡改挂起清单，模拟「拉到的是一份未验签的坏仓库」。
        const dbFile = join(host.env.DSH_BWS_DATA_DIR, 'vault.db')
        const { DatabaseSync } = await import('node:sqlite')
        const db = new DatabaseSync(dbFile)
        const bad = { ...manifest, mac: '0'.repeat(64) }
        db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('pendingManifest', ?)").run(JSON.stringify(bad))
        db.close()

        for (let i = 0; i < 2; i += 1) {
          res = await panel.request('POST', '/bws/unlock', { passphrase: 'owner-pass-123' })
          assert.equal(res.status, 409, res.text)
          assert.match(String(res.json.error), /清单/)
        }

        // 锁定恢复只能刷新清单，不能换本地 kdf：否则整仓替换可以在验 HMAC 前劫持本机金库。
        const dbForSalt = new DatabaseSync(dbFile)
        const beforeSalt = Buffer.from(dbForSalt.prepare('SELECT salt FROM kdf').get().salt).toString('base64')
        dbForSalt.close()
        const goodKdfRaw = await readFile(join(repoDir, 'meta', 'kdf.json'), 'utf8')
        const goodManifestRaw = await readFile(join(repoDir, 'meta', 'manifest.json'), 'utf8')
        const badKdf = JSON.parse(goodKdfRaw)
        badKdf.salt = newSalt().toString('base64')
        const badKdfRaw = JSON.stringify(badKdf, null, 2) + '\n'
        const badManifest = JSON.parse(goodManifestRaw)
        badManifest.digests.kdf = sha256Hex(Buffer.from(badKdfRaw))
        await writeFile(join(repoDir, 'meta', 'kdf.json'), badKdfRaw)
        await writeFile(join(repoDir, 'meta', 'manifest.json'), JSON.stringify(badManifest, null, 2) + '\n')
        res = await panel.request('POST', '/bws/sync', { direction: 'pull' })
        assert.equal(res.status, 200, res.text)
        const dbAfter = new DatabaseSync(dbFile)
        const afterSalt = Buffer.from(dbAfter.prepare('SELECT salt FROM kdf').get().salt).toString('base64')
        assert.equal(afterSalt, beforeSalt, '锁定恢复拉取不得改变本地 kdf')
        dbAfter.close()

        // 远端修复后，锁定重拉刷新挂起清单，再用同一口令解锁。
        await writeFile(join(repoDir, 'meta', 'kdf.json'), goodKdfRaw)
        await writeFile(join(repoDir, 'meta', 'manifest.json'), goodManifestRaw)
        res = await panel.request('POST', '/bws/sync', { direction: 'pull' })
        assert.equal(res.status, 200, res.text)
        res = await panel.request('POST', '/bws/unlock', { passphrase: 'owner-pass-123' })
        assert.equal(res.status, 200, res.text)
        res = await panel.request('POST', '/bws/secret/OWNER_TOKEN/reveal', {})
        assert.equal(res.status, 200, res.text)
        assert.equal(res.json.value, 'owner-secret')
      } finally {
        await panel.close()
      }
    })
  } finally {
    await cleanupRoot(root)
  }
})

// 新机首拉时只能「挂起」不能信任：先落库的脏数据在补验通过后必须按已验签清单重放清掉。
test('首拉脏数据挂起，解锁补验后按合法清单重放', async () => {
  const root = await makeRoot()
  try {
    const workspaces = makeWorkspaces(root)
    const legit = join(root, 'legit-repo')
    const owner = openStore(join(root, 'owner', 'vault.db'))
    const ownerSalt = newSalt()
    owner.seekdf(ownerSalt, KDF_DEFAULTS)
    owner.setEnvelope(deriveKey('owner-pass-123', ownerSalt, KDF_DEFAULTS))
    owner.saveGroups([{ id: 'app', title: '应用', tier: 'project' }])
    owner.put({ key: 'APP_TOKEN', value: 'alpha-secret', group: 'app', note: 'legit-note' })
    owner.put({ key: 'COMMON_TOKEN', value: 'beta-secret', group: 'app' })
    owner.exportTo(legit)
    owner.close()
    await ensureRepo(legit, { branch: 'main' })
    await commitAll(legit, 'seed')

    // 攻击者仓库：保留 kdf，篡改 index 的 note 和 tombstone，重算摘要但保留旧 mac。
    const evil = join(root, 'evil-repo')
    await cp(legit, evil, { recursive: true })
    const evilIndexRaw = await readFile(join(evil, 'meta', 'index.json'), 'utf8')
    const evilIndex = JSON.parse(evilIndexRaw)
    evilIndex.APP_TOKEN.note = 'EVIL-note'
    evilIndex.COMMON_TOKEN.deleted = true
    evilIndex.COMMON_TOKEN.revision = Number(evilIndex.COMMON_TOKEN.revision) + 1
    const evilIndexNext = JSON.stringify(evilIndex, null, 2) + '\n'
    await writeFile(join(evil, 'meta', 'index.json'), evilIndexNext)
    const evilManifest = JSON.parse(await readFile(join(evil, 'meta', 'manifest.json'), 'utf8'))
    evilManifest.digests.index = sha256Hex(Buffer.from(evilIndexNext))
    evilManifest.seq = 999999 // 伪造大 seq：未验签前不得成为本机回滚锚点
    await writeFile(join(evil, 'meta', 'manifest.json'), JSON.stringify(evilManifest, null, 2) + '\n')
    await commitAll(evil, 'evil')

    await withHost(root, 'joiner', async (host) => {
      const panel = await startPanel(workspaces)
      try {
        let res = await panel.request('POST', '/bws/setup', { passphrase: 'joiner-pass-123' })
        assert.equal(res.status, 200, res.text)
        res = await panel.request('POST', '/bws/remotes/save', { remotes: [{ name: 'origin', url: 'file://' + evil }] })
        assert.equal(res.status, 200, res.text)
        res = await panel.request('POST', '/bws/sync', { direction: 'pull' })
        assert.equal(res.status, 200, res.text)
        assert.equal(res.json.relock, true)
        const dbCheck = new DatabaseSync(join(host.env.DSH_BWS_DATA_DIR, 'vault.db'))
        const repoSeq = String(dbCheck.prepare("SELECT v FROM meta WHERE k='repoSeq'").get()?.v || '')
        dbCheck.close()
        assert.ok(repoSeq !== '999999', '未验签的 seq 不能推进回滚锚点')

        // 远端修复（合法内容恢复到攻击者提交之上），锁定重拉刷新清单，再用同一口令解锁。
        await cp(join(legit, 'meta'), join(evil, 'meta'), { recursive: true })
        await cp(join(legit, 'secrets'), join(evil, 'secrets'), { recursive: true })
        await commitAll(evil, 'fix')
        res = await panel.request('POST', '/bws/sync', { direction: 'pull' })
        assert.equal(res.status, 200, res.text)
        res = await panel.request('POST', '/bws/unlock', { passphrase: 'owner-pass-123' })
        assert.equal(res.status, 200, res.text)

        res = await panel.request('GET', '/bws/vault')
        assert.equal(res.status, 200, res.text)
        const byKey = Object.fromEntries(res.json.secrets.map((s) => [s.key, s]))
        assert.equal(byKey.APP_TOKEN.note, 'legit-note')
        assert.equal(Boolean(byKey.COMMON_TOKEN.deleted), false)
        res = await panel.request('POST', '/bws/secret/COMMON_TOKEN/reveal', {})
        assert.equal(res.status, 200, res.text)
        assert.equal(res.json.value, 'beta-secret')
      } finally {
        await panel.close()
      }
    })
  } finally {
    await cleanupRoot(root)
  }
})

// 待验期间远端合法换口令：补验通过会采纳新包裹并 relock，旧口令不能再解锁。
test('挂起期间远端换口令：恢复后用新口令解锁', async () => {
  const root = await makeRoot()
  try {
    const workspaces = makeWorkspaces(root)
    const remote = await makeBareRemote(root)
    const remoteUrl = 'file://' + remote

    await withHost(root, 'owner', async () => {
      const panel = await startPanel(workspaces)
      try {
        assert.equal((await panel.request('POST', '/bws/setup', { passphrase: 'owner-pass-123' })).status, 200)
        await panel.request('POST', '/bws/groups/save', {
          groups: [{ id: 'common', title: '通用', tier: 'shared' }],
          grants: []
        })
        await panel.request('POST', '/bws/secrets', { key: 'OWNER_TOKEN', value: 'owner-secret', group: 'common' })
        await panel.request('POST', '/bws/remotes/save', { remotes: [{ name: 'origin', url: remoteUrl }] })
        const push = await panel.request('POST', '/bws/sync', { direction: 'push' })
        assert.equal(push.status, 200, push.text)
      } finally { await panel.close() }
    })

    await withHost(root, 'joiner', async () => {
      const panel = await startPanel(workspaces)
      try {
        assert.equal((await panel.request('POST', '/bws/setup', { passphrase: 'joiner-pass-123' })).status, 200)
        await panel.request('POST', '/bws/remotes/save', { remotes: [{ name: 'origin', url: remoteUrl }] })
        const pull = await panel.request('POST', '/bws/sync', { direction: 'pull' })
        assert.equal(pull.status, 200, pull.text)
        assert.equal(pull.json.relock, true)
      } finally { await panel.close() }
    })

    await withHost(root, 'owner', async () => {
      const panel = await startPanel(workspaces)
      try {
        assert.equal((await panel.request('POST', '/bws/unlock', { passphrase: 'owner-pass-123' })).status, 200)
        const rotated = await panel.request('POST', '/bws/passwd', { current: 'owner-pass-123', next: 'owner-pass-456' })
        assert.equal(rotated.status, 200, rotated.text)
        assert.equal(rotated.json.rotated, 0)
        const push = await panel.request('POST', '/bws/sync', { direction: 'push' })
        assert.equal(push.status, 200, push.text)
      } finally { await panel.close() }
    })

    await withHost(root, 'joiner', async () => {
      const panel = await startPanel(workspaces)
      try {
        let res = await panel.request('POST', '/bws/sync', { direction: 'pull' })
        assert.equal(res.status, 200, res.text)
        res = await panel.request('POST', '/bws/unlock', { passphrase: 'owner-pass-123' })
        assert.equal(res.status, 409, res.text)
        assert.match(String(res.json.error), /更换密钥包裹/)
        res = await panel.request('POST', '/bws/unlock', { passphrase: 'owner-pass-456' })
        assert.equal(res.status, 200, res.text)
        res = await panel.request('POST', '/bws/secret/OWNER_TOKEN/reveal', {})
        assert.equal(res.status, 200, res.text)
        assert.equal(res.json.value, 'owner-secret')
      } finally { await panel.close() }
    })
  } finally {
    await cleanupRoot(root)
  }
})

test('空仓库首次拉取：挂起后用远端口令解锁，重放不因 localCount=0 卡死', async () => {
  const root = await makeRoot()
  try {
    const workspaces = makeWorkspaces(root)
    const repo = join(root, 'empty-owner-repo')
    const owner = openStore(join(root, 'empty-owner', 'vault.db'))
    const ownerSalt = newSalt()
    owner.seekdf(ownerSalt, KDF_DEFAULTS)
    owner.setEnvelope(deriveKey('owner-pass-123', ownerSalt, KDF_DEFAULTS))
    owner.exportTo(repo)
    owner.close()
    await ensureRepo(repo, { branch: 'main' })
    await commitAll(repo, 'empty seed')

    await withHost(root, 'joiner', async () => {
      const panel = await startPanel(workspaces)
      try {
        let res = await panel.request('POST', '/bws/setup', { passphrase: 'joiner-pass-123' })
        assert.equal(res.status, 200, res.text)
        res = await panel.request('POST', '/bws/remotes/save', { remotes: [{ name: 'origin', url: 'file://' + repo }] })
        assert.equal(res.status, 200, res.text)
        res = await panel.request('POST', '/bws/sync', { direction: 'pull' })
        assert.equal(res.status, 200, res.text)
        assert.equal(res.json.relock, true, '未验签的首拉必须锁定')
        res = await panel.request('POST', '/bws/unlock', { passphrase: 'owner-pass-123' })
        assert.equal(res.status, 200, res.text)
        res = await panel.request('GET', '/bws/vault')
        assert.equal(res.status, 200, res.text)
        assert.equal(res.json.total, 0)
      } finally {
        await panel.close()
      }
    })
  } finally {
    await cleanupRoot(root)
  }
})

test('repoSeq 被污染时，已验签的首次拉取仍能解锁并把锚点纠正回真实 seq', async () => {
  const root = await makeRoot()
  try {
    const workspaces = makeWorkspaces(root)
    const repo = join(root, 'owner-repo')
    const owner = openStore(join(root, 'owner', 'vault.db'))
    const ownerSalt = newSalt()
    owner.seekdf(ownerSalt, KDF_DEFAULTS)
    owner.setEnvelope(deriveKey('owner-pass-123', ownerSalt, KDF_DEFAULTS))
    owner.saveGroups([{ id: 'app', title: '应用', tier: 'project' }])
    owner.put({ key: 'APP_TOKEN', value: 'alpha-secret', group: 'app' })
    owner.exportTo(repo)
    const manifest = JSON.parse(await readFile(join(repo, 'meta', 'manifest.json'), 'utf8'))
    owner.close()
    await ensureRepo(repo, { branch: 'main' })
    await commitAll(repo, 'seed')

    await withHost(root, 'joiner', async (host) => {
      const panel = await startPanel(workspaces)
      try {
        let res = await panel.request('POST', '/bws/setup', { passphrase: 'joiner-pass-123' })
        assert.equal(res.status, 200, res.text)
        res = await panel.request('POST', '/bws/remotes/save', { remotes: [{ name: 'origin', url: 'file://' + repo }] })
        assert.equal(res.status, 200, res.text)
        res = await panel.request('POST', '/bws/sync', { direction: 'pull' })
        assert.equal(res.status, 200, res.text)

        // 模拟旧版本/旧漏洞留下的污染锚点：比真实 seq 大得多。
        const dbFile = join(host.env.DSH_BWS_DATA_DIR, 'vault.db')
        const db = new DatabaseSync(dbFile)
        db.prepare("INSERT INTO meta (k, v) VALUES ('repoSeq', '999999') ON CONFLICT(k) DO UPDATE SET v='999999'").run()
        db.close()

        res = await panel.request('POST', '/bws/unlock', { passphrase: 'owner-pass-123' })
        assert.equal(res.status, 200, res.text)
        const check = new DatabaseSync(dbFile)
        const seq = String(check.prepare("SELECT v FROM meta WHERE k='repoSeq'").get()?.v || '')
        check.close()
        assert.equal(seq, String(manifest.seq))
        res = await panel.request('POST', '/bws/secret/APP_TOKEN/reveal', {})
        assert.equal(res.status, 200, res.text)
        assert.equal(res.json.value, 'alpha-secret')
      } finally {
        await panel.close()
      }
    })
  } finally {
    await cleanupRoot(root)
  }
})

test('同 KDF、本地 0 条凭证时先验 HMAC：验过才接受，不留下可读的未验签数据', async () => {
  const root = await makeRoot()
  try {
    const repo = join(root, 'same-kdf-repo')
    const salt = newSalt()
    const kek = deriveKey('shared-pass-123', salt, KDF_DEFAULTS)
    const owner = openStore(join(root, 'owner', 'vault.db'))
    owner.seekdf(salt, KDF_DEFAULTS)
    owner.setEnvelope(kek)
    owner.saveGroups([{ id: 'app', title: '应用', tier: 'project' }])
    owner.put({ key: 'APP_TOKEN', value: 'from-a', group: 'app' })
    owner.exportTo(repo)
    const wrapped = owner.meta('vaultKeyWrapped')
    owner.close()

    const joiner = openStore(join(root, 'joiner', 'vault.db'))
    joiner.seekdf(salt, KDF_DEFAULTS)
    joiner.setMeta('kdfFormat', 'envelope')
    joiner.setMeta('vaultKeyWrapped', wrapped)
    joiner.setMeta('blobFormat', '2')
    joiner.unlock(kek)
    assert.equal(joiner.list().length, 0)
    const res = joiner.importFrom(repo)
    assert.equal(res.manifestPending, false)
    assert.equal(joiner.isLocked(), false)
    assert.equal(joiner.meta('pendingManifest'), '')
    assert.equal(joiner.reveal('APP_TOKEN'), 'from-a')
    joiner.close()
  } finally {
    await cleanupRoot(root)
  }
})

test('拉取途中被锁定且无挂起项时中止：不生成 pending，也不清空本地数据', async () => {
  const root = await makeRoot()
  try {
    const repo = join(root, 'owner-repo')
    const owner = openStore(join(root, 'owner', 'vault.db'))
    const salt = newSalt()
    owner.seekdf(salt, KDF_DEFAULTS)
    owner.setEnvelope(deriveKey('owner-pass-123', salt, KDF_DEFAULTS))
    owner.saveGroups([{ id: 'app', title: '应用', tier: 'project' }])
    owner.put({ key: 'APP_TOKEN', value: 'from-a', group: 'app' })
    owner.exportTo(repo)
    owner.close()

    const local = openStore(join(root, 'local', 'vault.db'))
    const localSalt = newSalt()
    local.seekdf(localSalt, KDF_DEFAULTS)
    local.setEnvelope(deriveKey('local-pass-123', localSalt, KDF_DEFAULTS))
    local.saveGroups([{ id: 'app', title: '应用', tier: 'project' }])
    local.put({ key: 'LOCAL_ONLY', value: 'keep-me', group: 'app' })
    local.lock()
    assert.throws(() => local.importFrom(repo), /拉取过程中|中止|已锁定/)
    assert.equal(Boolean(local.meta('pendingManifest')), false)
    local.unlock(deriveKey('local-pass-123', localSalt, KDF_DEFAULTS))
    assert.equal(local.reveal('LOCAL_ONLY'), 'keep-me')
    local.close()

    // 空库同样中止：否则锁定后要拿本地口令去验可能属于别的金库的清单，会解不开。
    const empty = openStore(join(root, 'empty', 'vault.db'))
    const emptySalt = newSalt()
    empty.seekdf(emptySalt, KDF_DEFAULTS)
    empty.setEnvelope(deriveKey('empty-pass-123', emptySalt, KDF_DEFAULTS))
    empty.lock()
    assert.throws(() => empty.importFrom(repo), /拉取过程中|中止|已锁定/)
    empty.close()
  } finally {
    await cleanupRoot(root)
  }
})

test('旧版挂起没有 pendingMode 时按首次拉取重放，清掉未验签数据', async () => {
  const root = await makeRoot()
  try {
    const repo = join(root, 'owner-repo')
    const a = openStore(join(root, 'a', 'vault.db'))
    const aSalt = newSalt()
    a.seekdf(aSalt, KDF_DEFAULTS)
    a.setEnvelope(deriveKey('owner-pass-123', aSalt, KDF_DEFAULTS))
    a.saveGroups([{ id: 'app', title: '应用', tier: 'project' }])
    a.put({ key: 'APP_TOKEN', value: 'alpha-secret', group: 'app', note: 'legit-note' })
    a.exportTo(repo)
    a.close()

    const b = openStore(join(root, 'b', 'vault.db'))
    const bSalt = newSalt()
    b.seekdf(bSalt, KDF_DEFAULTS)
    b.setEnvelope(deriveKey('b-pass-123', bSalt, KDF_DEFAULTS))
    b.importFrom(repo)
    // 模拟未验签首拉写入的篡改行，以及旧版本没有 pendingMode 的挂起。
    const tamper = new DatabaseSync(join(root, 'b', 'vault.db'))
    tamper.exec("UPDATE secrets SET note='TAMPERED-NOTE' WHERE key='APP_TOKEN'")
    tamper.close()
    b.setMeta('pendingMode', '')
    b.unlock(deriveKey('owner-pass-123', Buffer.from(b.kdf().salt)))
    const result = b.verifyPendingManifest()
    assert.equal(result.verified, true)
    assert.equal(b.get('APP_TOKEN').note, 'legit-note')
    b.close()
  } finally {
    await cleanupRoot(root)
  }
})

test('旧版无 pendingMode 且本地有未同步数据时按恢复处理，不静默删除', async () => {
  const root = await makeRoot()
  try {
    const repo = join(root, 'owner-repo')
    const store = openStore(join(root, 'owner', 'vault.db'))
    const salt = newSalt()
    store.seekdf(salt, KDF_DEFAULTS)
    store.setEnvelope(deriveKey('owner-pass-123', salt, KDF_DEFAULTS))
    store.saveGroups([{ id: 'app', title: '应用', tier: 'project' }])
    store.put({ key: 'REMOTE_ONLY', value: 'from-repo', group: 'app' })
    store.exportTo(repo)
    // 导出后本地新增了一条还没推送的凭证：旧版 recovery 挂起可能长这样。
    store.put({ key: 'LOCAL_ONLY', value: 'keep-me', group: 'app' })
    const manifest = await readJson(join(repo, 'meta', 'manifest.json'))
    store.setMeta('pendingManifest', JSON.stringify(manifest))
    store.setMeta('pendingSeq', String(manifest.seq))
    store.setMeta('pendingRepo', repo)
    store.setMeta('pendingMode', '')
    const result = store.verifyPendingManifest()
    assert.equal(result.verified, true)
    assert.equal(store.reveal('LOCAL_ONLY'), 'keep-me')
    assert.equal(store.reveal('REMOTE_ONLY'), 'from-repo')
    assert.equal(Boolean(store.meta('pendingManifest')), false)
    store.close()
  } finally {
    await cleanupRoot(root)
  }
})

test('旧版无 pendingMode 时，同 id 的分组字段与授权级别不同按恢复处理', async () => {
  const root = await makeRoot()
  try {
    const repo = join(root, 'owner-repo')
    const store = openStore(join(root, 'owner', 'vault.db'))
    const salt = newSalt()
    store.seekdf(salt, KDF_DEFAULTS)
    store.setEnvelope(deriveKey('owner-pass-123', salt, KDF_DEFAULTS))
    store.saveGroups([{ id: 'app', title: '应用', tier: 'project' }])
    store.put({ key: 'REMOTE_ONLY', value: 'from-repo', group: 'app' })
    store.saveGrants([{ workspace: 'ws-a', group: 'app', level: 'read' }])
    store.exportTo(repo)
    // 导出后本地改了同一分组的标题/tier 和授权级别，尚未推送。
    store.saveGroups([{ id: 'app', title: '本地标题', tier: 'shared' }])
    store.saveGrants([{ workspace: 'ws-a', group: 'app', level: 'write' }])
    const manifest = await readJson(join(repo, 'meta', 'manifest.json'))
    store.setMeta('pendingManifest', JSON.stringify(manifest))
    store.setMeta('pendingSeq', String(manifest.seq))
    store.setMeta('pendingRepo', repo)
    store.setMeta('pendingMode', '')
    assert.equal(store.verifyPendingManifest().verified, true)
    assert.equal(store.groups()[0].title, '本地标题')
    assert.equal(store.groups()[0].tier, 'shared')
    assert.equal(store.grants()[0].level, 'write')
    store.close()
  } finally {
    await cleanupRoot(root)
  }
})

test('旧版无 pendingMode 时，本地删除不会被恢复重放复活', async () => {
  const root = await makeRoot()
  try {
    const repo = join(root, 'owner-repo')
    const store = openStore(join(root, 'owner', 'vault.db'))
    const salt = newSalt()
    store.seekdf(salt, KDF_DEFAULTS)
    store.setEnvelope(deriveKey('owner-pass-123', salt, KDF_DEFAULTS))
    store.saveGroups([{ id: 'app', title: '应用', tier: 'project' }])
    store.put({ key: 'REMOTE_ONLY', value: 'from-repo', group: 'app' })
    store.saveGrants([{ workspace: 'ws-a', group: 'app', level: 'read' }])
    store.exportTo(repo)
    // 导出后本地删除凭证并撤销授权，尚未推送。
    store.remove('REMOTE_ONLY')
    store.saveGrants([])
    const manifest = await readJson(join(repo, 'meta', 'manifest.json'))
    store.setMeta('pendingManifest', JSON.stringify(manifest))
    store.setMeta('pendingSeq', String(manifest.seq))
    store.setMeta('pendingRepo', repo)
    store.setMeta('pendingMode', '')
    assert.equal(store.verifyPendingManifest().verified, true)
    assert.equal(store.get('REMOTE_ONLY').deleted, true)
    assert.equal(store.grants().length, 0)
    assert.throws(() => store.reveal('REMOTE_ONLY'), /不存在|已删除/)
    store.close()
  } finally {
    await cleanupRoot(root)
  }
})

test('本地只有分组/授权、没有凭证时，不能被当成空库强制重放覆盖', async () => {
  const root = await makeRoot()
  try {
    const repo = join(root, 'remote-repo')
    const remote = openStore(join(root, 'remote', 'vault.db'))
    const rSalt = newSalt()
    remote.seekdf(rSalt, KDF_DEFAULTS)
    remote.setEnvelope(deriveKey('remote-pass-123', rSalt, KDF_DEFAULTS))
    remote.saveGroups([{ id: 'remote', title: '远端组', tier: 'project' }])
    remote.put({ key: 'REMOTE_TOKEN', value: 'remote-secret', group: 'remote' })
    remote.exportTo(repo)
    remote.close()

    const local = openStore(join(root, 'local', 'vault.db'))
    const lSalt = newSalt()
    local.seekdf(lSalt, KDF_DEFAULTS)
    local.setEnvelope(deriveKey('local-pass-123', lSalt, KDF_DEFAULTS))
    local.saveGroups([{ id: 'local', title: '本地组', tier: 'project' }])
    local.saveGrants([{ workspace: '/w/alpha', group: 'local', level: 'read' }])
    assert.throws(() => local.importFrom(repo), /校验失败|被篡改|不一致/)
    assert.deepEqual(local.groups().map((g) => g.id), ['local'])
    assert.equal(local.grants().length, 1)
    assert.equal(local.list().length, 0)
    local.close()
  } finally {
    await cleanupRoot(root)
  }
})

test('recovery 模式验签不会把回滚锚点降到旧清单的 seq', async () => {
  const root = await makeRoot()
  try {
    const repo = join(root, 'repo')
    const a = openStore(join(root, 'a', 'vault.db'))
    const salt = newSalt()
    a.seekdf(salt, KDF_DEFAULTS)
    a.setEnvelope(deriveKey('pass-123456', salt, KDF_DEFAULTS))
    a.saveGroups([{ id: 'app', title: '应用', tier: 'project' }])
    a.put({ key: 'APP_TOKEN', value: 'alpha-secret', group: 'app' })
    a.exportTo(repo)
    const manifest = JSON.parse(await readFile(join(repo, 'meta', 'manifest.json'), 'utf8'))
    const wrapped = a.meta('vaultKeyWrapped')
    const store = openStore(join(root, 'b', 'vault.db'))
    store.seekdf(salt, KDF_DEFAULTS)
    store.setMeta('kdfFormat', 'envelope')
    store.setMeta('vaultKeyWrapped', wrapped)
    store.unlock(deriveKey('pass-123456', salt, KDF_DEFAULTS))
    store.setMeta('repoSeq', '100')
    store.setMeta('pendingRepo', repo)
    store.setMeta('pendingSeq', String(manifest.seq))
    store.setMeta('pendingManifest', JSON.stringify(manifest))
    store.setMeta('pendingMode', 'recovery')
    const result = store.verifyPendingManifest()
    assert.equal(result.verified, true)
    assert.equal(Number(store.meta('repoSeq')), 100)
    store.close()
  } finally {
    await cleanupRoot(root)
  }
})

test('经典库跨机换口令后的挂起给出可操作错误，而不是笼统的校验失败', async () => {
  const root = await makeRoot()
  try {
    const repo = join(root, 'classic-repo')
    const a = openStore(join(root, 'a', 'vault.db'))
    const aSalt = newSalt()
    a.seekdf(aSalt, KDF_DEFAULTS)
    a.unlock(deriveKey('classic-pass-123', aSalt, KDF_DEFAULTS))
    a.setVerifier()
    a.saveGroups([{ id: 'app', title: '应用', tier: 'project' }])
    a.put({ key: 'APP_TOKEN', value: 'alpha-secret', group: 'app' })
    a.exportTo(repo)
    a.close()

    const b = openStore(join(root, 'b', 'vault.db'))
    const bSalt = newSalt()
    b.seekdf(bSalt, KDF_DEFAULTS)
    b.unlock(deriveKey('b-pass-123', bSalt, KDF_DEFAULTS))
    b.setVerifier()
    b.importFrom(repo)
    assert.ok(b.meta('pendingManifest'))

    // A 跨机轮换经典库：盐和数据密钥都换掉，再导出。
    const a2 = openStore(join(root, 'a', 'vault.db'))
    a2.unlock(deriveKey('classic-pass-123', aSalt, KDF_DEFAULTS))
    a2.rotate(deriveKey('classic-pass-456', newSalt()), newSalt(), KDF_DEFAULTS)
    a2.exportTo(repo)
    a2.close()

    b.unlock(deriveKey('b-pass-123', bSalt, KDF_DEFAULTS))
    assert.throws(() => b.verifyPendingManifest(), /经典库已更换口令|清空本地金库/)
    b.close()
  } finally {
    await cleanupRoot(root)
  }
})
