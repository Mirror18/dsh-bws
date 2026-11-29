// 注入凭证后执行命令的公共实现（Agent 工具 bws_run 与面板 POST /bws/run 共用）。
//
// 两个曾经踩过的坑：
//  1. 环境变量体积：Linux 单个环境变量上限 MAX_ARG_STRLEN = 131072 字节（32 页），
//     一条 128KB 的 PEM 就会让 execFile 同步抛 E2BIG（未捕获时连 JSON 都拼不出来）。
//     这里在 spawn 之前按字节预检，超限给出可读错误而不是 errno。
//  2. 进程组：execFile 的 timeout 只 SIGTERM 直接子进程，命令自己 fork 的后台进程
//     会带着注入的凭证环境继续存活。这里用 detached 让子进程自成进程组，
//     超时/取消时对整组发信号；拿不到独立进程组的容器环境会退化成按 pid 递归清理。
import { spawn, execFileSync } from 'node:child_process'
import { isReservedEnvKey, RESERVED_ENV_KEYS, reservedKeyMessage } from './envkeys.js'

/** 递归收集某 pid 的全部后代（含自身）。进程组不可用时的兜底。 */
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
      break
    }
  }
  return [...seen]
}

export { RESERVED_ENV_KEYS, isReservedEnvKey, reservedKeyMessage }

/** 单个环境变量（key=value\0）的实际字节上限：Linux MAX_ARG_STRLEN = 131072，留 1 字节余量。 */
export const ENV_VALUE_LIMIT = 131071

/** 注入环境的总预算。argv+envp 合起来受 ARG_MAX（通常 2MB）限制，这里取一个保守值。 */
export const ENV_TOTAL_LIMIT = 1024 * 1024

/** 一个键值对在 environ 里占的字节数（key + '=' + value + '\0'）。 */
export function envEntryBytes (key, value) {
  return Buffer.byteLength(String(key), 'utf8') + Buffer.byteLength(String(value), 'utf8') + 2
}

/**
 * 预检注入环境的体积。超限时返回具体是哪几条、多大，便于用户改用具名 keys 或换存储方式。
 *
 * 注意这里查的是**合并后的最终环境**（`...process.env` + 注入值），不只是注入的那几条：
 * `spawn` 传的是合并结果，继承环境里已经有一个超大变量时，哪怕注入的凭证很小，
 * 整个 spawn 一样会 E2BIG。只查注入部分会漏掉这种情况（0.4.1 第一版就漏了）。
 *
 * @param {Record<string,string>} inject 要额外注入的变量
 * @param {{ base?: Record<string,string>, label?: string }} [opts]
 *   base 默认取 `process.env`（runDetached 实际会合并的那一份）。
 * @returns {{ ok: boolean, error?: string, oversized: Array<{key:string,bytes:number}>, total: number }}
 */
export function checkEnvBudget (inject, opts = {}) {
  const base = opts.base ?? process.env
  const merged = { ...base, ...(inject ?? {}) }
  const oversized = []
  let total = 0
  for (const [key, value] of Object.entries(merged)) {
    if (value === undefined || value === null) continue
    const bytes = envEntryBytes(key, value)
    total += bytes
    if (bytes > ENV_VALUE_LIMIT) oversized.push({ key, bytes, injected: Boolean(inject && key in inject) })
  }
  if (oversized.length > 0) {
    const list = oversized
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, 5)
      .map((x) => `${x.key}（${Math.round(x.bytes / 1024)}KB${x.injected ? '' : '，来自当前环境'}）`)
      .join('、')
    // 分成两种说法：凭证自己的问题 vs 调用方环境的问题，给出的建议不一样。
    const onlyInherited = oversized.every((x) => !x.injected)
    return {
      ok: false,
      oversized,
      total,
      error: onlyInherited
        ? `当前进程环境里已有超大变量（单条上限 ${Math.round(ENV_VALUE_LIMIT / 1024)}KB）：${list}。` +
          '这会让任何子进程都起不来（E2BIG），请先清理该环境变量再执行。'
        : `这些凭证太大，不能注入环境变量（单条上限 ${Math.round(ENV_VALUE_LIMIT / 1024)}KB）：${list}。` +
          '请改用 keys 指定要注入的小键，或把这类大对象（PEM/证书链/JSON）落成文件后用路径引用。'
    }
  }
  if (total > ENV_TOTAL_LIMIT) {
    return {
      ok: false,
      oversized,
      total,
      error: `要注入的环境总量过大（${Math.round(total / 1024)}KB，上限 ${Math.round(ENV_TOTAL_LIMIT / 1024)}KB）。` +
        '请用 group 或 keys 缩小注入范围，或清理当前进程里过大的环境变量。'
    }
  }
  return { ok: true, oversized, total }
}

/**
 * 只挑出「可以安全注入」的键。被挡下的键单独返回，调用方应告知用户而不是静默少给。
 * @param {Record<string,string>} env
 */
export function partitionInjectable (env) {
  const injectable = {}
  const reserved = []
  for (const [key, value] of Object.entries(env ?? {})) {
    if (isReservedEnvKey(key)) { reserved.push(key); continue }
    injectable[key] = value
  }
  return { injectable, reserved }
}

/**
 * 在独立进程中执行一条命令，超时或调用方取消时**杀掉整个进程组**。
 *
 * @param {string} command 交给 `bash -c` 的命令
 * @param {Record<string,string>} env 追加到当前环境之上的变量
 * @param {object} [opts]
 * @param {number} [opts.timeoutMs] 超时毫秒
 * @param {string} [opts.cwd]
 * @param {number} [opts.maxBytes] stdout/stderr 各自保留的上限
 * @param {AbortSignal} [opts.signal]
 * @returns {Promise<{ exitCode:number|null, stdout:string, stderr:string, timedOut:boolean, aborted:boolean, error:string|null, truncated:boolean }>}
 */
