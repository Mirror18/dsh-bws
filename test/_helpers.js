// 端到端测试用的小工具：每台「机器」一套隔离的 HOME / DSH_HOME / 数据目录，
// 面板用真实的 http server 跑 index.js 里的 handler，CLI 用子进程跑 bin/dsh-bws.mjs。

import { mkdtemp, mkdir, rm, stat, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import http from 'node:http'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileP = promisify(execFile)

export const BIN = fileURLToPath(new URL('../bin/dsh-bws.mjs', import.meta.url))
export const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))

export async function makeRoot () {
  return mkdtemp(join(tmpdir(), 'dsh-bws-e2e-'))
}

export async function git (cwd, ...args) {
  const { stdout } = await execFileP('git', args, { cwd, env: process.env, maxBuffer: 16 * 1024 * 1024 })
  return String(stdout).trim()
}

export async function makeBareRemote (root, branch = 'main') {
  const dir = join(root, 'remote.git')
  await mkdir(dir, { recursive: true })
  await git(dir, 'init', '--bare', '-b', branch)
  return dir
}

/** 一台「机器」的路径与环境变量。所有路径都在同一个临时根下。 */
export async function makeHostPaths (root, name) {
  const dir = join(root, name)
  const env = {
    HOME: join(dir, 'home'),
    DSH_HOME: join(dir, 'dsh'),
    DSH_BWS_DATA_DIR: join(dir, 'vault'),
    DSH_BWS_KEY_FILE: join(dir, 'config', 'key'),
    DSH_BWS_PASSPHRASE_FILE: join(dir, 'config', 'passphrase'),
    XDG_RUNTIME_DIR: join(dir, 'runtime'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0'
  }
  for (const p of [env.HOME, env.DSH_HOME, env.DSH_BWS_DATA_DIR, join(dir, 'config'), env.XDG_RUNTIME_DIR]) {
    await mkdir(p, { recursive: true })
  }
  return { dir, env, repoDir: join(env.DSH_BWS_DATA_DIR, 'repo') }
}

/**
 * 在给定「机器」环境里执行 fn，结束后恢复进程环境变量。
 * 注意：node:test 默认在同一个进程里顺序执行顶层测试，所以这样切换是安全的。
 */
export async function withHost (root, name, fn) {
  const host = await makeHostPaths(root, name)
  const saved = new Map(Object.keys(host.env).map((key) => [key, process.env[key]]))
  Object.assign(process.env, host.env)
  try {
    return await fn(host)
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

/** 宿主 ctx 桩：足够 index.js 的 workspaceOf / workspaceList / tools 使用。 */
export function makeCtx (workspaces) {
  const services = new Map()
  const tools = new Map()
  let handler = null
  const registry = {
    list: () => workspaces.map((w) => ({ ...w })),
    resolveByPath: async (p) => {
      const abs = resolve(p)
      return workspaces.find((w) => resolve(w.path) === abs) ?? null
    }
  }
  const ctx = {
    get: (name) => services.get(name) ?? null,
    webServer: {
      register (route) {
        handler = route.handler
        return () => { handler = null }
      }
    },
    workspaceRegistry: registry,
    tools: {
      register (def) {
        tools.set(def.name, def)
        return () => tools.delete(def.name)
      }
    }
  }
  services.set('workspaceRegistry', registry)
  services.set('webServer', ctx.webServer)
  services.set('tools', ctx.tools)
  return { ctx, tools, handler: () => handler }
}

export function makeWorkspaces (root) {
  return [
    { id: 'ws-alpha', title: 'Alpha', path: join(root, 'ws-alpha') },
    { id: 'ws-beta', title: 'Beta', path: join(root, 'ws-beta') }
  ]
}

export function execFor (cwd) {
  return { agent: { session: { header: { cwd } } } }
}

/** 起一个真实 http server 挂 /bws handler，返回最小 fetch 客户端。 */
export async function startPanel (workspaces) {
  const { ctx, tools, handler } = makeCtx(workspaces)
  const { apply } = await import('../index.js')
  const dispose = apply(ctx)
  const h = handler()
  if (typeof h !== 'function') throw new Error('apply() 没有注册 /bws 路由')

  const server = http.createServer((req, res) => {
    Promise.resolve(h(req, res)).catch((err) => {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' })
      res.end(String((err && err.stack) || err))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`

  const request = async (method, path, body) => {
    const headers = {}
    let payload
    if (body !== undefined) {
      headers['content-type'] = 'application/json'
      headers['x-dsh-bws'] = '1'
      payload = JSON.stringify(body)
    }
    const res = await fetch(base + path, { method, headers, body: payload })
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch {}
    return { status: res.status, json, text }
  }

  const close = async () => {
    try { dispose?.() } catch {}
    await new Promise((r) => server.close(r))
  }

  return { ctx, tools, request, close, base }
}

/** 跑 CLI，返回退出码和输出（不抛异常）。 */
export async function runCli (args, { cwd = REPO_ROOT } = {}) {
  try {
    const { stdout, stderr } = await execFileP(process.execPath, [BIN, ...args], {
      cwd,
      env: process.env,
      maxBuffer: 16 * 1024 * 1024
    })
    return { code: 0, stdout: String(stdout), stderr: String(stderr) }
  } catch (err) {
    return {
      code: typeof err.code === 'number' ? err.code : 1,
      stdout: String(err.stdout ?? ''),
      stderr: String(err.stderr ?? '')
    }
  }
}

export async function fileMode (path) {
  const info = await stat(path)
  return info.mode & 0o777
}

export async function readJson (path) {
  return JSON.parse(await readFile(path, 'utf8'))
}

export async function cleanupRoot (root) {
  await rm(root, { recursive: true, force: true, maxRetries: 3 })
}
