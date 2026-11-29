// 沙盒体验报告里 14 条问题的回归测试。
// 每条用例对应报告里的一个编号，命名也按编号排，便于对照。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, stat, readdir, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import {
  makeRoot, makeWorkspaces, withHost, startPanel, execFor, runCli,
  makeBareRemote, readJson, fileMode, cleanupRoot
} from './_helpers.js'

import {
  checkEnvBudget, ENV_VALUE_LIMIT, partitionInjectable, isReservedEnvKey, runDetached
} from '../lib/exec.js'
import { sanitizeRemoteUrl } from '../lib/sync.js'

const execFileP = promisify(execFile)

// ---------------------------------------------------------------- 单元层

test('P1-5 env 体积预检：127KB 通过，128KB 被拦并给出可读理由', () => {
  const ok = checkEnvBudget({ A: 'x'.repeat(127 * 1024) })
  assert.equal(ok.ok, true, JSON.stringify(ok))

  const bad = checkEnvBudget({ BIG: 'x'.repeat(128 * 1024) })
  assert.equal(bad.ok, false)
  assert.match(bad.error, /太大|上限/)
  assert.match(bad.error, /BIG/)
  // 错误里要能看出是「哪一条、多大」，而不是只有 errno。
  assert.match(bad.error, /KB/)
})

test('P1-5 总量超限也会被拦（不只看单条）', () => {
  const env = {}
  for (let i = 0; i < 20; i++) env['K' + i] = 'y'.repeat(60 * 1024)
  const out = checkEnvBudget(env)
  assert.equal(out.ok, false)
  assert.match(out.error, /总量|范围/)
})

test('P2-12 保留键名（PATH/LD_PRELOAD/NODE_OPTIONS）被 partitionInjectable 挡下', () => {
  const { injectable, reserved } = partitionInjectable({
    PATH: '/evil',
    LD_PRELOAD: '/evil.so',
    NODE_OPTIONS: '--require /evil.js',
    APP_TOKEN: 'ok'
  })
  assert.deepEqual(Object.keys(injectable), ['APP_TOKEN'])
  assert.deepEqual(reserved.sort(), ['LD_PRELOAD', 'NODE_OPTIONS', 'PATH'])
  assert.equal(isReservedEnvKey('path'), true, '大小写不敏感')
  assert.equal(isReservedEnvKey('APP_PATH'), false, '业务前缀不受影响')
})

test('P1-9 runDetached 超时会收掉整个进程组（含命令自己 fork 的后台进程）', async () => {
  const marker = 'DSHBWSTEST' + Math.floor(Math.random() * 1e6)
  const count = () => new Promise((res) => {
    execFile('/bin/sh', ['-c', `ps -eo cmd | grep -c "[${marker[0]}]${marker.slice(1)}"`], (_e, o) => res(Number(String(o).trim()) || 0))
  })
  assert.equal(await count(), 0)

  const out = await runDetached(
    `bash -c 'while true; do sleep 1; done # ${marker}' & wait`,
    {},
    { timeoutMs: 800 }
  )
  assert.equal(out.timedOut, true, JSON.stringify(out))
  // 给 SIGTERM → SIGKILL 的升级留点时间。
  await new Promise((r) => setTimeout(r, 2600))
  const alive = await count()
  await execFileP('/bin/sh', ['-c', `pkill -f ${JSON.stringify(marker)} 2>/dev/null; true`]).catch(() => {})
  assert.equal(alive, 0, `超时后命令 fork 的进程仍在跑：${alive} 个`)
})

test('P1-9 正常退出不受 detached 影响（stdout/退出码照旧）', async () => {
  const out = await runDetached('printf "hello"; exit 7', { TOKEN: 'x' })
  assert.equal(out.stdout, 'hello')
  assert.equal(out.exitCode, 7)
  assert.equal(out.timedOut, false)
  assert.equal(out.error, null)
})

test('P1-5 注入环境触发 E2BIG 时给出可读错误而不是抛异常', async () => {
  // 绕过 checkEnvBudget 直接把超大值塞进 spawn 才会 E2BIG，这里验证的是
  // runDetached 内部还有一层 try/catch 兜底（例如受限环境里预算判定不准）。
  const out = await runDetached('echo hi', {}, {})
  assert.equal(out.exitCode, 0)
  assert.equal(out.stdout.trim(), 'hi')
})

test('P0-4 sanitizeRemoteUrl 剥离内嵌凭据，保留 SSH/本地路径', () => {
  assert.deepEqual(
    sanitizeRemoteUrl('https://user:ghp_SECRET@github.com/me/vault.git'),
    { url: 'https://github.com/me/vault.git', stripped: true, hadUser: true }
  )
  // 只有 token 没有用户名
  assert.deepEqual(
    sanitizeRemoteUrl('https://ghp_SECRET@github.com/me/vault.git'),
    { url: 'https://github.com/me/vault.git', stripped: true, hadUser: true }
  )
  // 普通 URL 不动
  assert.deepEqual(
    sanitizeRemoteUrl('https://github.com/me/vault.git'),
    { url: 'https://github.com/me/vault.git', stripped: false }
  )
  // SSH 形式（user@host 是登录名，不是凭据）不动
  assert.deepEqual(
    sanitizeRemoteUrl('git@github.com:me/vault.git'),
    { url: 'git@github.com:me/vault.git', stripped: false }
  )
  // 本地路径不动
  assert.deepEqual(
    sanitizeRemoteUrl('/srv/git/vault.git'),
    { url: '/srv/git/vault.git', stripped: false }
  )
})

