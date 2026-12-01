/**
 * Agent tools for dsh-bws.
 *
 * 设计原则：**工具永远不把明文返回给模型**。
 * - `bws_list` 只回元数据（键名/分组/备注/长度）。
 * - `bws_run` 把值注入子进程环境变量后执行命令，只回 exit/stdout/stderr。
 *   这样明文只存在于那一次子进程的内存里，不会进入会话记录。
 *
 * 权限按调用方 workspace 判定（`canAccess`），与面板里的授权矩阵同一份数据。
 */

const JSON_OUT = {} // 注解式 schema：不约束 JSON 根（官方 SDK 对 json 输出就是这样发 {}）

/**
 * 锁定时的统一拒绝文案。要写清「只有人能解」，否则模型会反复重试或去找别的路
 * （比如提示用户去开 CLI，那正是这条边界要挡的东西）。
 */
const LOCKED_MESSAGE =
  '凭证金库已锁定：这是人工在面板上设的闸门，锁着的时候 agent 不能读任何凭证、不能改授权。' +
  '请等人在 设置 → 内置插件 → 凭证金库 解锁；本工具无法自己解锁，也不要用 CLI 绕过。'

function json (value) { return value }

function text (value) {
  return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }]
}

function failure (message) {
  return { ok: false, error: String(message ?? 'unknown error') }
}

function int (value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) ? Math.trunc(n) : fallback
}

/**
 * agent 侧的总闸门：面板锁着 = agent 一律不能碰金库。
 *
 * 这条边界只约束 agent。CLI（bin/dsh-bws.mjs）自己拿 key / passphrase 开库，
 * 不看这里的状态——它是给服务器上的凭证脚本用的，必须始终可用。
 *
 * 返回值：`null` 表示放行，否则是给模型看的拒绝理由。
 * `api.agentGate` 由宿主注入（它同时负责在未锁时登记活动、锁定时**不**登记），
 * 这里不直接看 store.isLocked()，避免两条判断分叉。
 */
/**
 * @param {object} ctx Cordis context (with `tools` service).
 * @param {object} api host surface:
 *   `{ store(), groups(), canAccess(workspace, group, want), workspaceOf(exec), resolveWorkspace(input, exec), exec(command, env, opts),
 *      agentGate(): { ok:boolean, error?:string } | null }`
 */
