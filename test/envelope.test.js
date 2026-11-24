// 信封加密（P0-1）：换口令只重新包裹 vaultKey，不碰任何一条密文；
// 经典库保持旧的重加密路径，不能因为升级把老库读坏。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { openStore } from '../lib/store.js'
import { deriveKey, newSalt, KDF_DEFAULTS } from '../lib/crypto.js'
import { makeRoot, withHost, startPanel, runCli, cleanupRoot } from './_helpers.js'

function tempDir () {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bws-envelope-'))
}

function blobsOf (dbPath) {
  const db = new DatabaseSync(dbPath)
  try {
    return db.prepare('SELECT key, blob FROM secrets ORDER BY key').all()
      .map((row) => [row.key, Buffer.from(row.blob)])
  } finally {
    db.close()
  }
}

test('信封库：换口令只换包裹，密文逐字节不变，旧口令失效、新口令可解密', () => {
  const dir = tempDir()
  const dbPath = path.join(dir, 'vault.db')
  try {
    const salt = newSalt()
    const kek = deriveKey('envelope-old', salt)
    let store = openStore(dbPath)
    store.seekdf(salt, KDF_DEFAULTS)
    store.setEnvelope(kek)
    store.saveGroups([{ id: 'app', title: '应用', tier: 'project' }])
    store.put({ key: 'APP_TOKEN', value: 'alpha-secret', group: 'app' })
    store.put({ key: 'APP_SECRET', value: 'beta-secret', group: 'app' })

    const before = blobsOf(dbPath)
    const wrappedBefore = store.meta('vaultKeyWrapped')
    const verifierBefore = store.meta('verifier')
    assert.equal(before.length, 2)

    const salt2 = newSalt()
    const kek2 = deriveKey('envelope-new', salt2)
    assert.equal(store.rotate(kek2, salt2, KDF_DEFAULTS), 0, '信封库 rotate 不应重加密任何行')
    assert.deepEqual(blobsOf(dbPath), before, '密文必须逐字节不变')
    assert.notEqual(store.meta('vaultKeyWrapped'), wrappedBefore, '包裹必须换新')
    assert.notEqual(store.meta('verifier'), verifierBefore)
    assert.equal(store.credentialSnapshot().toString('base64'), kek2.toString('base64'))

    store.close()
    store = openStore(dbPath)
    assert.equal(store.checkKey(kek), false, '旧口令必须失效')
    assert.equal(store.checkKey(kek2), true)
    store.unlock(kek2)
    assert.equal(store.reveal('APP_TOKEN').toString('utf8'), 'alpha-secret')
    assert.equal(store.reveal('APP_SECRET').toString('utf8'), 'beta-secret')
    store.close()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('信封库换口令后导出的清单可验：HMAC 仍由同一把 vaultKey 签', () => {
  const dir = tempDir()
  const dbPath = path.join(dir, 'vault.db')
  try {
    const salt = newSalt()
    const kek = deriveKey('envelope-old', salt)
    const store = openStore(dbPath)
    store.seekdf(salt, KDF_DEFAULTS)
    store.setEnvelope(kek)
    store.saveGroups([{ id: 'app', title: '应用', tier: 'project' }])
    store.put({ key: 'APP_TOKEN', value: 'alpha-secret', group: 'app' })

    const repo1 = path.join(dir, 'repo1')
    store.exportTo(repo1)
    const manifest1 = JSON.parse(fs.readFileSync(path.join(repo1, 'meta', 'manifest.json'), 'utf8'))
    assert.ok(manifest1.mac)
    assert.ok(manifest1.items.APP_TOKEN)

    const salt2 = newSalt()
    store.rotate(deriveKey('envelope-new', salt2), salt2, KDF_DEFAULTS)
    const repo2 = path.join(dir, 'repo2')
    store.exportTo(repo2)
    const manifest2 = JSON.parse(fs.readFileSync(path.join(repo2, 'meta', 'manifest.json'), 'utf8'))
    assert.ok(manifest2.seq > manifest1.seq)
    assert.notEqual(manifest2.mac, manifest1.mac)
    // kdf.json 必须携带包裹后的 vaultKey，新机器才有机会接管
    const kdf = JSON.parse(fs.readFileSync(path.join(repo2, 'meta', 'kdf.json'), 'utf8'))
    assert.equal(kdf.format, 'envelope')
    assert.ok(kdf.vaultKeyWrapped)
    store.close()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('经典库（升级前）仍走重加密路径，rotate 返回行数且新密钥才能读', () => {
  const dir = tempDir()
  const dbPath = path.join(dir, 'vault.db')
  try {
    const salt = newSalt()
    const oldKey = deriveKey('classic-old', salt)
    const store = openStore(dbPath)
    store.seekdf(salt, KDF_DEFAULTS)
    store.unlock(oldKey)
    store.setVerifier()
    store.saveGroups([{ id: 'app', title: '应用', tier: 'project' }])
    store.put({ key: 'APP_TOKEN', value: 'alpha-secret', group: 'app' })
    assert.equal(store.kdfFormat(), 'classic')
    assert.equal(store.credentialSnapshot().toString('base64'), oldKey.toString('base64'))

    const salt2 = newSalt()
    const newKey = deriveKey('classic-new', salt2)
    assert.equal(store.rotate(newKey, salt2, KDF_DEFAULTS), 1)
    assert.equal(store.checkKey(oldKey), false)
    assert.equal(store.checkKey(newKey), true)
    assert.equal(store.reveal('APP_TOKEN').toString('utf8'), 'alpha-secret')
    store.close()

    const reopened = openStore(dbPath)
    reopened.unlock(newKey)
    assert.equal(reopened.reveal('APP_TOKEN').toString('utf8'), 'alpha-secret')
    reopened.close()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('显式升级：经典库 → 信封库，之后换口令只换包裹，数据不丢', async () => {
  const root = await makeRoot()
  try {
    await withHost(root, 'upgrade', async (host) => {
      const salt = newSalt()
      const kek = deriveKey('classic-pass', salt)
      const store = openStore(join(host.env.DSH_BWS_DATA_DIR, 'vault.db'))
      store.seekdf(salt, KDF_DEFAULTS)
      store.unlock(kek)
      store.setVerifier()
      store.saveGroups([{ id: 'app', title: '应用', tier: 'project' }])
      store.put({ key: 'APP_TOKEN', value: 'classic-secret', group: 'app' })
      store.close()

      const panel = await startPanel([])
      try {
        assert.equal((await panel.request('POST', '/bws/unlock', { passphrase: 'classic-pass' })).status, 200)
        const up = await panel.request('POST', '/bws/upgrade-envelope', { passphrase: 'classic-pass' })
        assert.equal(up.status, 200, up.text)
        assert.equal(up.json.upgraded, true)
        assert.equal(up.json.rows, 1)
        const kdf = JSON.parse(fs.readFileSync(join(host.repoDir, 'meta', 'kdf.json'), 'utf8'))
        assert.equal(kdf.format, 'envelope')
        assert.ok(kdf.vaultKeyWrapped)
        const rotated = await panel.request('POST', '/bws/passwd', {
          current: 'classic-pass', next: 'envelope-pass'
        })
        assert.equal(rotated.status, 200, rotated.text)
        assert.equal(rotated.json.rotated, 0)
        await panel.request('POST', '/bws/lock', {})
        assert.equal((await panel.request('POST', '/bws/unlock', { passphrase: 'classic-pass' })).status, 401)
        assert.equal((await panel.request('POST', '/bws/unlock', { passphrase: 'envelope-pass' })).status, 200)
        assert.equal((await panel.request('POST', '/bws/secret/APP_TOKEN/reveal', {})).json.value, 'classic-secret')
      } finally {
        await panel.close()
      }
    })
  } finally {
    await cleanupRoot(root)
  }
})

test('CLI upgrade-envelope 把经典库升级并更新本地钥匙文件', async () => {
  const root = await makeRoot()
  try {
    await withHost(root, 'cli-upgrade', async (host) => {
      const salt = newSalt()
      const store = openStore(join(host.env.DSH_BWS_DATA_DIR, 'vault.db'))
      store.seekdf(salt, KDF_DEFAULTS)
      store.unlock(deriveKey('classic-pass', salt))
      store.setVerifier()
      store.saveGroups([{ id: 'common', title: '通用', tier: 'shared' }])
      store.put({ key: 'COMMON_TOKEN', value: 'common-secret', group: 'common' })
      store.close()

      const up = await runCli(['upgrade-envelope', '--passphrase', 'classic-pass'])
      assert.equal(up.code, 0, up.stderr || up.stdout)
      const kdf = JSON.parse(fs.readFileSync(join(host.repoDir, 'meta', 'kdf.json'), 'utf8'))
      assert.equal(kdf.format, 'envelope')

      const list = await runCli(['list', '--json'])
      assert.equal(list.code, 0, list.stderr)
      assert.equal(JSON.parse(list.stdout)[0].key, 'COMMON_TOKEN')
      const get = await runCli(['get', 'COMMON_TOKEN', '--raw'])
      assert.equal(get.stdout, 'common-secret')
    })
  } finally {
    await cleanupRoot(root)
  }
})

test('经典库 rotate 后 credentialSnapshot 必须是新凭据（否则钥匙文件会写旧钥）', async () => {
  const dir = tempDir()
  const dbFile = join(dir, 'vault.db')
  const store = openStore(dbFile)
  const salt = newSalt()
  store.seekdf(salt, KDF_DEFAULTS)
  const oldKey = deriveKey('classic-old-pass', salt, KDF_DEFAULTS)
  store.unlock(oldKey)
  store.setVerifier()
  store.saveGroups([{ id: 'app', title: '应用', tier: 'project' }])
  store.put({ key: 'K', value: 'keep-me', group: 'app' })
  assert.equal(Buffer.from(store.credentialSnapshot()).equals(oldKey), true)

  const nextSalt = newSalt()
  const newKey = deriveKey('classic-new-pass', nextSalt, KDF_DEFAULTS)
  assert.equal(store.rotate(newKey, nextSalt, KDF_DEFAULTS), 1)
  assert.equal(Buffer.from(store.credentialSnapshot()).equals(newKey), true)
  assert.equal(store.checkKey(newKey), true)
  assert.equal(store.checkKey(oldKey), false)
  assert.equal(store.reveal('K').toString(), 'keep-me')
  store.close()

  const reopened = openStore(dbFile)
  reopened.unlock(newKey)
  assert.equal(reopened.reveal('K').toString(), 'keep-me')
  reopened.close()
})
