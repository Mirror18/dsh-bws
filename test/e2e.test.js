import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile, stat } from 'node:fs/promises'
import { join } from 'node:path'

import {
  makeRoot, makeWorkspaces, withHost, startPanel, execFor, runCli,
  makeBareRemote, git, readJson, fileMode, cleanupRoot
} from './_helpers.js'

// 说明：这些测试跑的是真实的 /bws HTTP handler、真实 SQLite、真实 git 仓库，
// 但每台「机器」的 HOME / DSH_HOME / 数据目录都在临时目录里，不会碰用户的金库。

test('单机闭环：初始化 → 分组 → 增删改查 → 改口令 → 钥匙文件 → 仓库干净', async () => {
  const root = await makeRoot()
  try {
    await withHost(root, 'a', async (host) => {
      const panel = await startPanel([])
      try {
        let res = await panel.request('GET', '/bws/status')
        assert.equal(res.status, 200)
        assert.equal(res.json.initialized, false)
        assert.equal(res.json.locked, true) // 未初始化的库等同于「锁着」

        res = await panel.request('POST', '/bws/setup', { passphrase: 'correct-horse-A' })
        assert.equal(res.status, 200, res.text)
        assert.equal(res.json.ok, true)
        assert.equal(await fileMode(process.env.DSH_BWS_KEY_FILE), 0o600)
        assert.equal(await fileMode(process.env.DSH_BWS_PASSPHRASE_FILE), 0o600)

        res = await panel.request('GET', '/bws/status')
        assert.equal(res.json.initialized, true)
        assert.equal(res.json.locked, false)

        res = await panel.request('POST', '/bws/groups/save', {
          groups: [
            { id: 'app', title: '应用密钥', tier: 'project' },
            { id: 'common', title: '通用', tier: 'shared' }
          ],
          grants: []
        })
        assert.equal(res.status, 200, res.text)

        // 重复 id 必须整体拒绝，不能先 DELETE 再撞主键把分组表清空
        res = await panel.request('POST', '/bws/groups/save', {
          groups: [
            { id: 'app', title: '应用密钥', tier: 'project' },
            { id: 'app', title: '重复', tier: 'project' }
          ],
          grants: []
        })
        assert.equal(res.status, 400, res.text)
        res = await panel.request('GET', '/bws/vault')
        assert.equal(res.json.groups.length, 2, '保存失败不能动已有分组')

        // 分组改名（id 不变）与删除（空组才允许；有凭证的分组拒绝删）
        res = await panel.request('POST', '/bws/groups/save', {
          groups: [
            { id: 'app', title: '应用密钥（改名）', tier: 'project' },
            { id: 'common', title: '通用', tier: 'shared' },
            { id: 'tmp', title: '临时', tier: 'project' }
          ],
          grants: []
        })
        assert.equal(res.status, 200, res.text)
        res = await panel.request('POST', '/bws/groups/save', {
          groups: [
            { id: 'app', title: '应用密钥（改名）', tier: 'project' },
            { id: 'common', title: '通用', tier: 'shared' }
          ],
          grants: []
        })
        assert.equal(res.status, 200, res.text)
        res = await panel.request('GET', '/bws/vault')
        assert.equal(res.json.groups.find((g) => g.id === 'app').title, '应用密钥（改名）')
        assert.equal(res.json.groups.some((g) => g.id === 'tmp'), false)

        res = await panel.request('POST', '/bws/secrets', { key: 'APP_TOKEN', value: 'alpha-secret', group: 'app', note: 'alpha' })
        assert.equal(res.status, 200, res.text)
        res = await panel.request('POST', '/bws/secrets', { key: 'COMMON_TOKEN', value: 'common-secret', group: 'common' })
        assert.equal(res.status, 200, res.text)

        res = await panel.request('POST', '/bws/groups/save', {
          groups: [{ id: 'common', title: '通用', tier: 'shared' }],
          grants: []
        })
        assert.equal(res.status, 400, '有凭证的分组不能删')
        res = await panel.request('POST', '/bws/groups/save', {
          groups: [
            { id: 'app', title: '应用密钥（改名）', tier: 'project' },
            { id: 'common', title: '通用', tier: 'shared' }
          ],
          grants: []
        })
        assert.equal(res.status, 200, res.text)

        // 面板试运行：指定不存在的键要拒绝执行；正常注入能拿到值
        res = await panel.request('POST', '/bws/run', { keys: ['NO_SUCH_KEY'], command: 'true' })
        assert.equal(res.status, 400, '请求不存在的凭证要直接报错，不能带着残缺环境执行')
        assert.match(res.json.error, /NO_SUCH_KEY/)
        res = await panel.request('POST', '/bws/run', { keys: ['COMMON_TOKEN'], command: 'printf %s "$COMMON_TOKEN"' })
        assert.equal(res.status, 200, res.text)
        assert.equal(res.json.success, true, res.text)
        assert.equal(res.json.stdout, 'common-secret')

        // 面板超时要能被请求指定：0.4.1 之前这里硬编码 120000，
        // 面板上跑一条卡住的命令只能干等两分钟（沙盒 drive10 实测 120s）。
        const t0 = Date.now()
        res = await panel.request('POST', '/bws/run', {
          keys: ['COMMON_TOKEN'], command: 'sleep 30', timeoutMs: 1200
        })
        const elapsed = Date.now() - t0
        assert.equal(res.status, 200, res.text)
        assert.equal(res.json.timedOut, true, res.text)
        assert.equal(res.json.success, false)
        assert.equal(res.json.timeoutMs, 1200)
        assert.ok(elapsed < 8000, `超时应当很快返回，实际 ${elapsed}ms`)

        // 超时值有区间限制（1s–120s）
        res = await panel.request('POST', '/bws/run', { keys: ['COMMON_TOKEN'], command: 'true', timeoutMs: 50 })
        assert.equal(res.json.timeoutMs, 1000, '低于下限要夹到 1s')

        res = await panel.request('GET', '/bws/vault')
        assert.equal(res.json.total, 2)
        assert.equal(res.json.counts.app, 1)
        assert.equal(res.json.secrets.find((s) => s.key === 'APP_TOKEN').valueLength, 12)

        res = await panel.request('POST', '/bws/secret/APP_TOKEN/reveal', {})
        assert.equal(res.json.value, 'alpha-secret')

        res = await panel.request('POST', '/bws/secret/APP_TOKEN', { value: 'alpha-secret-2' })
        assert.equal(res.status, 200, res.text)
        res = await panel.request('POST', '/bws/secret/APP_TOKEN/reveal', {})
        assert.equal(res.json.value, 'alpha-secret-2')

        // 删除后同名重建：面板里「删错了再建回来」是基本闭环。
        res = await panel.request('POST', '/bws/secret/COMMON_TOKEN/delete', {})
        assert.equal(res.status, 200, res.text)
        res = await panel.request('GET', '/bws/vault')
        assert.equal(res.json.total, 1)
        res = await panel.request('POST', '/bws/secrets', { key: 'COMMON_TOKEN', value: 'common-secret-2', group: 'common' })
        assert.equal(res.status, 200, res.text)
        res = await panel.request('POST', '/bws/secret/COMMON_TOKEN/reveal', {})
        assert.equal(res.json.value, 'common-secret-2')

        // 清空值：空字符串是合法值，和「留空=不改」区分
        res = await panel.request('POST', '/bws/secrets', { key: 'CLEAR_ME', value: 'x', group: 'app' })
        assert.equal(res.status, 200, res.text)
        res = await panel.request('POST', '/bws/secret/CLEAR_ME', { value: '' })
        assert.equal(res.status, 200, res.text)
        res = await panel.request('POST', '/bws/secret/CLEAR_ME/reveal', {})
        assert.equal(res.json.value, '')
        res = await panel.request('POST', '/bws/secret/CLEAR_ME/delete', {})
        assert.equal(res.status, 200, res.text)

        // 改主口令：旧口令失效、新口令可用、钥匙文件跟着更新
        res = await panel.request('POST', '/bws/passwd', { current: 'correct-horse-A', next: 'correct-horse-B' })
        assert.equal(res.status, 200, res.text)
        // 信封库换口令只重新包裹 vaultKey，不重加密任何一条密文
        assert.equal(res.json.rotated, 0)

        await panel.request('POST', '/bws/lock', {})
        res = await panel.request('POST', '/bws/passphrase/save', { passphrase: 'correct-horse-B' })
        assert.equal(res.status, 423, '锁定态不能写本机口令文件')
        res = await panel.request('POST', '/bws/unlock', { passphrase: 'correct-horse-A' })
        assert.equal(res.status, 401, res.text)
        res = await panel.request('POST', '/bws/unlock', { passphrase: 'correct-horse-B' })
        assert.equal(res.status, 200, res.text)

        res = await panel.request('POST', '/bws/keyfile/save', {})
        assert.equal(res.status, 200, res.text)
        await panel.request('POST', '/bws/lock', {})
        res = await panel.request('POST', '/bws/unlock', { useKeyFile: true })
        assert.equal(res.status, 200, res.text)
        res = await panel.request('POST', '/bws/secret/COMMON_TOKEN/reveal', {})
        assert.equal(res.json.value, 'common-secret-2')

        // 钥匙文件也能改口令：不用再输当前口令
        res = await panel.request('POST', '/bws/passwd', { useKeyFile: true, next: 'correct-horse-C' })
        assert.equal(res.status, 200, res.text)
        // 信封库换口令只重新包裹 vaultKey，不重加密任何一条密文
        assert.equal(res.json.rotated, 0)
        await panel.request('POST', '/bws/lock', {})
        res = await panel.request('POST', '/bws/unlock', { passphrase: 'correct-horse-C' })
        assert.equal(res.status, 200, res.text)

        // 所有写操作都应该落成 git 提交，仓库不能长期是脏的
        assert.equal(await git(host.repoDir, 'status', '--porcelain'), '')
        const index = await readJson(join(host.repoDir, 'meta', 'index.json'))
        assert.equal(index.APP_TOKEN.revision, 2)
        assert.equal(index.COMMON_TOKEN.deleted, false)
        assert.equal(index.COMMON_TOKEN.group, 'common')
      } finally {
        await panel.close()
      }
    })
  } finally {
    await cleanupRoot(root)
  }
})