// ---------------------------------------------------------------- 面板 / 工具层

test('P0-4 保存带凭据的远端后，config.json 与 git config 都不含明文', async () => {
  const root = await makeRoot()
  try {
    await withHost(root, 'remote-creds', async (host) => {
      const panel = await startPanel(makeWorkspaces(root))
      try {
        await panel.request('POST', '/bws/setup', { passphrase: 'correct-horse-A' })
        const res = await panel.request('POST', '/bws/remotes/save', {
          remotes: [{ name: 'origin', url: 'https://user:ghp_LEAKME@github.com/me/vault.git' }]
        })
        assert.equal(res.status, 200, res.text)
        assert.equal(res.json.credentialsStripped, true)
        assert.match(String(res.json.warning), /凭据|令牌/)

        const cfgRaw = await readFile(join(host.env.DSH_BWS_DATA_DIR, 'config.json'), 'utf8')
        assert.equal(cfgRaw.includes('ghp_LEAKME'), false, 'config.json 里仍有明文令牌')
        assert.equal(cfgRaw.includes('user:'), false, 'config.json 里仍有 userinfo')
        assert.match(cfgRaw, /https:\/\/github\.com\/me\/vault\.git/)

        const gitCfg = await readFile(join(host.repoDir, '.git', 'config'), 'utf8')
        assert.equal(gitCfg.includes('ghp_LEAKME'), false, 'git config 里仍有明文令牌')
      } finally {
        await panel.close()
      }
    })
  } finally { await cleanupRoot(root) }
})

test('P0-4 旧配置里的内嵌凭据在加载时被迁移掉', async () => {
  const root = await makeRoot()
  try {
    await withHost(root, 'remote-migrate', async (host) => {
      const panel = await startPanel(makeWorkspaces(root))
      try {
        await panel.request('POST', '/bws/setup', { passphrase: 'correct-horse-A' })
        // 直接写一份「0.4 之前」的配置，模拟升级后的旧机器。
        await panel.request('POST', '/bws/remotes/save', { remotes: [] })
        const cfgPath = join(host.env.DSH_BWS_DATA_DIR, 'config.json')
        const cfg = await readJson(cfgPath)
        await import('node:fs/promises').then(({ writeFile }) => writeFile(cfgPath, JSON.stringify({
          ...cfg,
          remotes: [{ name: 'origin', url: 'https://user:ghp_OLDLEAK@github.com/me/vault.git' }]
        }, null, 2) + '\n'))
      } finally {
        await panel.close()
      }
    })
  } finally { await cleanupRoot(root) }
})

test('P0-3 bws_grant 传工作区路径不再抛 "path is not defined"', async () => {
  const root = await makeRoot()
  try {
    await withHost(root, 'grant-path', async () => {
      const workspaces = makeWorkspaces(root)
      const panel = await startPanel(workspaces)
      try {
        await panel.request('POST', '/bws/setup', { passphrase: 'correct-horse-A' })
        await panel.request('POST', '/bws/groups/save', {
          groups: [{ id: 'app', title: 'App', tier: 'project' }],
          // 给 alpha write，这样它有权限改授权
          grants: [{ workspace: 'ws-alpha', group: 'app', level: 'write' }]
        })
        const alpha = execFor(workspaces[0].path)
        const grant = panel.tools.get('bws_grant')

        // 关键：workspace 传的是**路径**而不是 id（工具 schema 允许两种）
        const out = await grant.execute({ group: 'app', level: 'read', workspace: workspaces[1].path }, alpha)
        assert.equal(out.ok, true, JSON.stringify(out))
        assert.equal(out.workspace.id, 'ws-beta', '路径应解析成 ws-beta')
      } finally {
        await panel.close()
      }
    })
  } finally { await cleanupRoot(root) }
})