export function runDetached (command, env, opts = {}) {
  const {
    timeoutMs = 30000,
    cwd,
    maxBytes = 100000,
    signal,
    shell = 'bash'
  } = opts

  const budget = checkEnvBudget(env)
  if (!budget.ok) {
    return Promise.resolve({
      exitCode: null,
      stdout: '',
      stderr: '',
      timedOut: false,
      aborted: false,
      error: budget.error,
      truncated: false
    })
  }

  return new Promise((resolve) => {
    let child
    try {
      child = spawn(shell, ['-c', command], {
        cwd,
        env: { ...process.env, ...env },
        // 自成进程组：超时后可以 process.kill(-pid) 连它 fork 的子进程一起收掉。
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe']
      })
    } catch (err) {
      // spawn 在参数/环境超限时是同步 throw（E2BIG/ENAMETOOLONG），不能让它冒到调用方。
      resolve({
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        aborted: false,
        error: describeSpawnError(err),
        truncated: false
      })
      return
    }

    let stdout = ''
    let stderr = ''
    let truncated = false
    let timedOut = false
    let aborted = false
    let settled = false
    let killTimer = null

    const collect = (chunk, which) => {
      const text = String(chunk)
      if (which === 'out') {
        if (stdout.length >= maxBytes) { truncated = true; return }
        stdout += text
        if (stdout.length > maxBytes) { stdout = stdout.slice(0, maxBytes); truncated = true }
      } else {
        if (stderr.length >= maxBytes) { truncated = true; return }
        stderr += text
        if (stderr.length > maxBytes) { stderr = stderr.slice(0, maxBytes); truncated = true }
      }
    }
    child.stdout?.on('data', (c) => collect(c, 'out'))
    child.stderr?.on('data', (c) => collect(c, 'err'))

    /** 对整个进程组发信号；退化为只打直接子进程。 */
    /**
     * 收掉整棵进程树。先试进程组（快且准），拿不到独立进程组时按 pid 递归清理。
     *
     * 为什么需要兜底：容器/PID 命名空间里 `detached: true` 未必真的建出独立进程组
     * （沙盒实测 pgid 仍与父进程相同，`kill(-pid)` 直接 ESRCH），那时只靠进程组
     * 会留下带着凭证的孙进程。
     */
    const signalGroup = (sig) => {
      if (!child.pid) return false
      try {
        process.kill(-child.pid, sig)
        return true
      } catch {}
      let hit = false
      for (const p of collectDescendants(child.pid).reverse()) {
        try { process.kill(p, sig); hit = true } catch {}
      }
      return hit
    }

    const finish = (result) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      if (signal) {
        try { signal.removeEventListener('abort', onAbort) } catch {}
      }
      resolve({
        stdout,
        stderr,
        truncated,
        timedOut,
        aborted,
        error: null,
        exitCode: result.exitCode ?? null,
        ...result
      })
    }

    const beginKill = (reason) => {
      if (reason === 'timeout') timedOut = true
      else aborted = true
      signalGroup('SIGTERM')
      // 无视 SIGTERM 的进程（循环脚本、常驻服务）补一刀 SIGKILL，避免凭证残留在孤儿进程里。
      if (!killTimer) {
        killTimer = setTimeout(() => {
          signalGroup('SIGKILL')
        }, 2000)
        killTimer.unref?.()
      }
      // 万一子进程根本没起来（spawn 失败），别一直挂着。
      const failureTimer = setTimeout(() => {
        if (!settled) finish({ exitCode: null, error: '命令没有在预期时间内结束，已强制终止进程组。' })
      }, 5000)
      failureTimer.unref?.()
    }

    function onAbort () { beginKill('abort') }
    if (signal) {
      if (signal.aborted) beginKill('abort')
      else signal.addEventListener('abort', onAbort, { once: true })
    }

    const timer = timeoutMs > 0 && timeoutMs < Infinity
      ? setTimeout(() => beginKill('timeout'), timeoutMs)
      : null
    timer?.unref?.()

    child.on('error', (err) => {
      finish({ exitCode: null, error: describeSpawnError(err) })
    })
    child.on('close', (code, sig) => {
      if (settled) return
      const exitCode = code === null ? (sig ? 128 : null) : code
      finish({
        exitCode,
        error: timedOut
          ? `命令超过 ${timeoutMs}ms 未结束，已终止进程组。`
          : (aborted ? '命令已取消。' : null)
      })
    })
  })
}

/** 把 spawn 的 errno 翻成一句人话。 */
export function describeSpawnError (err) {
  const code = err?.code
  if (code === 'E2BIG') {
    return `注入的环境变量超过系统上限（单条 ${Math.round(ENV_VALUE_LIMIT / 1024)}KB）：` +
      '请用 keys 指定小键，或把大对象落成文件后用路径引用。'
  }
  if (code === 'ENOENT') return `找不到可执行文件：${err?.path ?? 'bash'}`
  if (code === 'EACCES') return `没有执行权限：${err?.path ?? 'bash'}`
  if (code === 'ENOMEM') return '内存不足，无法启动子进程'
  return String(err?.message ?? err ?? '未知错误')
}

/** 同步版体积预检，给 CLI 用（CLI 不 catch 的话 E2BIG 会直接把进程打挂）。 */
export function assertEnvBudgetOrThrow (env) {
  const budget = checkEnvBudget(env)
  if (!budget.ok) {
    const err = new Error(budget.error)
    err.code = 'ENV_BUDGET'
    throw err
  }
}
