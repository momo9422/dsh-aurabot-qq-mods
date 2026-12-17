// QQ语音通话 · Aurabot 模块
// 负责拉起三个 Python 子进程（声音桥接 / 听与说回路 / 来电听守），认领已有进程，
// 给面板提供 HTTP 接口，并在子进程异常退出时退避重启、降级上报。
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'

const VERSION = '0.4.0'
const RUNTIME_FILES = ['call_bridge.py', 'call_loop.py', 'speak_stream.py', 'asr.py', 'auto_answer.py', 'logic.py', 'devices.py', 'requirements.txt']
const PY_FILES = ['call_bridge.py', 'call_loop.py', 'auto_answer.py']
const BACKOFF_BASE_MS = 1000
const BACKOFF_MAX_MS = 60000
const DEGRADED_AFTER = 3
const CRASH_WINDOW_MS = 60000

// ── 进程退避与降级（纯逻辑，可单测） ──────────────────────────

export function classifyExit(code, signal, stopping) {
  if (stopping) return 'stopped'
  if (signal) return 'signal'
  if (code === 0) return 'ok'
  return 'error'
}

// 子进程在短时间窗内反复异常退出视为崩溃，累计失败次数；正常收工清零。
export function failureUpdate(prev, kind, now) {
  const st = prev || { count: 0, lastAt: 0, lastKind: '', lastCode: null, lastSignal: null, lastError: '' }
  const out = { ...st, lastAt: now, lastKind: kind }
  if (kind === 'ok' || kind === 'stopped') { out.count = 0; return out }
  const within = st.lastAt && now - st.lastAt < CRASH_WINDOW_MS
  out.count = within ? (st.count || 0) + 1 : 1
  return out
}

export function backoffMs(count) {
  const n = Math.max(0, Number(count) || 0)
  return Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * Math.pow(3, Math.max(0, n - 1)))
}

export function isDegraded(f) {
  return !!f && (f.count || 0) >= DEGRADED_AFTER
}

// ── 小工具 ─────────────────────────────────────────────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sha16 = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16)

function tryRead(file) {
  try { return fs.readFileSync(file, 'utf8') } catch { return '' }
}