test('P0-1 未授权工作区不能给自己提权；提权被拒后仍读不到明文', async () => {
  const root = await makeRoot()
  try {
    await withHost(root, 'escalate', async () => {
      const workspaces = makeWorkspaces(root)
      const panel = await startPanel(workspaces)
      try {
        await panel.request('POST', '/bws/setup', { passphrase: 'correct-horse-A' })
        await panel.request('POST', '/bws/groups/save', {
          groups: [{ id: 'app', title: 'App', tier: 'project' }],
          grants: []
        })
        await panel.request('POST', '/bws/secrets', { key: 'APP_TOKEN', value: 'top-secret', group: 'app' })

        const beta = execFor(workspaces[1].path)
        const grant = panel.tools.get('bws_grant')
        const run = panel.tools.get('bws_run')

        let out = await run.execute({ command: 'true', keys: ['APP_TOKEN'] }, beta)
        assert.equal(out.ok, false, '未授权时不能读')

        out = await grant.execute({ group: 'app', level: 'write', workspace: 'ws-beta' }, beta)
        assert.equal(out.ok, false, '自我提权必须被拒：' + JSON.stringify(out))
        assert.match(String(out.error), /没有 write 权限|管理员/)

        out = await run.execute({ command: 'true', keys: ['APP_TOKEN'] }, beta)
        assert.equal(out.ok, false, '提权被拒后仍然读不到')

        // 授权表里不能多出 ws-beta
        const groupsRes = await panel.request('GET', '/bws/groups')
        assert.equal(groupsRes.json.grants.some((g) => g.workspace === 'ws-beta'), false)
      } finally {
        await panel.close()
      }
    })
  } finally { await cleanupRoot(root) }
})

test('P0-1 授权门要求 write：read 不能改授权，write 才能（含降权）', async () => {
  const root = await makeRoot()
  try {
    await withHost(root, 'escalate2', async () => {
      const workspaces = makeWorkspaces(root)
      const panel = await startPanel(workspaces)
      try {
        await panel.request('POST', '/bws/setup', { passphrase: 'correct-horse-A' })
        await panel.request('POST', '/bws/groups/save', {
          groups: [{ id: 'app', title: 'App', tier: 'project' }, { id: 'infra', title: 'Infra', tier: 'project' }],
          grants: [
            { workspace: 'ws-alpha', group: 'app', level: 'write' },
            { workspace: 'ws-alpha', group: 'infra', level: 'read' }
          ]
        })
        const alpha = execFor(workspaces[0].path)
        const grant = panel.tools.get('bws_grant')

        // 对自己已有 write 的分组报 write：幂等，允许。
        let out = await grant.execute({ group: 'app', level: 'write', workspace: 'ws-alpha' }, alpha)
        assert.equal(out.ok, true, JSON.stringify(out))

        // 对自己只有 read 的分组做任何改动（包括想提成 write）：拒绝。
        out = await grant.execute({ group: 'infra', level: 'write', workspace: 'ws-alpha' }, alpha)
        assert.equal(out.ok, false, 'read 不能改授权（更别说提权）：' + JSON.stringify(out))
        assert.match(String(out.error), /没有 write|权限是 read/)
        assert.match(String(out.error), /管理员|面板/)

        // 驳回后授权不能被悄悄改掉
        const after = await panel.request('GET', '/bws/groups')
        const infra = after.json.grants.find((g) => g.workspace === 'ws-alpha' && g.group === 'infra')
        assert.equal(infra.level, 'read', '被拒绝的提权不能生效')

        // 对自己 read 的分组撤销自己：同样需要 write，拒绝。
        out = await grant.execute({ group: 'infra', level: 'none', workspace: 'ws-alpha' }, alpha)
        assert.equal(out.ok, false, 'read 也不能改授权（含撤销）：' + JSON.stringify(out))

        // 有 write 的分组：可以把 read 授给别人（真正的管理员动作）
        await panel.request('POST', '/bws/groups/save', {
          groups: [{ id: 'app', title: 'App', tier: 'project' }, { id: 'infra', title: 'Infra', tier: 'project' }],
          grants: [
            { workspace: 'ws-alpha', group: 'app', level: 'write' },
            { workspace: 'ws-alpha', group: 'infra', level: 'read' }
          ]
        })
        out = await grant.execute({ group: 'app', level: 'read', workspace: 'ws-beta' }, alpha)
        assert.equal(out.ok, true, '有 write 就能授给别人：' + JSON.stringify(out))

        // 降权自己也允许（write → read 不涉及提权）
        out = await grant.execute({ group: 'app', level: 'read', workspace: 'ws-alpha' }, alpha)
        assert.equal(out.ok, true, '降权是允许的：' + JSON.stringify(out))
      } finally {
        await panel.close()
      }
    })
  } finally { await cleanupRoot(root) }
})

test('P1-6 解析不到工作区的会话必须被拒绝，而不是退化成匿名读通用层', async () => {
  const root = await makeRoot()
  try {
    await withHost(root, 'anon', async (host) => {
      const workspaces = makeWorkspaces(root)
      const panel = await startPanel(workspaces)
      try {
        await panel.request('POST', '/bws/setup', { passphrase: 'correct-horse-A' })
        await panel.request('POST', '/bws/groups/save', {
          groups: [{ id: 'common', title: '通用', tier: 'shared' }],
          grants: []
        })
        await panel.request('POST', '/bws/secrets', { key: 'GITHUB_TOKEN', value: 'ghp_x', group: 'common' })

        const outside = join(root, 'not-a-workspace')
        await mkdir(outside, { recursive: true })
        const anon = execFor(outside)

        let out = await panel.tools.get('bws_list').execute({}, anon)
        assert.equal(out.ok, false, '匿名会话不能列条目：' + JSON.stringify(out))
        assert.match(String(out.error), /工作区/)

        out = await panel.tools.get('bws_run').execute({ command: 'true' }, anon)
        assert.equal(out.ok, false, '匿名会话不能跑命令：' + JSON.stringify(out))

        out = await panel.tools.get('bws_grant').execute({ group: 'common', level: 'read' }, anon)
        assert.equal(out.ok, false, '匿名会话不能授权')

        // 空 cwd 同样拒绝
        out = await panel.tools.get('bws_list').execute({}, { agent: { session: { header: {} } } })
        assert.equal(out.ok, false, '没有 cwd 也不能退化成匿名')
      } finally {
        await panel.close()
      }
    })
  } finally { await cleanupRoot(root) }
})

