// agent 闸门的回归测试：面板锁着 = agent 一律不能碰金库，CLI 不受影响。
//
// 这条边界只针对 agent（bws_list / bws_run / bws_grant）。CLI 与服务器上的凭证脚本
// 用钥匙文件自行开库，永远可用——测试里用 `runCli` 交叉验证这一点，避免以后
// 「顺手」把 CLI 也关掉。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

import {
  makeRoot, makeWorkspaces, withHost, startPanel, execFor, runCli, cleanupRoot, REPO_ROOT
} from './_helpers.js'

const MINUTE = 60_000

/** 建库 + 一个通用层分组 + 一条凭证，返回面板句柄。 */
async function setupVault (panel) {
  const r = await panel.request('POST', '/bws/setup', { passphrase: 'correct-horse-A' })
  assert.equal(r.status, 200, r.text)
  const g = await panel.request('POST', '/bws/groups/save', {
    groups: [{ id: 'common', title: '通用', tier: 'shared' }],
    grants: []
  })
  assert.equal(g.status, 200, g.text)
  const s = await panel.request('POST', '/bws/secrets', { key: 'GITHUB_TOKEN', value: 'ghp_x', group: 'common' })
  assert.equal(s.status, 200, s.text)
}

/** 解锁后 handler 里那个 store，用来手动锁定（等价于点面板「锁定」）。 */
async function storeOf (index) {
  return index.__testing.state.store
}

test('AG-1 锁定后三个 agent 工具一律被拒，且提示里写明要人工解锁', async () => {
  const root = await makeRoot()
  try {
    await withHost(root, 'gate', async () => {
      const workspaces = makeWorkspaces(root)
      const panel = await startPanel(workspaces)
      try {
        await mkdir(workspaces[0].path, { recursive: true })
        await setupVault(panel)
        const agent = execFor(workspaces[0].path)

        // 未锁：可用
        assert.equal((await panel.tools.get('bws_list').execute({}, agent)).ok, true)

        const lock = await panel.request('POST', '/bws/lock', {})
        assert.equal(lock.status, 200, lock.text)
        assert.equal(lock.json.lockedReason, 'manual')

        const list = await panel.tools.get('bws_list').execute({}, agent)
        assert.equal(list.ok, false, '锁定后不能列条目：' + JSON.stringify(list))
        assert.match(list.error, /人工|解锁/)
        assert.equal(list.lockedReason, 'manual')

        const run = await panel.tools.get('bws_run').execute({ command: 'echo hi' }, agent)
        assert.equal(run.ok, false, '锁定后不能执行注入命令：' + JSON.stringify(run))

        const grant = await panel.tools.get('bws_grant').execute({ group: 'common', level: 'read' }, agent)
        assert.equal(grant.ok, false, '锁定后不能改授权（即使只是改分组）：' + JSON.stringify(grant))

        // 面板解锁 → agent 自动恢复（用户选择：不额外加确认）
        const unlock = await panel.request('POST', '/bws/unlock', { passphrase: 'correct-horse-A' })
        assert.equal(unlock.status, 200, unlock.text)
        const again = await panel.tools.get('bws_run').execute({ command: 'echo hi' }, agent)
        assert.equal(again.ok, true, '解锁后应自动恢复：' + JSON.stringify(again))
        assert.equal(again.stdout.trim(), 'hi')
      } finally {
        await panel.close()
      }
    })
  } finally { await cleanupRoot(root) }
})

test('AG-2 空闲超时会自动锁定，agent 随之被拒（锁原因是 idle）', async () => {
  const root = await makeRoot()
  try {
    await withHost(root, 'idle', async () => {
      const workspaces = makeWorkspaces(root)
      const panel = await startPanel(workspaces)
      try {
        await mkdir(workspaces[0].path, { recursive: true })
        await setupVault(panel)
        const agent = execFor(workspaces[0].path)
        const index = await import('../index.js')

        await panel.request('POST', '/bws/config/save', { autoLockMinutes: 15 })

        // 只过了 1 分钟：不该锁
        index.__advanceIdleClock(1 * MINUTE)
        assert.equal(index.__testing.tickAutoLock(), false)
        assert.equal((await panel.tools.get('bws_list').execute({}, agent)).ok, true)

        // 过了 16 分钟：锁
        index.__advanceIdleClock(16 * MINUTE)
        assert.equal(index.__testing.tickAutoLock(), true, '空闲超时应自动锁定')

        const out = await panel.tools.get('bws_list').execute({}, agent)
        assert.equal(out.ok, false, '自动锁定后 agent 必须被拒：' + JSON.stringify(out))
        assert.match(out.error, /空闲超时/)
        assert.equal(out.lockedReason, 'idle')

        const status = await panel.request('GET', '/bws/status')
        assert.equal(status.json.locked, true)
        assert.equal(status.json.agentAllowed, false)
        assert.equal(status.json.lockedReason, 'idle')
      } finally {
        await panel.close()
      }
    })
  } finally { await cleanupRoot(root) }
})

test('AG-3 「永不自动锁」(0) 时 idle 再久也不锁，agent 一直可用', async () => {
  const root = await makeRoot()
  try {
    await withHost(root, 'never', async () => {
      const workspaces = makeWorkspaces(root)
      const panel = await startPanel(workspaces)
      try {
        await mkdir(workspaces[0].path, { recursive: true })
        await setupVault(panel)
        const index = await import('../index.js')
        const agent = execFor(workspaces[0].path)

        const saved = await panel.request('POST', '/bws/config/save', { autoLockMinutes: 0 })
        assert.equal(saved.status, 200, saved.text)
        assert.equal(saved.json.autoLockMinutes, 0)
        assert.equal((await panel.request('GET', '/bws/status')).json.autoLockMinutes, 0)

        index.__advanceIdleClock(24 * 60 * MINUTE)
        assert.equal(index.__testing.tickAutoLock(), false, '0 = 永不自动锁')
        assert.equal((await panel.tools.get('bws_run').execute({ command: 'true' }, agent)).ok, true)

        // 但手动锁始终有效：长任务结束或危险操作前自己锁
        await panel.request('POST', '/bws/lock', {})
        assert.equal((await panel.tools.get('bws_list').execute({}, agent)).ok, false)
      } finally {
        await panel.close()
      }
    })
  } finally { await cleanupRoot(root) }
})