test('Agent 工具闭环：未授权不可见/不可跑，授权后可列可跑，授权落仓库', async () => {
  const root = await makeRoot()
  try {
    await withHost(root, 'tools', async (host) => {
      const workspaces = makeWorkspaces(root)
      const panel = await startPanel(workspaces)
      try {
        await panel.request('POST', '/bws/setup', { passphrase: 'correct-horse-A' })
        await panel.request('POST', '/bws/groups/save', {
          groups: [
            { id: 'app', title: '应用密钥', tier: 'project' },
            { id: 'common', title: '通用', tier: 'shared' }
          ],
          grants: []
        })
        await panel.request('POST', '/bws/secrets', { key: 'APP_TOKEN', value: 'alpha-secret', group: 'app' })
        await panel.request('POST', '/bws/secrets', { key: 'SHARED_TOKEN', value: 'shared-secret', group: 'common' })

        const alpha = execFor(workspaces[0].path)
        const beta = execFor(workspaces[1].path)
        const list = panel.tools.get('bws_list')
        const run = panel.tools.get('bws_run')
        const grant = panel.tools.get('bws_grant')

        let out = await list.execute({}, alpha)
        assert.equal(out.ok, true, JSON.stringify(out))
        assert.deepEqual(out.secrets.map((s) => s.key), ['SHARED_TOKEN'])

        out = await run.execute({ command: 'node -e "process.stdout.write(String(process.env.SHARED_TOKEN))"', keys: ['SHARED_TOKEN'] }, alpha)
        assert.equal(out.ok, true, JSON.stringify(out))
        assert.equal(out.stdout, 'shared-secret')

        out = await run.execute({ command: 'true', keys: ['APP_TOKEN'] }, alpha)
        assert.equal(out.ok, false, '未授权的项目层凭证不能被注入')

        out = await run.execute({ command: 'true', keys: ['NOPE'] }, alpha)
        assert.equal(out.ok, false, '请求了不存在的键名必须报错，不能静默忽略')
        assert.match(String(out.error), /NOPE/)

        // 授权是管理员动作：ws-alpha 自己对这个分组没有 write，直接用工具授权必须被拒。
        // （0.4 之前这里什么都不检查，任何会话都能给自己挂上项目层分组再读明文。）
        out = await grant.execute({ workspace: 'ws-alpha', group: 'app', level: 'read' }, alpha)
        assert.equal(out.ok, false, '没有 write 权限的工作区不能修改授权：' + JSON.stringify(out))
        assert.match(String(out.error), /没有 write 权限|管理员/)

        out = await list.execute({}, alpha)
        assert.deepEqual(out.secrets.map((s) => s.key), ['SHARED_TOKEN'], '被拒绝的授权不能生效')

        out = await run.execute({ command: 'true', keys: ['APP_TOKEN'] }, alpha)
        assert.equal(out.ok, false, '自我提权失败后仍然读不到项目层')

        // 由人（面板）把 app 分组授给 ws-alpha 后再走工具校验。
        const saved = await panel.request('POST', '/bws/groups/save', {
          groups: [
            { id: 'app', title: '应用密钥', tier: 'project' },
            { id: 'common', title: '通用', tier: 'shared' }
          ],
          grants: [{ workspace: 'ws-alpha', group: 'app', level: 'read' }]
        })
        assert.equal(saved.status, 200, saved.text)

        out = await list.execute({}, alpha)
        assert.deepEqual(out.secrets.map((s) => s.key).sort(), ['APP_TOKEN', 'SHARED_TOKEN'])

        out = await run.execute({ command: 'node -e "process.stdout.write(String(process.env.APP_TOKEN))"', keys: ['APP_TOKEN'] }, alpha)
        assert.equal(out.ok, true, JSON.stringify(out))
        assert.equal(out.stdout, 'alpha-secret')

        out = await run.execute({ command: 'true', keys: ['APP_TOKEN'] }, beta)
        assert.equal(out.ok, false, '授权只对 ws-alpha 生效')

        // 只有 read 的工作区不能给别人写授权（read < write）。
        out = await grant.execute({ workspace: 'ws-beta', group: 'app', level: 'write' }, alpha)
        assert.equal(out.ok, false, 'read 级别不能修改授权：' + JSON.stringify(out))

        // 拿到 write 之后才能授权，且仍然不能给自己提权。
        await panel.request('POST', '/bws/groups/save', {
          groups: [
            { id: 'app', title: '应用密钥', tier: 'project' },
            { id: 'common', title: '通用', tier: 'shared' }
          ],
          grants: [{ workspace: 'ws-alpha', group: 'app', level: 'write' }]
        })
        out = await grant.execute({ workspace: 'ws-beta', group: 'app', level: 'read' }, alpha)
        assert.equal(out.ok, true, '有 write 权限的工作区可以把 read 授出去：' + JSON.stringify(out))

        out = await list.execute({}, beta)
        assert.deepEqual(out.secrets.map((s) => s.key).sort(), ['APP_TOKEN', 'SHARED_TOKEN'])

        out = await run.execute({ command: 'true', keys: ['APP_TOKEN'] }, beta)
        assert.equal(out.ok, true, '被授权后 ws-beta 能读项目层')

        const grants = await readJson(join(host.repoDir, 'meta', 'grants.json'))
        // ws-alpha 自己拿到 write 之后又把 read 授给了 ws-beta，两条都在。
        assert.deepEqual(
          grants.slice().sort((a, b) => a.workspace.localeCompare(b.workspace)),
          [
            { workspace: 'ws-alpha', group: 'app', level: 'write' },
            { workspace: 'ws-beta', group: 'app', level: 'read' }
          ]
        )
        assert.equal(await git(host.repoDir, 'status', '--porcelain'), '')
      } finally {
        await panel.close()
      }
    })
  } finally {
    await cleanupRoot(root)
  }
})