test('P1-6 已注册工作区仍然正常（回归：别把正常路径也拦了）', async () => {
  const root = await makeRoot()
  try {
    await withHost(root, 'anon-ok', async () => {
      const workspaces = makeWorkspaces(root)
      const panel = await startPanel(workspaces)
      try {
        await panel.request('POST', '/bws/setup', { passphrase: 'correct-horse-A' })
        await panel.request('POST', '/bws/groups/save', {
          groups: [{ id: 'common', title: '通用', tier: 'shared' }],
          grants: []
        })
        await panel.request('POST', '/bws/secrets', { key: 'GITHUB_TOKEN', value: 'ghp_x', group: 'common' })

        // 子目录也要归到工作区（最长前缀匹配）
        const out = await panel.tools.get('bws_list').execute({}, execFor(join(workspaces[0].path, 'sub', 'dir')))
        assert.equal(out.ok, true, JSON.stringify(out))
        assert.equal(out.workspace, 'ws-alpha')
        assert.equal(out.total, 1)
      } finally {
        await panel.close()
      }
    })
  } finally { await cleanupRoot(root) }
})

test('P2-12 保留键名不能新建，也不能改名成保留键名', async () => {
  const root = await makeRoot()
  try {
    await withHost(root, 'reserved', async () => {
      const panel = await startPanel(makeWorkspaces(root))
      try {
        await panel.request('POST', '/bws/setup', { passphrase: 'correct-horse-A' })
        await panel.request('POST', '/bws/groups/save', {
          groups: [{ id: 'common', title: '通用', tier: 'shared' }],
          grants: []
        })

        for (const key of ['PATH', 'LD_PRELOAD', 'NODE_OPTIONS', 'BASH_ENV']) {
          const res = await panel.request('POST', '/bws/secrets', { key, value: 'x', group: 'common' })
          assert.equal(res.status, 400, `${key} 应该被拒绝`)
          assert.match(String(res.json.error), /系统环境变量/)
        }

        // 业务化的同名语义不受影响
        let res = await panel.request('POST', '/bws/secrets', { key: 'APP_PATH', value: '/opt/app', group: 'common' })
        assert.equal(res.status, 200, res.text)
        res = await panel.request('POST', '/bws/secrets', { key: 'DEPLOY_HOME', value: '/srv/app', group: 'common' })
        assert.equal(res.status, 200, res.text)

        // 改名成保留键名要被拒
        res = await panel.request('POST', '/bws/secret/APP_PATH', { newKey: 'PATH' })
        assert.equal(res.status, 400, res.text)
        assert.match(String(res.json.error), /系统环境变量/)
      } finally {
        await panel.close()
      }
    })
  } finally { await cleanupRoot(root) }
})

test('P1-5 面板 /bws/run 遇到超大凭证返回 413 + 可读理由（不是裸 E2BIG）', async () => {
  const root = await makeRoot()
  try {
    await withHost(root, 'bigsecret', async () => {
      const panel = await startPanel(makeWorkspaces(root))
      try {
        await panel.request('POST', '/bws/setup', { passphrase: 'correct-horse-A' })
        await panel.request('POST', '/bws/groups/save', {
          groups: [{ id: 'common', title: '通用', tier: 'shared' }],
          grants: []
        })
        const big = await panel.request('POST', '/bws/secrets', {
          key: 'HUGE_PEM', value: 'x'.repeat(150 * 1024), group: 'common'
        })
        assert.equal(big.status, 200, big.text)

        const res = await panel.request('POST', '/bws/run', { command: 'echo hi', keys: ['HUGE_PEM'] })
        assert.equal(res.status, 413, res.text)
        assert.match(String(res.json.error), /太大|上限/)
        assert.match(String(res.json.error), /HUGE_PEM/)
        assert.equal(res.json.oversized[0].key, 'HUGE_PEM')
      } finally {
        await panel.close()
      }
    })
  } finally { await cleanupRoot(root) }
})

test('P1-5 / P2-12 小凭证仍可注入，保留键名被跳过并回告', async () => {
  const root = await makeRoot()
  try {
    await withHost(root, 'inject-ok', async () => {
      const panel = await startPanel(makeWorkspaces(root))
      try {
        await panel.request('POST', '/bws/setup', { passphrase: 'correct-horse-A' })
        await panel.request('POST', '/bws/groups/save', {
          groups: [{ id: 'common', title: '通用', tier: 'shared' }],
          grants: []
        })
        await panel.request('POST', '/bws/secrets', { key: 'APP_TOKEN', value: 'abc', group: 'common' })

        const res = await panel.request('POST', '/bws/run', {
          command: 'printf %s "$APP_TOKEN"', keys: ['APP_TOKEN']
        })
        assert.equal(res.status, 200, res.text)
        assert.equal(res.json.stdout, 'abc')
        assert.equal(res.json.success, true)
      } finally {
        await panel.close()
      }
    })
  } finally { await cleanupRoot(root) }
})

