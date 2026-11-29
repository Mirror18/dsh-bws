// git 同步：仓库里只有密文与元数据，提交信息与审计日志都不含明文。
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)

const IDENTITY = ['-c', 'user.name=dsh-bws', '-c', 'user.email=dsh-bws@localhost']

async function git (repoDir, args, opts = {}) {
  return run('git', args, {
    cwd: repoDir,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    ...opts
  })
}

export function isRepo (repoDir) {
  return fs.existsSync(path.join(repoDir, '.git'))
}

export async function ensureRepo (repoDir, { branch = 'main' } = {}) {
  fs.mkdirSync(repoDir, { recursive: true, mode: 0o700 })
  if (!isRepo(repoDir)) {
    await git(repoDir, ['init', '-b', branch])
  }
  return { repoDir, branch }
}

export async function remotes (repoDir) {
  try {
    const { stdout } = await git(repoDir, ['remote'])
    return stdout.split('\n').map((s) => s.trim()).filter(Boolean)
  } catch {
    return []
  }
}

/**
 * 把远端 URL 里内嵌的凭据剥掉。
 *
 * `https://user:ghp_xxx@github.com/a/b.git` 这种写法一旦被原样保存，明文 token 就会落进
 * `config.json` 与 `<repo>/.git/config`（还会被备份/同步出去）。README 承诺的是
 * 「远端 URL 不含凭据」，所以这里统一剥离 userinfo，只留 `scheme://host/path`。
 *
 * 认证继续走本机 git 自己的凭据（credential helper / SSH key），插件不保存任何 token。
 *
 * @returns {{ url: string, stripped: boolean, hadUser?: boolean }}
 */
export function sanitizeRemoteUrl (input) {
  const text = String(input ?? '')
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return { url: text, stripped: false }
  let parsed
  try {
    parsed = new URL(text)
  } catch {
    return { url: text, stripped: false }
  }
  if (!parsed.username && !parsed.password) return { url: text, stripped: false }
  const hadUser = Boolean(parsed.username)
  parsed.username = ''
  parsed.password = ''
  // URL 序列化会给没有路径的地址补一个 `/`，git 也能接受；保持原样更直观。
  let cleaned = parsed.toString()
  if (cleaned.endsWith('/') && !text.endsWith('/') && /^[a-z][a-z0-9+.-]*:\/\/[^/]+\/?$/i.test(text)) {
    cleaned = cleaned.slice(0, -1)
  }
  return { url: cleaned, stripped: true, hadUser }
}

export async function setRemote (repoDir, name, url) {
  const existing = await remotes(repoDir)
  const safe = sanitizeRemoteUrl(url).url
  if (existing.includes(name)) await git(repoDir, ['remote', 'set-url', name, safe])
  else await git(repoDir, ['remote', 'add', name, safe])
  return { name, url: safe }
}

/** 读一个远端的 fetch URL（没有这个远端/读不到返回 null）。 */
export async function remoteUrl (repoDir, name) {
  try {
    const { stdout } = await git(repoDir, ['remote', 'get-url', name])
    return stdout.trim() || null
  } catch {
    return null
  }
}

export async function removeRemote (repoDir, name) {
  const existing = await remotes(repoDir)
  if (!existing.includes(name)) return { name, removed: false }
  await git(repoDir, ['remote', 'remove', name])
  return { name, removed: true }
}

export async function commitAll (repoDir, message) {
  await git(repoDir, ['add', '-A'])
  const { stdout: status } = await git(repoDir, ['status', '--porcelain'])
  if (status.trim() === '') return { committed: false }
  await git(repoDir, [...IDENTITY, 'commit', '-m', message])
  const { stdout: sha } = await git(repoDir, ['rev-parse', '--short', 'HEAD'])
  return { committed: true, sha: sha.trim() }
}

export async function currentBranch (repoDir) {
  const { stdout } = await git(repoDir, ['rev-parse', '--abbrev-ref', 'HEAD'])
  return stdout.trim()
}

export async function head (repoDir) {
  try {
    const { stdout } = await git(repoDir, ['rev-parse', 'HEAD'])
    return stdout.trim() || null
  } catch {
    return null
  }
}

export async function resetHard (repoDir, rev) {
  await git(repoDir, ['reset', '--hard', rev])
}

export async function pushAll (repoDir, names, branch) {
  const results = []
  for (const name of names) {
    try {
      await git(repoDir, ['push', '-u', name, `HEAD:${branch}`])
      results.push({ remote: name, ok: true })
    } catch (err) {
      results.push({ remote: name, ok: false, error: sonify(err) })
    }
  }
  return { branch, results }
}

export async function pullAll (repoDir, names, branch, { allowUnrelated = false } = {}) {
  const results = []
  for (const name of names) {
    try {
      await git(repoDir, ['fetch', name, branch])
      const remoteRef = `${name}/${branch}`
      let unrelated = false
      try {
        await git(repoDir, ['merge-base', 'HEAD', remoteRef])
      } catch {
        unrelated = true
      }
      if (unrelated) {
        if (allowUnrelated) {
          // 本机金库还是空的：把远端历史整体当成初始历史，避免 unrelated / add-add 冲突。
          await git(repoDir, ['reset', '--hard', remoteRef])
          results.push({ remote: name, ok: true, conflict: false, adopted: true })
        } else {
          results.push({
            remote: name,
            ok: false,
            conflict: false,
            unrelated: true,
            error: '本机仓库与远端没有共同历史（可能是两个独立金库）：先清空本机金库，或换一个远端仓库后再拉取'
          })
        }
        continue
      }
      await git(repoDir, [...IDENTITY, 'merge', '--no-edit', remoteRef])
      results.push({ remote: name, ok: true, conflict: false, adopted: false })
    } catch (err) {
      const conflict = /CONFLICT|Automatic merge failed|Merge conflict/i.test(`${err.stdout ?? ''}${err.stderr ?? ''}${err.message ?? ''}`)
      if (conflict) {
        try { await git(repoDir, ['merge', '--abort']) } catch {}
      }
      results.push({ remote: name, ok: false, conflict, error: sonify(err) })
    }
  }
  return { branch, results }
}

export async function status (repoDir) {
  if (!isRepo(repoDir)) return { initialized: false, clean: true, remoteList: [] }
  let dirty = []
  let clean = true
  try {
    const { stdout } = await git(repoDir, ['status', '--porcelain'])
    dirty = stdout.split('\n').map((s) => s.trim()).filter(Boolean)
    clean = dirty.length === 0
  } catch {}
  let branch = 'main'
  try { branch = await currentBranch(repoDir) } catch {}
  return { initialized: true, clean, branch, dirtyCount: dirty.length, remoteList: await remotes(repoDir) }
}

function sonify (err) {
  const text = `${err.stderr ?? ''}`.trim() || `${err.message ?? err}`
  return text.replace(/\s+/g, ' ').slice(0, 240)
}