test('CLI 闭环：list/get/run/物化文件/口令回退/改口令', async () => {
  const root = await makeRoot()
  try {
    await withHost(root, 'cli', async (host) => {
      const panel = await startPanel([])
      try {
        await panel.request('POST', '/bws/setup', { passphrase: 'correct-horse-A' })
        await panel.request('POST', '/bws/groups/save', { groups: [{ id: 'app', title: '应用密钥', tier: 'project' }], grants: [] })
        await panel.request('POST', '/bws/secrets', { key: 'APP_TOKEN', value: 'alpha-secret', group: 'app' })
      } finally {
        await panel.close()
      }

      let r = await runCli(['list', '--json'])
      assert.equal(r.code, 0, r.stderr)
      const items = JSON.parse(r.stdout)
      assert.equal(items[0].key, 'APP_TOKEN')

      r = await runCli(['get', 'APP_TOKEN', '--raw'])
      assert.equal(r.code, 0, r.stderr)
      assert.equal(r.stdout, 'alpha-secret')

      r = await runCli(['run', '--key', 'APP_TOKEN', '--', process.execPath, '-e', 'process.stdout.write(String(process.env.APP_TOKEN))'])
      assert.equal(r.code, 0, r.stderr)
      assert.equal(r.stdout, 'alpha-secret')

      // --file 物化到 XDG_RUNTIME_DIR，命令结束后删除
      r = await runCli(['run', '--key', 'APP_TOKEN', '--file', 'APP_TOKEN', '--', 'sh', '-c', 'cat "$DSH_BWS_FILE_APP_TOKEN"'])
      assert.equal(r.code, 0, r.stderr)
      assert.equal(r.stdout, 'alpha-secret')
      await assert.rejects(stat(join(process.env.XDG_RUNTIME_DIR, 'dsh-bws', 'app_token')))

      // 目标文件已存在时不许截断覆盖，更不许事后删掉
      const precious = join(host.dir, 'precious.txt')
      await writeFile(precious, 'do-not-touch', { mode: 0o600 })
      r = await runCli(['run', '--key', 'APP_TOKEN', '--file', `APP_TOKEN=${precious}`, '--', 'true'])
      assert.notEqual(r.code, 0, '覆盖已有文件必须失败')
      assert.equal(await readFile(precious, 'utf8'), 'do-not-touch')

      // 改口令：用钥匙文件认证，改完要导出并提交仓库
      r = await runCli(['passwd', '--new-passphrase', 'correct-horse-B'])
      assert.equal(r.code, 0, r.stderr)
      assert.equal((await readFile(process.env.DSH_BWS_PASSPHRASE_FILE, 'utf8')).trim(), 'correct-horse-B')
      assert.equal(await git(host.repoDir, 'status', '--porcelain'), '')

      // 钥匙文件坏了应回退到口令文件，而不是直接失败
      await writeFile(process.env.DSH_BWS_KEY_FILE, Buffer.alloc(32, 7).toString('base64') + '\n', { mode: 0o600 })
      r = await runCli(['check'])
      assert.equal(r.code, 0, r.stderr)

      r = await runCli(['run', '--require', 'NOPE', '--', 'true'])
      assert.equal(r.code, 4, r.stderr)
    })
  } finally {
    await cleanupRoot(root)
  }
})