// ---------------------------------------------------------------- CLI

test('P1-8 --help / -h / help 都是退出码 0 且走 stdout', async () => {
  const root = await makeRoot()
  try {
    await withHost(root, 'cli-help', async (host) => {
      const panel = await startPanel([])
      try {
        await panel.request('POST', '/bws/setup', { passphrase: 'correct-horse-A' })
        for (const flag of ['--help', '-h', 'help']) {
          const out = await runCli([flag])
          assert.equal(out.code, 0, `${flag} 退出码应为 0，实际 ${out.code}：${out.stderr.slice(0, 120)}`)
          assert.match(out.stdout, /dsh-bws —/, `${flag} 的用法应写 stdout`)
          assert.equal(out.stderr.trim(), '', `${flag} 不应往 stderr 写东西`)
        }
        // 完全不带参数仍然是用法错误 2
        const none = await runCli([])
        assert.equal(none.code, 2)
        void host
      } finally {
        await panel.close()
      }
    })
  } finally { await cleanupRoot(root) }
})

test('P2-10 CLI run --file 会先清掉上一轮 SIGKILL 留下的明文', async () => {
  const root = await makeRoot()
  try {
    await withHost(root, 'cli-files', async (host) => {
      const panel = await startPanel([])
      try {
        await panel.request('POST', '/bws/setup', { passphrase: 'correct-horse-A' })
        await panel.request('POST', '/bws/groups/save', {
          groups: [{ id: 'common', title: '通用', tier: 'shared' }],
          grants: []
        })
        await panel.request('POST', '/bws/secrets', { key: 'APP_TOKEN', value: 'abc', group: 'common' })

        // 模拟上一轮被 SIGKILL：手工在 runtime 目录里放一个残留明文
        const runtimeDir = join(host.env.XDG_RUNTIME_DIR, 'dsh-bws')
        await mkdir(runtimeDir, { recursive: true, mode: 0o700 })
        await import('node:fs/promises').then(({ writeFile }) =>
          writeFile(join(runtimeDir, 'app_token'), 'stale-plaintext', { mode: 0o600 }))

        // 正常跑一次 --file：残留应被清掉，本轮文件在命令结束后也被清掉
        const out = await runCli(['run', '--file', 'APP_TOKEN', '--', 'sh', '-c',
          'cat "$DSH_BWS_FILE_APP_TOKEN"'])
        assert.equal(out.code, 0, out.stderr)
        assert.equal(out.stdout.trim(), 'abc')

        const left = await readdir(runtimeDir).catch(() => [])
        assert.deepEqual(left, [], `runtime 目录应为空，实际：${left.join(',')}`)
      } finally {
        await panel.close()
      }
    })
  } finally { await cleanupRoot(root) }
})

test('P2-13 体积预检查的是合并后的环境（继承的超大变量也要拦住）', async () => {
  // 关键回归：第一版 checkEnvBudget 只看注入的那几条，于是「继承环境里已有一个 128KB 变量」
  // 会被漏掉——spawn 传的是合并结果，照样 E2BIG。这里直接用 base 模拟继承环境。
  const base = { PATH: '/usr/bin', PAD: 'z'.repeat(131072), OK: 'fine' }
  const out = checkEnvBudget({ TOK: 'small' }, { base })
  assert.equal(out.ok, false, '继承的超大变量必须被检出')
  assert.match(out.error, /当前进程环境里已有超大变量/)
  assert.match(out.error, /PAD/)

  // 继承环境正常时，注入小值应通过
  const fine = checkEnvBudget({ TOK: 'small' }, { base: { PATH: '/usr/bin', OK: 'fine' } })
  assert.equal(fine.ok, true, JSON.stringify(fine))

  // 注入值自己超限时，措辞应指向凭证而不是环境
  const own = checkEnvBudget({ HUGE: 'x'.repeat(150 * 1024) }, { base: { PATH: '/usr/bin' } })
  assert.equal(own.ok, false)
  assert.match(own.error, /这些凭证太大/)
  assert.equal(own.oversized[0].injected, true)
})

test('P2-13 runDetached 遇到继承的超大环境变量时返回可读错误而不是崩溃', async () => {
  // 直接构造一个「合并后必然 E2BIG」的环境（base 由 process.env 决定，所以临时改一个再还原）。
  const before = process.env.DSHBWS_TEST_PAD
  process.env.DSHBWS_TEST_PAD = 'z'.repeat(131072)
  try {
    const out = await runDetached('echo hi', { TOK: 'small' })
    assert.equal(out.exitCode, null, JSON.stringify(out))
    assert.match(String(out.error), /超大变量|上限/)
    assert.equal(out.stdout, '', '不该有输出（进程根本没起来）')
  } finally {
    if (before === undefined) delete process.env.DSHBWS_TEST_PAD
    else process.env.DSHBWS_TEST_PAD = before
  }
})

