// 飞书同步（管理面）：lark-cli 探测、设备码登录、任务清单读取、sync-config.json 读写、触发同步脚本
// 同步算法本身在 scripts/feishu-sync.mjs 里，这里只做界面需要的查询与写入，避免两套逻辑
import { execFile, spawn } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const QUADRANT_IDS = [
  'urgent-important',
  'urgent-not-important',
  'not-urgent-important',
  'not-urgent-not-important'
]

// 同步用到的最小权限集，缺任意一项界面上都要提示
const TASK_SCOPES = ['task:task:read', 'task:task:write', 'task:tasklist:read', 'task:tasklist:write']

const DEFAULT_LIST_NAMES = {
  'urgent-important': '🔥 紧急且重要',
  'urgent-not-important': '⛰️ 紧急不重要',
  'not-urgent-important': '⛳ 重要不紧急',
  'not-urgent-not-important': '🛶 不重要不紧急'
}

const CONFIG_VERSION = 1

// 同步策略：冲突时谁优先、以及是否只单向同步
export const CONFLICT_POLICIES = ['newer', 'local', 'remote']
export const DIRECTIONS = ['both', 'push', 'pull']
const DEFAULT_STRATEGY = { conflict: 'newer', direction: 'both' }
const LOG_TAIL_LINES = 6
const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'feishu-sync.mjs')

export class SyncError extends Error {
  constructor(status, message) {
    super(message)
    this.name = 'SyncError'
    this.status = status
  }
}

// 官方飞书连接器（@deepseek-ai/dsh-feishu）配置里的 binDir；插件加载时由宿主侧读出来设置，留空表示没设
let connectorBinDir = ''

export function setConnectorBinDir(dir) {
  connectorBinDir = typeof dir === 'string' && dir.trim() !== '' ? dir.trim() : ''
}

function cliExecutableName() {
  return process.platform === 'win32' ? 'lark-cli.exe' : 'lark-cli'
}