test('双机同步闭环：push → 新机 pull 采纳远端盐 → 编辑回传 → 分组同步', async () => {
  const root = await makeRoot()
  try {
    const remote = await makeBareRemote(root)
    const remoteUrl = `file://${remote}`

    // 机器 A：建库、建数据、推送
    await withHost(root, 'a', async (hostA) => {
      const panel = await startPanel([])
      try {
        assert.equal((await panel.request('POST', '/bws/setup', { passphrase: 'correct-horse-A' })).status, 200)
        assert.equal((await panel.request('POST', '/bws/groups/save', {
          groups: [
            { id: 'app', title: '应用密钥', tier: 'project' },
            { id: 'common', title: '通用', tier: 'shared' }
          ], grants: []
        })).status, 200)
        assert.equal((await panel.request('POST', '/bws/secrets', { key: 'APP_TOKEN', value: 'alpha-secret', group: 'app' })).status, 200)
        assert.equal((await panel.request('POST', '/bws/remotes/save', { remotes: [{ name: 'origin', url: remoteUrl }] })).status, 200)
        const push = await panel.request('POST', '/bws/sync', { direction: 'push' })
        assert.equal(push.status, 200, push.text)
        assert.equal(push.json.success, true, push.text)
        await git(remote, 'rev-parse', '--verify', 'main')

        const cfg = await readJson(join(hostA.env.DSH_BWS_DATA_DIR, 'config.json'))
        assert.ok(cfg.lastSync && cfg.lastSync.at, 'lastSync 要落盘，重启后还能看到「上次同步」')

        // 删掉的远端要从本机 git 配置里移除，否则下次 push 还会推到旧地址
        assert.equal((await panel.request('POST', '/bws/remotes/save', {
          remotes: [{ name: 'origin', url: remoteUrl }, { name: 'old', url: 'file:///tmp/dsh-bws-old-vault' }]
        })).status, 200)
        assert.equal((await panel.request('POST', '/bws/remotes/save', {
          remotes: [{ name: 'origin', url: remoteUrl }]
        })).status, 200)
        assert.deepEqual((await git(hostA.repoDir, 'remote')).trim().split('\n').filter(Boolean), ['origin'])
      } finally {
        await panel.close()
      }
    })

    // 机器 B：先建空金库，再拉取（历史不相交）
    await withHost(root, 'b', async () => {
      const panel = await startPanel([])
      try {
        assert.equal((await panel.request('POST', '/bws/setup', { passphrase: 'correct-horse-A' })).status, 200)
        assert.equal((await panel.request('POST', '/bws/remotes/save', { remotes: [{ name: 'origin', url: remoteUrl }] })).status, 200)
        const pull = await panel.request('POST', '/bws/sync', { direction: 'pull' })
        assert.equal(pull.status, 200, pull.text)
        assert.equal(pull.json.success, true, pull.text)
        assert.equal(pull.json.relock, true, '采纳远端盐后必须要求重新解锁')

        let vault = await panel.request('GET', '/bws/vault')
        assert.equal(vault.json.locked, true)
        assert.equal((await panel.request('POST', '/bws/unlock', { passphrase: 'correct-horse-A' })).status, 200)
        vault = await panel.request('GET', '/bws/vault')
        assert.equal(vault.json.total, 1)
        const reveal = await panel.request('POST', '/bws/secret/APP_TOKEN/reveal', {})
        assert.equal(reveal.json.value, 'alpha-secret')

        // B 上编辑 + 新键 + 新分组，再推回
        assert.equal((await panel.request('POST', '/bws/secret/APP_TOKEN', { value: 'beta-secret' })).status, 200)
        assert.equal((await panel.request('POST', '/bws/secrets', { key: 'B_TOKEN', value: 'bee-secret', group: 'app' })).status, 200)
        assert.equal((await panel.request('POST', '/bws/groups/save', {
          groups: [
            { id: 'app', title: '应用密钥', tier: 'project' },
            { id: 'common', title: '通用', tier: 'shared' },
            { id: 'mobile', title: '移动端', tier: 'project' }
          ], grants: []
        })).status, 200)
        const pushB = await panel.request('POST', '/bws/sync', { direction: 'push' })
        assert.equal(pushB.json.success, true, pushB.text)
      } finally {
        await panel.close()
      }
    })

    // 机器 A 再拉取：值、新键、新分组都要回来
    await withHost(root, 'a', async () => {
      const panel = await startPanel([])
      try {
        assert.equal((await panel.request('POST', '/bws/unlock', { passphrase: 'correct-horse-A' })).status, 200)
        const pull = await panel.request('POST', '/bws/sync', { direction: 'pull' })
        assert.equal(pull.json.success, true, pull.text)
        const vault = await panel.request('GET', '/bws/vault')
        assert.deepEqual(vault.json.secrets.map((s) => s.key).sort(), ['APP_TOKEN', 'B_TOKEN'])
        assert.ok(vault.json.groups.some((g) => g.id === 'mobile'), 'B 上新增的分组要同步回来')
        const reveal = await panel.request('POST', '/bws/secret/APP_TOKEN/reveal', {})
        assert.equal(reveal.json.value, 'beta-secret')
      } finally {
        await panel.close()
      }
    })
    // A 换口令并推送：B 的本地盐过期，拉取必须失败且不能把半截仓库留下
    let remoteHeadAfterRotate
    await withHost(root, 'a', async () => {
      const panel = await startPanel([])
      try {
        assert.equal((await panel.request('POST', '/bws/unlock', { passphrase: 'correct-horse-A' })).status, 200)
        assert.equal((await panel.request('POST', '/bws/passwd', {
          current: 'correct-horse-A', next: 'correct-horse-D'
        })).status, 200)
        const push = await panel.request('POST', '/bws/sync', { direction: 'push' })
        assert.equal(push.json.success, true, push.text)
        remoteHeadAfterRotate = (await git(remote, 'rev-parse', 'HEAD')).trim()
      } finally {
        await panel.close()
      }
    })
    await withHost(root, 'b', async () => {
      const panel = await startPanel([])
      try {
        assert.equal((await panel.request('POST', '/bws/unlock', { passphrase: 'correct-horse-A' })).status, 200)
        const pull = await panel.request('POST', '/bws/sync', { direction: 'pull' })
        // 信封库：远端换口令只是换了 vaultKey 的包裹；本机验过清单后采纳新 kdf，
        // 数据密钥不变，所以不需要重建金库，只要锁定后用新口令重新解锁。
        assert.equal(pull.status, 200, pull.text)
        assert.equal(pull.json.success, true, pull.text)
        assert.equal(pull.json.relock, true, pull.text)
        assert.equal((await panel.request('POST', '/bws/unlock', { passphrase: 'correct-horse-A' })).status, 401)
        assert.equal((await panel.request('POST', '/bws/unlock', { passphrase: 'correct-horse-D' })).status, 200)
        assert.equal((await panel.request('POST', '/bws/secret/APP_TOKEN/reveal', {})).json.value, 'beta-secret')
        assert.equal((await git(remote, 'rev-parse', 'HEAD')).trim(), remoteHeadAfterRotate,
          '拉取不能改动远端')
      } finally {
        await panel.close()
      }
    })

    // 机器 C：本地已有凭证的独立金库，绝不能被远端 reset 覆盖
    await withHost(root, 'c', async () => {
      const panel = await startPanel([])
      try {
        assert.equal((await panel.request('POST', '/bws/setup', { passphrase: 'correct-horse-C' })).status, 200)
        assert.equal((await panel.request('POST', '/bws/groups/save', {
          groups: [{ id: 'common', title: '通用', tier: 'shared' }], grants: []
        })).status, 200)
        assert.equal((await panel.request('POST', '/bws/secrets', { key: 'LOCAL_ONLY', value: 'c-secret', group: 'common' })).status, 200)
        assert.equal((await panel.request('POST', '/bws/remotes/save', { remotes: [{ name: 'origin', url: remoteUrl }] })).status, 200)
        const pull = await panel.request('POST', '/bws/sync', { direction: 'pull' })
        assert.equal(pull.status, 200, pull.text)
        assert.equal(pull.json.success, false, '两个独立金库不能自动合并')
        assert.equal(pull.json.pull.results[0].unrelated, true)
        assert.match(pull.json.pull.results[0].error, /没有共同历史/)
        assert.equal((await panel.request('POST', '/bws/secret/LOCAL_ONLY/reveal', {})).json.value, 'c-secret')
        assert.equal((await panel.request('POST', '/bws/secret/APP_TOKEN/reveal', {})).status, 404)
      } finally {
        await panel.close()
      }
    })
  } finally {
    await cleanupRoot(root)
  }
})