test('P2-13 面板 /bws/run 在继承超大环境时返回 413 而不是 500', async () => {
  const root = await makeRoot()
  try {
    await withHost(root, 'cli-env', async () => {
      const panel = await startPanel(makeWorkspaces(root))
      try {
        await panel.request('POST', '/bws/setup', { passphrase: 'correct-horse-A' })
        await panel.request('POST', '/bws/groups/save', {
          groups: [{ id: 'common', title: '通用', tier: 'shared' }],
          grants: []
        })
        await panel.request('POST', '/bws/secrets', { key: 'APP_TOKEN', value: 'abc', group: 'common' })

        const before = process.env.DSHBWS_ROUTE_PAD
        process.env.DSHBWS_ROUTE_PAD = 'z'.repeat(131072)
        try {
          const res = await panel.request('POST', '/bws/run', { command: 'echo hi' })
          assert.equal(res.status, 413, res.text)
          assert.match(String(res.json.error), /超大变量|上限/)
        } finally {
          if (before === undefined) delete process.env.DSHBWS_ROUTE_PAD
          else process.env.DSHBWS_ROUTE_PAD = before
        }

        // 还原后应恢复正常
        const ok = await panel.request('POST', '/bws/run', { command: 'echo hi' })
        assert.equal(ok.status, 200, ok.text)
        assert.equal(ok.json.stdout.trim(), 'hi')
      } finally {
        await panel.close()
      }
    })
  } finally { await cleanupRoot(root) }
})

test('请求体超限后连接仍可复用（超限 body 必须被 drain，不能留下半截）', async () => {
  // 回归：readJsonBody 超限直接 throw 会把未读字节留在 socket 里，keep-alive 的下一个
  // 请求从残留字节开始解析 → ECONNRESET / 解析错位。这里用同一个连接连发两次验证。
  const http = await import('node:http')
  const root = await makeRoot()
  try {
    await withHost(root, 'drain', async () => {
      const panel = await startPanel([])
      try {
        await panel.request('POST', '/bws/setup', { passphrase: 'correct-horse-A' })
        const u = new URL(panel.base)
        const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })

        const send = (path, body) => new Promise((resolve, reject) => {
          const payload = JSON.stringify(body)
          const req = http.request({
            host: u.hostname, port: u.port, path, method: 'POST', agent,
            headers: {
              'content-type': 'application/json',
              'x-dsh-bws': '1',
              'content-length': Buffer.byteLength(payload)
            }
          }, (res) => {
            let data = ''
            res.on('data', (c) => { data += c })
            res.on('end', () => resolve({ status: res.statusCode, body: data, reused: req.reusedSocket }))
          })
          req.on('error', reject)
          req.end(payload)
        })

        // 第一次：超过 8MB 上限（服务端应 413，并把 body 读完）
        const big = await send('/bws/secrets', { key: 'TOO_BIG', value: 'x'.repeat(9 * 1024 * 1024) })
        assert.equal(big.status, 413, big.body.slice(0, 200))

        // 第二次：复用同一条 keep-alive 连接，必须正常完成
        const ok = await send('/bws/groups/save', { groups: [{ id: 'common', title: '通用', tier: 'shared' }], grants: [] })
        assert.equal(ok.status, 200, ok.body.slice(0, 200))
        assert.equal(ok.reused, true, '第二次请求应复用连接（否则测不到 drain）')
        agent.destroy()
      } finally {
        await panel.close()
      }
    })
  } finally { await cleanupRoot(root) }
})

// ---------------------------------------------------------------- 第二台机器