function isExecutable(file) {
  try {
    accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function connectorBinCandidate() {
  if (connectorBinDir === '') return null
  const candidate = path.join(connectorBinDir, cliExecutableName())
  return isExecutable(candidate) ? candidate : null
}

// 连接器没设 binDir 时的默认位置：@larksuite/cli 包的 bin/ 目录（连接器就是从那里找的）。
// 从本模块往上逐层找 node_modules；同时看一眼连接器自己可能带的嵌套 node_modules。
function defaultConnectorBinCandidate() {
  let dir = path.dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 12; depth += 1) {
    if (path.basename(dir) !== 'node_modules') {
      const roots = [
        path.join(dir, 'node_modules', '@larksuite', 'cli', 'bin', cliExecutableName()),
        path.join(dir, 'node_modules', '@deepseek-ai', 'dsh-feishu', 'node_modules', '@larksuite', 'cli', 'bin', cliExecutableName())
      ]
      for (const candidate of roots) {
        if (isExecutable(candidate)) return candidate
      }
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

/**
 * lark-cli 的解析顺序：
 * 1. LARK_CLI 环境变量（显式覆盖，优先级最高）
 * 2. 官方飞书连接器配置的 binDir（插件页里改过就用那边）
 * 3. 连接器默认的 @larksuite/cli 包 bin/ 目录（profile 里装了连接器就有）
 * 4. PATH 里的 lark-cli
 */
export function resolveLarkCli() {
  const override = process.env.LARK_CLI
  if (typeof override === 'string' && override.trim() !== '') {
    return { command: override.trim(), source: 'env' }
  }
  const connector = connectorBinCandidate() ?? defaultConnectorBinCandidate()
  if (connector !== null) return { command: connector, source: 'connector' }
  return { command: 'lark-cli', source: 'path' }
}

function cliName() {
  return resolveLarkCli().command
}

function textOf(value) {
  return typeof value === 'string' ? value : ''
}

// lark-cli 会在 JSON 前后打印提示行（例如 refresh_token 过期），取第一个完整的 JSON 对象
function parseJsonText(text) {
  const raw = textOf(text)
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start === -1 || end <= start) return null
  try {
    return JSON.parse(raw.slice(start, end + 1))
  } catch {
    return null
  }
}

function firstLine(text, limit = 400) {
  const line = textOf(text).trim().split('\n').find((item) => item.trim() !== '') ?? ''
  return line.length > limit ? `${line.slice(0, limit)}…` : line
}

function pickArray(payload) {
  if (Array.isArray(payload)) return payload
  if (payload === null || typeof payload !== 'object') return []
  if (Array.isArray(payload.items)) return payload.items
  if (Array.isArray(payload.data)) return payload.data
  if (payload.data !== null && typeof payload.data === 'object' && Array.isArray(payload.data.items)) {
    return payload.data.items
  }
  for (const value of Object.values(payload)) {
    if (Array.isArray(value)) return value
    if (value !== null && typeof value === 'object' && Array.isArray(value.items)) return value.items
  }
  return []
}

function normalizeTasklist(item) {
  if (item === null || typeof item !== 'object') return null
  const guid = textOf(item.guid ?? item.tasklist_guid ?? item.id)
  const name = textOf(item.name ?? item.summary ?? item.title)
  if (guid === '') return null
  const total = Number(item.task_count ?? item.taskCount)
  return { guid, name: name === '' ? guid : name, taskCount: Number.isFinite(total) ? total : null }
}

export function createSyncService(options) {
  const dataDir = options.dataDir
  const hostBaseOf = typeof options.hostBase === 'function' ? options.hostBase : () => null
  const configFile = path.join(dataDir, 'sync-config.json')
  const stateFile = path.join(dataDir, 'sync-state.json')
  const logFile = path.join(dataDir, 'sync.log')
  const waiters = new Map()
  let lastRunResult = null
  let lastAutoAt = null
  let lastAutoResult = null
  let autoRunning = false

  function run(args, timeout = 15000) {
    return new Promise((resolve) => {
      execFile(cliName(), args, { timeout, maxBuffer: 8 * 1024 * 1024, env: process.env }, (error, stdout, stderr) => {
        resolve({ error, stdout: textOf(stdout), stderr: textOf(stderr) })
      })
    })
  }

  async function cliInfo() {
    const result = await run(['--version'], 8000)
    if (result.error !== null && result.error !== undefined) {
      const code = result.error.code
      if (code === 'ENOENT') {
        return { installed: false, name: cliName(), version: null, path: null, error: '未找到 lark-cli 命令' }
      }
      return { installed: true, name: cliName(), version: null, path: null, error: firstLine(result.error.message) }
    }
    const match = /(\d+\.\d+\.\d+[\w.-]*)/.exec(result.stdout)
    const located = await which()
    return { installed: true, name: cliName(), version: match === null ? null : match[1], path: located, error: null }
  }

  async function which() {
    const finder = process.platform === 'win32' ? 'where' : 'which'
    const result = await new Promise((resolve) => {
      execFile(finder, [cliName()], { timeout: 5000 }, (error, stdout) => {
        resolve({ error, stdout: textOf(stdout) })
      })
    })
    if (result.error !== null && result.error !== undefined) return null
    return firstLine(result.stdout, 300) || null
  }

  function normalizeAuth(payload) {
    const identities = payload?.identities ?? {}
    const bot = identities.bot ?? {}
    const user = identities.user ?? {}
    const scopeText = textOf(user.scope)
    const granted = new Set(scopeText.split(/\s+/).filter((item) => item !== ''))
    const missingScopes = TASK_SCOPES.filter((scope) => granted.has(scope) === false)
    const userStatus = textOf(user.status) || 'unknown'
    return {
      identity: textOf(payload?.identity) || 'unknown',
      bot: { status: textOf(bot.status) || 'unknown', ready: bot.available === true },
      user: {
        status: userStatus,
        ready: userStatus === 'ready' && missingScopes.length === 0,
        userName: textOf(user.userName) || null,
        openId: textOf(user.openId) || null,
        expiresAt: textOf(user.expiresAt) || null,
        refreshExpiresAt: textOf(user.refreshExpiresAt) || null,
        missingScopes,
        scopeCount: granted.size,
        message: textOf(user.message) || null
      }
    }
  }

  async function authStatus() {
    const result = await run(['auth', 'status'], 15000)
    const payload = parseJsonText(result.stdout)
    if (payload === null) {
      return {
        ok: false,
        error: firstLine(result.stderr) || firstLine(result.stdout) || '无法读取 lark-cli 登录状态',
        auth: null
      }
    }
    return { ok: true, error: null, auth: normalizeAuth(payload) }
  }

  // 只认白名单里的值，其余回落到默认，避免坏配置把同步卡死
  function readStrategy(raw) {
    const conflict = typeof raw?.conflict === 'string' && CONFLICT_POLICIES.includes(raw.conflict)
      ? raw.conflict
      : DEFAULT_STRATEGY.conflict
    const direction = typeof raw?.direction === 'string' && DIRECTIONS.includes(raw.direction)
      ? raw.direction
      : DEFAULT_STRATEGY.direction
    return { conflict, direction }
  }

  async function readConfig() {
    let text
    try {
      text = await readFile(configFile, 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT') {
        return { exists: false, error: null, mode: 'tasklists', lists: {}, intervalMinutes: null, strategy: { ...DEFAULT_STRATEGY } }
      }
      throw error
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      return { exists: true, error: 'sync-config.json 不是合法的 JSON', mode: 'tasklists', lists: {}, intervalMinutes: null, strategy: { ...DEFAULT_STRATEGY } }
    }
    const lists = {}
    for (const id of QUADRANT_IDS) {
      const value = parsed?.lists?.[id]
      if (typeof value === 'string' && value.trim() !== '') lists[id] = value.trim()
    }
    const interval = Number(parsed?.intervalMinutes)
    return {
      exists: true,
      error: null,
      version: Number(parsed?.version) || CONFIG_VERSION,
      mode: parsed?.mode === 'tasklists' ? 'tasklists' : 'tasklists',
      lists,
      intervalMinutes: Number.isFinite(interval) && interval > 0 ? interval : null,
      strategy: readStrategy(parsed?.strategy)
    }
  }

  async function writeConfig(next) {
    await mkdir(dataDir, { recursive: true })
    await writeFile(configFile, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  }

  async function readLastRun() {
    let state = null
    try {
      state = JSON.parse(await readFile(stateFile, 'utf8'))
    } catch {
      state = null
    }
    let logTail = []
    try {
      const text = await readFile(logFile, 'utf8')
      logTail = text.trimEnd().split('\n').slice(-LOG_TAIL_LINES)
    } catch {
      logTail = []
    }
    const mapped = state === null || typeof state.items !== 'object' || state.items === null
      ? 0
      : Object.keys(state.items).length
    return {
      lastRunAt: textOf(state?.lastRunAt) || null,
      source: textOf(state?.lastRunSource) === 'auto' ? 'auto' : (typeof state?.lastRunSource === 'string' ? 'manual' : null),
      mappedItems: mapped,
      logTail,
      lastRunResult
    }
  }

  async function status() {
    const cli = await cliInfo()
    const auth = cli.installed ? await authStatus() : { ok: false, error: '未找到 lark-cli', auth: null }
    const config = await readConfig()
    const lastRun = await readLastRun()
    return {
      cli,
      auth: auth.auth,
      authError: auth.error,
      config,
      quadrantIds: QUADRANT_IDS,
      defaultNames: DEFAULT_LIST_NAMES,
      dataDir,
      lastRun,
      autoSync: autoState(config, lastRun.lastRunAt ?? null, lastRun.source ?? null)
    }
  }

  function autoState(config, lastRunAt = null, lastRunSource = null) {
    const intervalMinutes = config?.intervalMinutes ?? null
    const enabled = typeof intervalMinutes === 'number' && intervalMinutes > 0
    // 锚点：最近一次自动跑的时间，没有就用最近一次手动同步的时间；都没跑过就从现在算
    const anchor = lastAutoAt ?? lastRunAt ?? null
    const anchorMs = anchor === null ? Date.now() : Date.parse(anchor)
    const nextRunAt = enabled === false
      ? null
      : new Date((Number.isFinite(anchorMs) ? anchorMs : Date.now()) + intervalMinutes * 60000).toISOString()
    const lastSyncAt = lastRunAt ?? lastAutoAt ?? null
    // 来源优先看脚本落盘的 lastRunSource（跨进程、重启都准），拿不到再按时间差猜
    let lastSource = lastRunSource
    if (lastSource === null && lastSyncAt !== null && Number.isFinite(Date.parse(lastSyncAt)) === true) {
      const gap = lastAutoAt === null ? Number.NaN : Math.abs(Date.parse(lastAutoAt) - Date.parse(lastSyncAt))
      lastSource = Number.isFinite(gap) && gap <= 10000 ? 'auto' : 'manual'
    }
    return {
      enabled,
      intervalMinutes,
      running: autoRunning,
      lastAt: lastAutoAt,
      lastSyncAt,
      lastSource,
      nextRunAt,
      lastResult: lastAutoResult
    }
  }

  // 定时同步：由宿主每分钟调用一次，到了间隔就真的跑一轮；任何一环不满足就安静跳过
  async function runAuto() {
    if (autoRunning === true) return null
    const config = await readConfig()
    if (typeof config.intervalMinutes !== 'number') return null
    const missing = QUADRANT_IDS.filter((id) => typeof config.lists[id] !== 'string')
    if (missing.length > 0) return null
    const base = hostBaseOf()
    if (typeof base !== 'string' || base === '') return null
    const anchorTime = lastAutoAt ?? (await readLastRun()).lastRunAt
    if (anchorTime !== null && anchorTime !== undefined) {
      const elapsed = Date.now() - Date.parse(anchorTime)
      if (Number.isFinite(elapsed) && elapsed < config.intervalMinutes * 60000) return null
    }
    autoRunning = true
    try {
      const result = await runSync({}, base, 'auto')
      lastAutoAt = new Date().toISOString()
      lastAutoResult = { at: lastAutoAt, summary: result.summary, error: null }
      return result
    } catch (error) {
      lastAutoAt = new Date().toISOString()
      lastAutoResult = {
        at: lastAutoAt,
        summary: null,
        error: error instanceof SyncError ? error.message : firstLine(error?.message ?? '')
      }
      return null
    } finally {
      autoRunning = false
    }
  }

  // 设备码登录：先拿授权链接，再让 lark-cli 在后台用 device_code 换取凭证
  async function loginStart() {
    const info = await cliInfo()
    if (info.installed === false) throw new SyncError(409, '未找到 lark-cli：请在「插件 → 连接器 → 飞书」安装并连接，或执行：npm install -g @larksuite/cli')
    const result = await run(['auth', 'login', '--no-wait', '--domain', 'task', '--json'], 30000)
    const payload = parseJsonText(result.stdout)
    if (payload === null || typeof payload.device_code !== 'string') {
      throw new SyncError(502, firstLine(result.stderr) || firstLine(result.stdout) || 'lark-cli 没有返回设备码')
    }
    const deviceCode = payload.device_code
    const url = textOf(payload.verification_url)
    const existing = waiters.get(deviceCode)
    if (existing === undefined) {
      const child = spawn(cliName(), ['auth', 'login', '--device-code', deviceCode, '--json'], {
        stdio: 'ignore',
        env: process.env
      })
      const waiter = { state: 'pending', error: null, startedAt: new Date().toISOString() }
      waiters.set(deviceCode, waiter)
      child.on('exit', (code) => {
        waiter.state = code === 0 ? 'done' : 'failed'
        if (code !== 0) waiter.error = `lark-cli 退出码 ${code}`
      })
      child.on('error', (error) => {
        waiter.state = 'failed'
        waiter.error = error.message
      })
      child.unref()
    }
    return {
      deviceCode,
      verificationUrl: url,
      expiresIn: Number(payload.expires_in) || 600,
      qrText: await qrAscii(url)
    }
  }

  async function qrAscii(url) {
    if (url === '') return null
    const result = await run(['auth', 'qrcode', url, '--ascii'], 15000)
    if (result.error !== null && result.error !== undefined) return null
    return result.stdout.trimEnd() || null
  }

  async function loginPoll(deviceCode) {
    const waiter = waiters.get(typeof deviceCode === 'string' ? deviceCode : '')
    const current = await authStatus()
    const ready = current.ok === true && current.auth.user.ready === true
    if (ready === true && waiter !== undefined) waiters.delete(deviceCode)
    return {
      ready,
      waiterState: waiter === undefined ? 'unknown' : waiter.state,
      waiterError: waiter === undefined ? null : waiter.error,
      auth: current.auth,
      authError: current.error
    }
  }

  async function tasklists() {
    const current = await authStatus()
    if (current.ok === false) throw new SyncError(409, current.error)
    if (current.auth.user.ready === false) {
      throw new SyncError(409, '飞书用户身份未就绪，先在「飞书同步」里点登录')
    }
    const result = await run(['task', 'tasklists', 'list', '--as', 'user', '--page-all', '--json'], 40000)
    const payload = parseJsonText(result.stdout)
    if (payload === null) throw new SyncError(502, firstLine(result.stderr) || 'lark-cli 返回内容不是 JSON')
    if (payload.ok === false) {
      const message = textOf(payload?.error?.message) || firstLine(result.stderr) || '读取飞书任务清单失败'
      throw new SyncError(502, message)
    }
    const items = pickArray(payload).map(normalizeTasklist).filter((item) => item !== null)
    return { items, count: items.length }
  }

  async function createQuadrants(requested) {
    const names = { ...DEFAULT_LIST_NAMES }
    if (requested !== null && typeof requested === 'object') {
      for (const id of QUADRANT_IDS) {
        const value = requested[id]
        if (typeof value === 'string' && value.trim() !== '') names[id] = value.trim()
      }
    }
    const current = await readConfig()
    const lists = { ...current.lists }
    const created = []
    for (const id of QUADRANT_IDS) {
      if (typeof lists[id] === 'string' && lists[id] !== '') continue
      const result = await run(['task', '+tasklist-create', '--as', 'user', '--name', names[id], '--json'], 30000)
      const payload = parseJsonText(result.stdout)
      if (payload === null || payload.ok === false) {
        const message = textOf(payload?.error?.message) || firstLine(result.stderr) || '创建任务清单失败'
        throw new SyncError(502, `${names[id]}: ${message}`)
      }
      const item = normalizeTasklist(payload?.data ?? payload)
      if (item === null) throw new SyncError(502, `${names[id]}: lark-cli 没有返回清单 guid`)
      lists[id] = item.guid
      created.push({ quadrant: id, name: names[id], guid: item.guid })
    }
    await writeConfig({ version: CONFIG_VERSION, mode: 'tasklists', lists, intervalMinutes: current.intervalMinutes, strategy: current.strategy })
    return { created, config: await readConfig() }
  }

  async function saveConfig(body) {
    const current = await readConfig()
    const lists = { ...current.lists }
    const incoming = body?.lists
    if (incoming !== null && incoming !== undefined) {
      if (incoming === null || typeof incoming !== 'object' || Array.isArray(incoming)) {
        throw new SyncError(400, 'lists 必须是对象')
      }
      for (const [id, value] of Object.entries(incoming)) {
        if (QUADRANT_IDS.includes(id) === false) throw new SyncError(400, `未知象限：${id}`)
        if (value === null || value === '') {
          delete lists[id]
          continue
        }
        if (typeof value !== 'string') throw new SyncError(400, `${id} 的清单 guid 必须是字符串`)
        lists[id] = value.trim()
      }
    }
    let intervalMinutes = current.intervalMinutes
    if (body?.intervalMinutes !== undefined) {
      if (body.intervalMinutes === null) intervalMinutes = null
      else {
        const value = Number(body.intervalMinutes)
        if (Number.isFinite(value) === false || value <= 0 || value > 1440) {
          throw new SyncError(400, 'intervalMinutes 必须在 1 到 1440 之间')
        }
        intervalMinutes = Math.round(value)
      }
    }
    let strategy = { ...current.strategy }
    if (body?.strategy !== undefined) {
      if (body.strategy === null || typeof body.strategy !== 'object' || Array.isArray(body.strategy)) {
        throw new SyncError(400, 'strategy 必须是对象')
      }
      if (body.strategy.conflict !== undefined) {
        if (CONFLICT_POLICIES.includes(body.strategy.conflict) === false) {
          throw new SyncError(400, `冲突策略只能是 ${CONFLICT_POLICIES.join(' / ')}`)
        }
        strategy.conflict = body.strategy.conflict
      }
      if (body.strategy.direction !== undefined) {
        if (DIRECTIONS.includes(body.strategy.direction) === false) {
          throw new SyncError(400, `同步方向只能是 ${DIRECTIONS.join(' / ')}`)
        }
        strategy.direction = body.strategy.direction
      }
    }
    await writeConfig({ version: CONFIG_VERSION, mode: 'tasklists', lists, intervalMinutes, strategy })
    const saved = await readConfig()
    const missing = QUADRANT_IDS.filter((id) => typeof saved.lists[id] !== 'string')
    return { config: saved, missing }
  }

  async function runSync(request, apiBase, source = 'manual') {
    const dryRun = request?.dryRun === true
    const args = [SCRIPT, '--api', apiBase, '--data-dir', dataDir, '--source', source === 'auto' ? 'auto' : 'manual']
    if (dryRun) args.push('--dry-run')
    const result = await new Promise((resolve) => {
      execFile(process.execPath, args, { timeout: 180000, maxBuffer: 8 * 1024 * 1024, env: process.env }, (error, stdout, stderr) => {
        resolve({ error, stdout: textOf(stdout), stderr: textOf(stderr) })
      })
    })
    const lines = result.stdout.trim().split('\n').filter((line) => line.trim() !== '')
    const summary = lines.at(-1) ?? ''
    const stderrLine = firstLine(result.stderr)
    lastRunResult = {
      at: new Date().toISOString(),
      dryRun,
      summary,
      error: result.error === null || result.error === undefined ? null : stderrLine || firstLine(result.error.message)
    }
    if (lastRunResult.error !== null) {
      throw new SyncError(502, lastRunResult.error)
    }
    return { summary, dryRun, stderr: firstLine(result.stderr) }
  }

  return { status, loginStart, loginPoll, tasklists, createQuadrants, saveConfig, runSync, runAuto }
}