export function registerTools (ctx, api) {
  const disposers = []

  /**
   * 三个工具共用的入口闸。宿主没注入 agentGate 时只按锁定状态拒绝（退回旧语义），
   * 但不会静默放行：锁着就一律拒绝。
   */
  function enter () {
    if (typeof api.agentGate === 'function') {
      const verdict = api.agentGate()
      return verdict && verdict.ok === false ? verdict : null
    }
    return api.store().isLocked() ? failure(LOCKED_MESSAGE) : null
  }

  disposers.push(ctx.tools.register({
    name: 'bws_list',
    description:
      '列出凭证金库里的条目（只返回键名、分组、备注、长度，**不返回值**）。' +
      '可按 group 或名字片段过滤。要看某个值或要用它，请用 bws_run 把它注入环境变量执行命令。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        group: { type: 'string', description: '只看某个分组（分组 id，见返回里的 groups）' },
        query: { type: 'string', description: '按键名或备注做子串过滤' }
      }
    },
    output: { schema: JSON_OUT, render: (_args, value) => text(value) },
    async execute (args, exec) {
      const blocked = enter()
      if (blocked) return blocked
      const group = args?.group ? String(args.group) : ''
      const query = args?.query ? String(args.query).toLowerCase() : ''
      const workspace = await api.workspaceOf(exec)
      if (!workspace) {
        return failure('无法确定当前会话的工作区（cwd 不在任何已注册工作区里）：' +
          '请从 DSH 工作区目录里启动会话，或让管理员在面板「授权」页确认工作区已注册。')
      }
      const groups = api.groups()
      const visible = groups.filter((g) => api.canAccess(workspace, g, 'read'))
      if (group && !visible.some((g) => g.id === group)) {
        return failure(`没有权限或不存在这个分组：${group}`)
      }
      const allowed = new Set(visible.map((g) => g.id))
      const items = api.store().list()
        .filter((s) => allowed.has(s.group))
        .filter((s) => !group || s.group === group)
        .filter((s) => !query || s.key.toLowerCase().includes(query) || String(s.note ?? '').toLowerCase().includes(query))
        .map((s) => ({
          key: s.key,
          group: s.group,
          note: s.note ?? '',
          valueLength: s.valueLength,
          updatedAt: s.updatedAt
        }))
      return json({
        ok: true,
        workspace,
        total: items.length,
        groups: visible.map((g) => ({
          id: g.id,
          title: g.title,
          tier: g.tier,
          count: api.store().list().filter((s) => s.group === g.id).length
        })),
        secrets: items
      })
    }
  }))

  disposers.push(ctx.tools.register({
    name: 'bws_run',
    description:
      '把凭证金库里的值注入环境变量，执行一条 shell 命令（bash -c），返回 exit/stdout/stderr。' +
      '这是使用凭证的正确方式：值不会出现在参数、日志或会话里。' +
      '注意命令自己的输出会回到会话中，所以不要让命令把密钥本身打印出来；要落盘就重定向到文件。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['command'],
      properties: {
        command: { type: 'string', description: '要执行的 shell 命令（bash -c）' },
        group: { type: 'string', description: '只注入这个分组（默认注入你有权限的全部）' },
        keys: {
          type: 'array',
          items: { type: 'string' },
          description: '只注入这些键名（优先于 group）'
        },
        timeoutMs: { type: 'integer', description: '超时毫秒，默认 30000，最大 120000' }
      }
    },
    output: { schema: JSON_OUT, render: (_args, value) => text(value) },
    async execute (args, exec) {
      const blocked = enter()
      if (blocked) return blocked
      const store = api.store()
      if (!store.kdf()) return failure('凭证金库还没有初始化：请到 设置 → 内置插件 → 凭证金库 设置主口令')
      const command = String(args?.command ?? '').trim()
      if (!command) return failure('command 不能为空')

      const workspace = await api.workspaceOf(exec)
      if (!workspace) {
        return failure('无法确定当前会话的工作区（cwd 不在任何已注册工作区里）：' +
          '请从 DSH 工作区目录里启动会话，或让管理员在面板「授权」页确认工作区已注册。')
      }
      const groups = api.groups()
      const byId = new Map(groups.map((g) => [g.id, g]))

      const wanted = Array.isArray(args?.keys) && args.keys.length > 0
        ? new Set(args.keys.map(String))
        : null
      const groupId = args?.group ? String(args.group) : ''
      if (groupId && !byId.has(groupId)) return failure(`不存在这个分组：${groupId}`)

      // 请求了不存在的键名时要明确报错，不能静默少注入一个导致命令拿着残缺环境跑。
      const known = new Set(store.list().map((item) => item.key))
      const missing = wanted ? [...wanted].filter((key) => !known.has(key)) : []
      if (missing.length > 0) return failure(`这些凭证不存在：${missing.join(', ')}`)

      const injected = {}
      const denied = []
      for (const item of store.list()) {
        if (wanted) {
          if (!wanted.has(item.key)) continue
        } else if (groupId && item.group !== groupId) {
          continue
        }
        const group = byId.get(item.group)
        if (!api.canAccess(workspace, group, 'read')) { denied.push(item.key); continue }
        injected[item.key] = store.reveal(item.key)
      }
      if (denied.length > 0 && Object.keys(injected).length === 0) {
        return failure(`没有权限读取这些凭证（${denied.slice(0, 5).join(', ')}${denied.length > 5 ? ' …' : ''}）：请在 设置 → 内置插件 → 凭证金库 的「授权」里给当前工作区授权`)
      }

      const timeoutMs = Math.min(Math.max(int(args?.timeoutMs, 30000), 1000), 120000)
      const started = Date.now()
      const result = await api.exec(command, injected, { timeoutMs })
      return json({
        ok: true,
        // 体积预检失败时 exitCode 是 1 但没有任何输出，把 error 一并回给模型，别让它以为命令「成功但没输出」。
        success: result.exitCode === 0 && !result.error,
        exitCode: result.exitCode,
        durationMs: Date.now() - started,
        injected: Object.keys(result.injectable ?? injected),
        skipped: denied,
        ...(result.reserved && result.reserved.length > 0
          ? { reserved: result.reserved, warning: `这些键名会改变子进程的加载行为，已跳过注入：${result.reserved.join('、')}` }
          : {}),
        ...(result.error ? { error: result.error } : {}),
        stdout: result.stdout,
        stderr: result.stderr
      })
    }
  }))

  disposers.push(ctx.tools.register({
    name: 'bws_grant',
    description:
      '给一个工作区授权某个凭证分组（read=只读 / write=读写 / none=撤销）。' +
      '这是管理员动作：要求当前工作区对该分组已有 write 权限，否则会被拒绝（因此无法用来自我提权）。' +
      '通用层分组对所有工作区可读写，不需要授权。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        group: { type: 'string', description: '分组 id（见 bws_list 返回的 groups）' },
        level: { type: 'string', enum: ['read', 'write', 'none'], description: 'read=只读，write=读写，none=撤销授权' },
        workspace: { type: 'string', description: '工作区路径或 id；省略=当前会话所在工作区' }
      },
      required: ['group', 'level']
    },
    output: { schema: JSON_OUT, render: (_args, value) => text(value) },
    async execute (args, exec) {
      // 锁定同样封死授权变更：锁就是「agent 现在什么都不能做」，撤权得由人在面板上做。
      const blocked = enter()
      if (blocked) return blocked
      const store = api.store()
      if (!store.kdf()) return failure('凭证金库还没有初始化：请到 设置 → 内置插件 → 凭证金库 设置主口令')
      const group = store.groups().find((g) => g.id === args.group)
      if (!group) {
        return { ok: false, error: '没有这个分组：' + args.group, groups: store.groups().map((g) => g.id) }
      }
      if (group.tier === 'shared') {
        return { ok: false, error: '「' + group.title + '」是通用层分组，对所有工作区可读写，不需要单独授权' }
      }

      // ---- 授权是一项「管理员动作」，必须校验调用方自己对该分组有 write。
      //
      // 这条判断同时挡住了自我提权：write 是权限上限，所以「有 write 才能改授权」
      // 意味着谁也拿不到比 write 更高的东西，也就没法把自己从 none/read 提到 write
      // （那种情况连这道门都过不去）。0.4 之前这里什么都不查，任何会话都能把自己
      // 挂到项目层分组上再 bws_run 读明文。
      const caller = await api.workspaceOf(exec)
      if (!caller) {
        return failure('无法确定调用方工作区：授权只能在 DSH 已注册工作区的会话里执行。' +
          '请让工作区管理员在 设置 → 内置插件 → 凭证金库 的「授权」页操作。')
      }
      if (!api.canAccess(caller, group, 'write')) {
        const current = store.grants().find((g) => g.workspace === caller && g.group === group.id)
        const currentLevel = current ? current.level : 'none'
        return failure(`当前工作区（${caller}）对分组「${group.title}」的权限是 ${currentLevel}，` +
          '没有 write，不能修改它的授权。授权是管理员动作：请在工作区已有 write 权限的会话里执行，' +
          '或到面板「授权」页由人操作。')
      }

      const target = await api.resolveWorkspace(args.workspace, exec)
      if (!target) {
        return { ok: false, error: '找不到工作区：' + (args.workspace || '(当前会话所在工作区)') }
      }

      const grants = store.grants().filter((g) => !(g.workspace === target.id && g.group === group.id))
      if (args.level !== 'none') grants.push({ workspace: target.id, group: group.id, level: args.level })
      store.saveGrants(grants)
      // 授权属于金库元数据：立即导出并提交，否则仓库里的 grants.json 会一直是旧的。
      const warning = api.commit
        ? await api.commit(`chore: 授权 ${group.id} → ${target.id} (${args.level})`)
        : null
      return {
        ok: true,
        workspace: { id: target.id, title: target.title, path: target.path },
        group: group.id,
        level: args.level,
        ...(warning ? { warning } : {})
      }
    }
  }))

  return () => {
    for (const dispose of disposers.reverse()) {
      try { dispose?.() } catch { /* 已经掉了就算了 */ }
    }
  }
}