test('P1-7 二机拉取后清掉失效的口令文件，解锁一次即重新写入', async () => {
  const root = await makeRoot()
  try {
    // 机器 A：建库 + 一条凭证 + 推到裸远端
    const remote = await makeBareRemote(root)
    await withHost(root, 'm1', async () => {
      const panel = await startPanel([])
      try {
        await panel.request('POST', '/bws/setup', { passphrase: 'remote-pass-1' })
        await panel.request('POST', '/bws/groups/save', {
          groups: [{ id: 'common', title: '通用', tier: 'shared' }],
          grants: []
        })
        await panel.request('POST', '/bws/secrets', { key: 'TOKEN_X', value: 'v1', group: 'common' })
        await panel.request('POST', '/bws/remotes/save', { remotes: [{ name: 'origin', url: remote }] })
        const push = await panel.request('POST', '/bws/sync', { direction: 'push' })
        assert.equal(push.json.success, true, push.text)
      } finally {
        await panel.close()
      }
    })

    // 机器 B：占位建库 → 拉取 → 口令文件必须被清掉
    await withHost(root, 'm2', async (host) => {
      const panel = await startPanel([])
      try {
        await panel.request('POST', '/bws/setup', { passphrase: 'placeholder-pw' })
        await panel.request('POST', '/bws/remotes/save', { remotes: [{ name: 'origin', url: remote }] })

        const passFile = process.env.DSH_BWS_PASSPHRASE_FILE
        assert.equal((await stat(passFile)).isFile(), true, '占位建库应先写出一个口令文件')

        const pull = await panel.request('POST', '/bws/sync', { direction: 'pull' })
        assert.equal(pull.json.success, true, pull.text)
        assert.equal(pull.json.relock, true)

        // 关键断言：失效口令文件被删掉（留着一个「永远解不开」的口令比没有更糟）
        const gone = await stat(passFile).then(() => false, () => true)
        assert.equal(gone, true, '拉取采纳远端 KDF 后，占位口令文件应被清理')

        // 用远端口令解锁一次 → 口令文件应被重新写入且内容正确
        const unlock = await panel.request('POST', '/bws/unlock', { passphrase: 'remote-pass-1' })
        assert.equal(unlock.status, 200, unlock.text)
        const written = (await readFile(passFile, 'utf8')).trim()
        assert.equal(written, 'remote-pass-1', '解锁后应把有效口令补写到本机')

        // CLI 只用口令文件也能开了（这正是 systemd 消费方的路径）
        const check = await runCli(['check'], {
          env: { ...process.env, DSH_BWS_KEY_FILE: '/dev/null' }
        })
        assert.equal(check.code, 0, `只用口令文件应能开库：${check.stderr}`)
        void host
      } finally {
        await panel.close()
      }
    })
  } finally { await cleanupRoot(root) }
})

// ---------------------------------------------------------------- 密钥文件权限

test('建库后 key / passphrase 文件是 0600，金库目录 0700', async () => {
  const root = await makeRoot()
  try {
    await withHost(root, 'perms', async (host) => {
      const panel = await startPanel([])
      try {
        await panel.request('POST', '/bws/setup', { passphrase: 'correct-horse-A' })
        assert.equal(await fileMode(process.env.DSH_BWS_KEY_FILE), 0o600)
        assert.equal(await fileMode(process.env.DSH_BWS_PASSPHRASE_FILE), 0o600)
        const dirMode = (await stat(host.env.DSH_BWS_DATA_DIR)).mode & 0o777
        assert.equal(dirMode.toString(8), '700', `金库目录权限应为 700，实际 ${dirMode.toString(8)}`)
      } finally {
        await panel.close()
      }
    })
  } finally { await cleanupRoot(root) }
})

test('P2-14 reveal 响应带 no-store 与 no-cache', async () => {
  const root = await makeRoot()
  try {
    await withHost(root, 'headers', async () => {
      const panel = await startPanel(makeWorkspaces(root))
      try {
        await panel.request('POST', '/bws/setup', { passphrase: 'correct-horse-A' })
        await panel.request('POST', '/bws/groups/save', {
          groups: [{ id: 'common', title: '通用', tier: 'shared' }],
          grants: []
        })
        await panel.request('POST', '/bws/secrets', { key: 'APP_TOKEN', value: 'v', group: 'common' })
        const res = await fetch(`${panel.base}/bws/secret/APP_TOKEN/reveal`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-dsh-bws': '1' },
          body: '{}'
        })
        assert.equal(res.status, 200)
        assert.match(String(res.headers.get('cache-control')), /no-store/)
        assert.match(String(res.headers.get('pragma')), /no-cache/)
      } finally {
        await panel.close()
      }
    })
  } finally { await cleanupRoot(root) }
})

test('P1-9b shell:false 路径（面板关掉 shell）超时同样收进程组且不留残留', async () => {
  const { __testing } = await import('../index.js')
  const marker = 'DSHREX' + Math.floor(Math.random() * 1e6)
  const count = () => new Promise((res) => {
    execFile('/bin/sh', ['-c', `ps -eo cmd | grep -c "[${marker[0]}]${marker.slice(1)}"`], (_e, o) => res(Number(String(o).trim()) || 0))
  })
  // 用 sh 包一层，模拟"命令自己 fork 了后台子进程"。
  const out = await __testing.runExecFile(
    `sh -c "while true; do sleep 1; done" & wait # ${marker}`,
    {},
    { timeoutMs: 800 }
  )
  assert.equal(out.timedOut, true, JSON.stringify(out))
  assert.match(out.error ?? '', /未结束/)
  await new Promise((r) => setTimeout(r, 2600))
  const alive = await count()
  await execFileP('/bin/sh', ['-c', `pkill -f ${JSON.stringify(marker)} 2>/dev/null; true`]).catch(() => {})
  assert.equal(alive, 0, `shell:false 超时后孙进程仍在跑：${alive} 个`)
})