test('AG-4 锁定期间 agent 的拒绝调用不会续命：空转到超时仍然保持锁定', async () => {
  const root = await makeRoot()
  try {
    await withHost(root, 'norenew', async () => {
      const workspaces = makeWorkspaces(root)
      const panel = await startPanel(workspaces)
      try {
        await mkdir(workspaces[0].path, { recursive: true })
        await setupVault(panel)
        const index = await import('../index.js')
        const agent = execFor(workspaces[0].path)
        await panel.request('POST', '/bws/config/save', { autoLockMinutes: 15 })

        index.__advanceIdleClock(16 * MINUTE)
        assert.equal(index.__testing.tickAutoLock(), true)

        // agent 反复撞门：每次都被拒，而且不能把时间戳刷新（否则等于自己撬开闸门）
        for (let i = 0; i < 5; i++) {
          const out = await panel.tools.get('bws_run').execute({ command: 'true' }, agent)
          assert.equal(out.ok, false)
        }
        assert.equal(index.__testing.lastActivityAt(), 0, '被拒的调用不能登记活动')

        // 再推进 24 小时，无论之前被拒多少次，仍未解锁
        index.__advanceIdleClock(24 * 60 * MINUTE)
        assert.equal((await panel.tools.get('bws_list').execute({}, agent)).ok, false)
      } finally {
        await panel.close()
      }
    })
  } finally { await cleanupRoot(root) }
})

test('AG-5 纯 agent 会话也会被空闲锁定（不依赖面板请求来推动时钟）', async () => {
  const root = await makeRoot()
  try {
    await withHost(root, 'agentonly', async () => {
      const workspaces = makeWorkspaces(root)
      const panel = await startPanel(workspaces)
      try {
        await mkdir(workspaces[0].path, { recursive: true })
        await setupVault(panel)
        const index = await import('../index.js')
        const agent = execFor(workspaces[0].path)
        await panel.request('POST', '/bws/config/save', { autoLockMinutes: 15 })

        // 只有 agent 在动：每次都该续命
        index.__advanceIdleClock(10 * MINUTE)
        assert.equal((await panel.tools.get('bws_list').execute({}, agent)).ok, true)
        assert.notEqual(index.__testing.lastActivityAt(), 0, '未锁的 agent 调用应登记活动')

        index.__advanceIdleClock(10 * MINUTE) // 距上次 agent 调用 10 分钟
        assert.equal(index.__testing.tickAutoLock(), false)

        index.__advanceIdleClock(20 * MINUTE) // 距上次 20 分钟
        assert.equal(index.__testing.tickAutoLock(), true)
        assert.equal((await panel.tools.get('bws_list').execute({}, agent)).ok, false)
      } finally {
        await panel.close()
      }
    })
  } finally { await cleanupRoot(root) }
})

test('AG-6 面板锁定不影响 CLI：钥匙文件仍能列条目并跑命令', async () => {
  const root = await makeRoot()
  try {
    await withHost(root, 'cli', async (host) => {
      const workspaces = makeWorkspaces(root)
      const panel = await startPanel(workspaces)
      try {
        await mkdir(workspaces[0].path, { recursive: true })
        await setupVault(panel)
        await panel.request('POST', '/bws/lock', {})

        const listed = await runCli(['list', '--json'], { cwd: REPO_ROOT })
        assert.equal(listed.code, 0, 'CLI 不该受面板锁定影响：' + listed.stderr)
        assert.match(listed.stdout, /GITHUB_TOKEN/)

        const ran = await runCli(['run', '--key', 'GITHUB_TOKEN', '--', 'bash', '-c', 'test -n "$GITHUB_TOKEN" && echo cli-ok'])
        assert.equal(ran.code, 0, 'CLI run 在锁定状态下仍应可用：' + ran.stderr)
        assert.match(ran.stdout, /cli-ok/)
        assert.ok(host, 'host fixture')
      } finally {
        await panel.close()
      }
    })
  } finally { await cleanupRoot(root) }
})

test('AG-7 坏配置（负数/非数字）回落默认 15 分钟，不会退化成「永不锁」', async () => {
  const root = await makeRoot()
  try {
    await withHost(root, 'badcfg', async () => {
      const workspaces = makeWorkspaces(root)
      const panel = await startPanel(workspaces)
      try {
        await mkdir(workspaces[0].path, { recursive: true })
        await setupVault(panel)
        const index = await import('../index.js')

        for (const bad of [-5, 'abc', null]) {
          index.__testing.state.config.autoLockMinutes = bad
          index.__advanceIdleClock(16 * MINUTE)
          // 每轮先解锁，才能验证「会不会被自动锁」
          await panel.request('POST', '/bws/unlock', { passphrase: 'correct-horse-A' })
          index.__testing.state.config.autoLockMinutes = bad
          assert.equal(index.__testing.tickAutoLock(), true, `autoLockMinutes=${String(bad)} 应回落默认并锁定`)
        }
        assert.equal((await panel.request('GET', '/bws/status')).json.autoLockMinutes, 15)
      } finally {
        await panel.close()
      }
    })
  } finally { await cleanupRoot(root) }
})