function pidAlive(pid) {
  if (!pid || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch { return false }
}

function killPid(pid) {
  if (!pid) return
  try { process.kill(pid) } catch { /* 已经没了 */ }
}

// 把模块目录里的 runtime 脚本铺到 modules-data（Python 进程的工作目录），只覆盖有变化的文件。
function deployRuntime(modDir, runtimeDir) {
  const srcDir = path.join(modDir, 'runtime')
  fs.mkdirSync(runtimeDir, { recursive: true })
  let changed = 0
  for (const name of RUNTIME_FILES) {
    const src = path.join(srcDir, name)
    const dst = path.join(runtimeDir, name)
    let content
    try { content = fs.readFileSync(src, 'utf8') } catch { continue }
    let old = null
    try { old = fs.readFileSync(dst, 'utf8') } catch { /* 第一次铺 */ }
    if (old === content) continue
    fs.writeFileSync(dst, content, 'utf8')
    changed += 1
  }
  return changed
}

// ── 模块入口 ────────────────────────────────────────────────

export default function qqCall(ctx) {
  const modDir = (ctx && (ctx.moduleDir || ctx.dir)) || process.cwd()
  const dataDir = (ctx && (ctx.dataDir || ctx.data)) || path.join(modDir, 'data')
  const runtimeDir = (ctx && (ctx.runtimeDir || (ctx.data && ctx.data.runtime))) || path.join(dataDir, 'runtime')
  const outDir = path.join(runtimeDir, 'out')
  const logDir = path.join(dataDir, 'logs')
  const runDir = path.join(dataDir, 'run')
  const settings = (ctx && (ctx.settings || ctx.config || {})) || {}
  for (const d of [dataDir, runtimeDir, outDir, logDir, runDir]) {
    try { fs.mkdirSync(d, { recursive: true }) } catch { /* 目录建不了后面会报 */ }
  }

  // 每个子进程的运行态：child / starting / failures
  const state = {
    bridge: { child: null, pid: 0, starting: false, failures: null, down: false },
    loop: { child: null, pid: 0, starting: false, failures: null, down: false },
    answer: { child: null, pid: 0, starting: false, failures: null, down: false },
  }
  let stopped = false
  let timers = []
  let lastAnswer = ''

  const py = settings.py || 'python'
  const bridgePort = Number(settings.port) || 47660
  const enabled = settings.on !== false
  const autoAnswer = settings.autoAnswer !== false
  const engine = settings.engine || 'piper'

  function envFor(extra) {
    return {
      ...process.env,
      PYTHONIOENCODING: 'utf-8',
      PYTHONUTF8: '1',
      QQCALL_DATA: dataDir,
      QQCALL_RUNTIME: runtimeDir,
      QQCALL_OUT: outDir,
      QQCALL_PY: py,
      QQ_CALL_BRIDGE_PORT: String(bridgePort),
      CALL_TTS_ENGINE: engine,
      ...(extra || {}),
    }
  }

  function logLine(name, text) {
    try { fs.appendFileSync(path.join(logDir, `${name}.log`), `[${new Date().toISOString()}] ${text}\n`) } catch { /* 日志写不了不影响主流程 */ }
  }

  function pidFile(name) { return path.join(runDir, `${name}.pid`) }

  function readPid(name) {
    const v = Number(tryRead(pidFile(name)).trim())
    return pidAlive(v) ? v : 0
  }

  function snapshot() {
    const bridge = state.bridge
    const loop = state.loop
    const answer = state.answer
    return {
      running: Boolean((bridge.child && !bridge.down) || (loop.child && !loop.down) || (answer.child && !answer.down)),
      bridge: { running: Boolean(bridge.child && !bridge.down), port: bridgePort, engine },
      loop: { running: Boolean(loop.child && !loop.down), pid: loop.child ? loop.child.pid : 0 },
      answer: { running: Boolean(answer.child && !answer.down), pid: answer.child ? answer.child.pid : 0 },
    }
  }

  // 渲染出给面板看的 /status 结构（纯逻辑，可单测）
  function statusPayload() {
    const s = snapshot()
    return {
      ok: true,
      version: VERSION,
      on: enabled,
      bridge: { ok: s.bridge.running, port: s.bridge.port, engine: s.bridge.engine, error: s.bridge.running ? '' : '未启动' },
      loop: { running: s.loop.running, pid: s.loop.pid },
      answer: { running: s.answer.running, pid: s.answer.pid, lastDecision: lastAnswer || '' },
    }
  }

  function spawnOne(name, script, extraEnv, onExit) {
    const st = state[name]
    if (st.child && !st.down) return st.child
    st.starting = true
    let child
    try {
      child = spawn(py, ['-u', path.join(runtimeDir, script)], {
        cwd: runtimeDir,
        env: envFor(extraEnv),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (e) {
      st.starting = false
      st.down = true
      st.failures = failureUpdate(st.failures, 'error', Date.now())
      logLine(name, `启动失败: ${e && e.message ? e.message : e}`)
      return null
    }
    st.child = child
    st.pid = child.pid || 0
    st.down = false
    if (st.pid) { try { fs.writeFileSync(pidFile(name), String(st.pid)) } catch { /* ignore */ } }
    const pipe = (stream, tag) => {
      if (!stream) return
      let buf = ''
      stream.setEncoding('utf8')
      stream.on('data', (chunk) => {
        buf += chunk
        const lines = buf.split(/\r?\n/)
        buf = lines.pop() || ''
        for (const line of lines) {
          if (!line.trim()) continue
          logLine(name, `${tag} ${line}`)
          if (name === 'answer' && line.includes('decision')) lastAnswer = line.trim()
        }
      })
    }
    pipe(child.stdout, '[out]')
    pipe(child.stderr, '[err]')
    let done = false
    const finish = (code, signal, err) => {
      if (done) return
      done = true
      st.starting = false
      if (st.child === child) { st.child = null; st.pid = 0 }
      try { fs.unlinkSync(pidFile(name)) } catch { /* ignore */ }
      const kind = err ? 'error' : classifyExit(code, signal, stopped)
      st.failures = failureUpdate(st.failures, kind, Date.now())
      if (err) st.failures.lastError = String(err && err.message ? err.message : err)
      else { st.failures.lastCode = code; st.failures.lastSignal = signal || null }
      if (kind === 'stopped' || kind === 'ok') { st.down = false; return }
      st.down = true
      const f = st.failures
      if (isDegraded(f) && !f.reported) {
        f.reported = true
        logLine(name, `连续异常退出 ${f.count} 次，标记降级`)
      }
      if (!stopped) {
        const wait = backoffMs(f.count)
        const t = setTimeout(() => {
          if (stopped || state[name] !== st) return
          const c = spawnOne(name, script, extraEnv, onExit)
          if (!c) st.down = true
        }, wait)
        if (t.unref) t.unref()
        timers.push(t)
      }
      if (onExit) onExit(code, signal, err)
    }
    child.on('error', (err) => finish(null, null, err))
    child.on('exit', (code, signal) => finish(code, signal, null))
    child.on('spawn', () => { st.starting = false })
    return child
  }

  function startAll() {
    stopped = false
    for (const t of timers) clearTimeout(t)
    timers = []
    if (!enabled) return 0
    spawnOne('bridge', 'call_bridge.py', {})
    sleep(300).then(() => {
      if (stopped) return
      spawnOne('loop', 'call_loop.py', {
        QQ_CALL_LLM_URL: settings.llmUrl || '',
        QQ_CALL_LLM_MODEL: settings.llmModel || '',
        QQ_CALL_IDLE: settings.idle !== false ? '1' : '0',
        QQ_CALL_SILENT_FIRST: settings.silentFirst !== false ? '1' : '0',
        QQ_CALL_SILENT_OPEN_SEC: String(settings.silentOpenSec || 30),
        QQ_CALL_GREETING: settings.greeting || '',
      })
      if (!autoAnswer) return
      spawnOne('answer', 'auto_answer.py', {
        QQ_CALL_BRIDGE_PORT: String(bridgePort),
        QQ_CALL_ANSWER_POLICY: settings.answerPolicy || 'decide',
        QQ_CALL_ANSWER_ON_ERROR: settings.answerOnError || 'answer',
        QQ_CALL_LLM_MODEL: settings.llmModel || '',
      })
    })
    return 1
  }

  function stopAll() {
    stopped = true
    for (const t of timers) clearTimeout(t)
    timers = []
    for (const name of Object.keys(state)) {
      const st = state[name]
      if (st.child) {
        try { st.child.kill() } catch { /* ignore */ }
        st.child = null; st.pid = 0
      }
      st.down = false; st.starting = false
      try { fs.unlinkSync(pidFile(name)) } catch { /* ignore */ }
    }
  }

  // 接口：给面板和 HTTP 调用用
  async function handle(method, url, body) {
    const u = new URL(url, 'http://x')
    const p = u.pathname.replace(/^\/aurabot\/api\/ext\/qq-call/, '') || '/'
    if (p === '/status') {
      return { ...statusPayload(), ...(await remoteStatus()) }
    }
    if (p === '/start') {
      const changed = deployRuntime(modDir, runtimeDir)
      const n = startAll()
      return { ok: true, message: n ? `已启动${changed ? `（同步了 ${changed} 个运行时文件）` : ''}` : '模块开关是关的' }
    }
    if (p === '/restart') {
      stopAll()
      await sleep(400)
      const changed = deployRuntime(modDir, runtimeDir)
      startAll()
      return { ok: true, message: `已重启${changed ? `（同步了 ${changed} 个运行时文件）` : ''}` }
    }
    if (p === '/stop') { stopAll(); return { ok: true, message: '已全部停止' } }
    if (p === '/say') {
      const text = u.searchParams.get('text') || ''
      return await bridgeCall('/say', { text })
    }
    if (p === '/greet') return await bridgeCall('/greet', {})
    if (p === '/tone') return await bridgeCall('/tone', {})
    if (p === '/models') return await probeModels()
    return { ok: false, message: `未知接口 ${p}` }
  }

  async function bridgeCall(route, payload) {
    const target = `http://127.0.0.1:${bridgePort}${route}`
    try {
      const res = await fetch(target, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload || {}) })
      const text = await res.text()
      try { return JSON.parse(text) } catch { return { ok: res.ok, message: text.slice(0, 200) } }
    } catch (e) {
      return { ok: false, message: `桥接没起来: ${e && e.message ? e.message : e}` }
    }
  }

  async function remoteStatus() {
    try {
      const res = await fetch(`http://127.0.0.1:${bridgePort}/health`)
      if (!res.ok) return {}
      const j = await res.json()
      return { bridge: { ok: true, port: bridgePort, engine: j.engine || engine } }
    } catch { return { bridge: { ok: false, port: bridgePort, engine, error: '未启动' } } }
  }

  // 探测本机可用的对话模型接口：9000 路由 / Ollama 11434 / 当前配置接口
  async function probeModels() {
    const candidates = [
      { base: 'http://127.0.0.1:9000/v1', tag: '本机模型路由' },
      { base: 'http://127.0.0.1:11434/v1', tag: 'Ollama' },
    ]
    if (settings.llmUrl) {
      const m = String(settings.llmUrl).match(/^(.*\/v1)(\/|$)/)
      if (m) candidates.push({ base: m[1], tag: '当前配置' })
    }
    const items = []
    const errors = []
    for (const c of candidates) {
      try {
        const res = await fetch(`${c.base}/models`, { signal: AbortSignal.timeout(1500) })
        if (!res.ok) { errors.push(`${c.tag}: HTTP ${res.status}`); continue }
        const j = await res.json()
        for (const it of (j && j.data) || []) {
          const id = it && it.id
          if (!id || /bge|embed/i.test(id)) continue
          if (items.some((x) => x.model === id)) continue
          items.push({ key: `${c.base}/chat/completions|${id}`, url: `${c.base}/chat/completions`, model: id, label: `${id}（${c.tag}）` })
        }
      } catch (e) {
        errors.push(`${c.tag}: ${String((e && e.message) || e).slice(0, 40)}`)
      }
    }
    return { ok: true, items, errors }
  }

  function dispose() {
    stopAll()
  }

  // 启动时：模块开着就自动拉起来
  if (enabled) {
    deployRuntime(modDir, runtimeDir)
    setTimeout(() => { if (!stopped) startAll() }, 800)
  }

  return {
    name: 'qq-call',
    version: VERSION,
    startAll,
    stopAll,
    handle,
    dispose,
    // 暴露给单测
    __test: { state, deployRuntime, statusPayload, snapshot },
  }
}

// Aurabot 模块协议：模块导出 default 函数，由宿主传入 ctx