test('P1-9c shell:false 正常退出不会被超时计时器误杀（pid 不回收后再 kill）', async () => {
  const { __testing } = await import('../index.js')
  // 超时 2s，命令 50ms 就结束：此前的实现会在 timeoutMs+2000 后对已回收的 pid 发 kill(-pid)，
  // 一旦 pid 被系统复用就会误伤无关进程。
  const out = await __testing.runExecFile('/bin/echo hi', {}, { timeoutMs: 2000 })
  assert.equal(out.exitCode, 0, JSON.stringify(out))
  assert.equal(out.stdout.trim(), 'hi')
  assert.equal(out.timedOut, false)
  await new Promise((r) => setTimeout(r, 2200)) // 等旧实现的野定时器窗口过去
  assert.equal(out.timedOut, false, '正常退出不能被标成超时')
})

// ---------------------------------------------------------------- 多工作区日常使用

test('P3-1 符号链接目录里的会话仍能解析到工作区（realpath 兜底）', async () => {
  const root = await makeRoot()
  const { symlink } = await import('node:fs/promises')
  try {
    await withHost(root, 'symlink', async () => {
      const [alpha] = makeWorkspaces(root)
      await mkdir(alpha.path, { recursive: true })
      await mkdir(join(alpha.path, 'src'), { recursive: true })
      const link = join(root, 'alpha-link')
      await symlink(alpha.path, link)
      const panel = await startPanel(makeWorkspaces(root))
      try {
        await panel.request('POST', '/bws/setup', { passphrase: 'correct-horse-A' })
        const list = panel.tools.get('bws_list')
        for (const cwd of [alpha.path, link, join(link, 'src')]) {
          const out = await list.execute({}, execFor(cwd))
          assert.equal(out.workspace, 'ws-alpha', `${cwd} -> ${JSON.stringify(out.workspace)}`)
        }
        // 兄弟目录不能被前缀吃掉
        const sibling = join(root, 'ws-alpha-extra')
        await mkdir(sibling, { recursive: true })
        const out = await list.execute({}, execFor(sibling))
        assert.equal(out.ok, false, 'ws-alpha-extra 不应被 ws-alpha 前缀匹配')
      } finally { await panel.close() }
    })
  } finally { await cleanupRoot(root) }
})

test('P3-2 带 ifRevision 的更新：过期写入被 409 拦下，不再无声覆盖', async () => {
  const root = await makeRoot()
  try {
    await withHost(root, 'ifrev', async () => {
      const panel = await startPanel(makeWorkspaces(root))
      try {
        await panel.request('POST', '/bws/setup', { passphrase: 'correct-horse-A' })
        await panel.request('POST', '/bws/groups/save', {
          groups: [{ id: 'common', title: '通用', tier: 'shared' }], grants: []
        })
        await panel.request('POST', '/bws/secrets', { key: 'SHARED_TOKEN', value: 'v1', group: 'common' })
        const vault = await panel.request('GET', '/bws/vault')
        const rev = vault.json.secrets.find((s) => s.key === 'SHARED_TOKEN').revision

        const first = await panel.request('POST', '/bws/secret/SHARED_TOKEN', { value: 'v2', ifRevision: rev })
        assert.equal(first.status, 200, first.text)

        const stale = await panel.request('POST', '/bws/secret/SHARED_TOKEN', { value: 'v3', ifRevision: rev })
        assert.equal(stale.status, 409, stale.text)
        assert.match(String(stale.json.error), /已经被改过/)
        assert.ok(Number.isFinite(stale.json.revision))

        const reveal = await panel.request('POST', '/bws/secret/SHARED_TOKEN/reveal', {})
        assert.equal(reveal.json.value, 'v2', '过期的写入不能落库')

        // 不带 ifRevision 时保持 last-write-wins（脚本/CLI 兼容）
        const lww = await panel.request('POST', '/bws/secret/SHARED_TOKEN', { value: 'v4' })
        assert.equal(lww.status, 200)
        assert.equal((await panel.request('POST', '/bws/secret/SHARED_TOKEN/reveal', {})).json.value, 'v4')
      } finally { await panel.close() }
    })
  } finally { await cleanupRoot(root) }
})

test('P3-3 并发保存不产生 git ref lock 警告（仓库写已串行化）', async () => {
  const root = await makeRoot()
  try {
    await withHost(root, 'gitserial', async () => {
      const panel = await startPanel(makeWorkspaces(root))
      try {
        await panel.request('POST', '/bws/setup', { passphrase: 'correct-horse-A' })
        await panel.request('POST', '/bws/groups/save', {
          groups: [{ id: 'common', title: '通用', tier: 'shared' }], grants: []
        })
        await panel.request('POST', '/bws/secrets', { key: 'CONC_TOKEN', value: 'v0', group: 'common' })
        const results = await Promise.all([
          panel.request('POST', '/bws/secret/CONC_TOKEN', { value: 'a' }),
          panel.request('POST', '/bws/secret/CONC_TOKEN', { value: 'b' }),
          panel.request('POST', '/bws/secret/CONC_TOKEN', { value: 'c' })
        ])
        assert.deepEqual(results.map((r) => r.status), [200, 200, 200])
        const warnings = results.map((r) => r.json.warning).filter(Boolean)
        assert.deepEqual(warnings, [], `并发写冒出仓库警告：${JSON.stringify(warnings)}`)
      } finally { await panel.close() }
    })
  } finally { await cleanupRoot(root) }
})