test('空闲锁定：状态轮询不续期，到点锁定，写操作续期', async () => {
  const root = await makeRoot()
  try {
    await withHost(root, 'lock', async () => {
      const panel = await startPanel([])
      const { __testing, __advanceIdleClock } = await import('../index.js')
      try {
        await panel.request('POST', '/bws/setup', { passphrase: 'correct-horse-A' })
        await panel.request('POST', '/bws/config/save', { autoLockMinutes: 1 })
        assert.equal(typeof __testing?.tickAutoLock, 'function')

        // 0.4.2 起「解锁」本身就会重置空闲时钟（sessionStartedAt），所以刚解锁时
        // lastActivityAt 是 0；这里显式给一个非 0 值，才能验证轮询不续期。
        __testing.setLastActivityAt(Date.now())
        const before = __testing.lastActivityAt()
        await new Promise((r) => setTimeout(r, 20))
        await panel.request('GET', '/bws/status')
        assert.equal(__testing.lastActivityAt(), before, '面板的 30 秒状态轮询不算用户活动')

        // 把空闲时钟往前拨 61 秒：比改 lastActivityAt 更贴近真实（解锁后什么都没做）。
        __advanceIdleClock(61_000)
        __testing.tickAutoLock()
        let res = await panel.request('GET', '/bws/status')
        assert.equal(res.json.locked, true)
        res = await panel.request('POST', '/bws/secret/APP_TOKEN/reveal', {})
        assert.equal(res.status, 423)

        await panel.request('POST', '/bws/unlock', { passphrase: 'correct-horse-A' })
        const t = __testing.lastActivityAt()
        await panel.request('POST', '/bws/groups/save', { groups: [{ id: 'common', title: '通用', tier: 'shared' }], grants: [] })
        assert.ok(__testing.lastActivityAt() >= t, '真正的写操作要续期')
      } finally {
        await panel.close()
      }
    })
  } finally {
    await cleanupRoot(root)
  }
})
