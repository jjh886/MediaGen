// 仅接收 systemd 交付的本机 Unix socket。登录、素材和运行环境独立于 MediaGen。
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const { spawn } = require('node:child_process')
const { createInterface } = require('node:readline')
const { once } = require('node:events')
const { createHash } = require('node:crypto')
const { Readable } = require('node:stream')
const { setTimeout: sleep } = require('node:timers/promises')

const root = path.join(process.env.HOME, 'video-jobs')
if (process.env.LISTEN_FDS !== '1') throw Error('invalid configuration')
process.umask(0o077)
fs.mkdirSync(root, { recursive: true })
const running = new Set()
const login = require('./login.cjs')(() => running.size > 0)
// 一个工作账号对应一个 worker。仅错开新会话和确认续办的启动时刻，不等上一个视频完成。
const startGapMs = 25_000
let nextStart = 0
let turn = Promise.resolve()
const waiting = new Map()

function reserveStart(dir) {
  waiting.set(dir, performance.now())
  const slot = turn.then(async () => {
    while (performance.now() < nextStart) await sleep(Math.ceil(nextStart - performance.now()))
    const lastPoll = waiting.get(dir)
    waiting.delete(dir)
    // MediaGen 每 3 秒查一次进度。调用方已离开时不要继续启动排队的付费任务。
    if (performance.now() - lastPoll > 30_000) return false
    nextStart = performance.now() + startGapMs
    return true
  })
  turn = slot.catch(() => {})
  return slot
}

function record(dir, state) {
  fs.writeFileSync(path.join(dir, 'next.json'), JSON.stringify(state))
  fs.renameSync(path.join(dir, 'next.json'), path.join(dir, 'state.json'))
}

// 标准输出中断时只查当前账号的本地执行痕迹。相同提示词可能被重复使用，
// 必须有本作业独占目录的上传调用，随后由插件再核对线上用户消息摘要。
function recoverSession(dir, started) {
  if (!Number.isSafeInteger(started) || dir.endsWith('-confirm')) return
  const ids = new Set()
  try {
    const home = fs.realpathSync(process.env.HOME)
    const agents = path.join(home, '.local/share/doubao_cli/agent_mode')
    const cwd = path.join(fs.realpathSync(dir), 'files') + path.sep
    for (const entry of fs.readdirSync(agents, { withFileTypes: true })) {
      if (
        !entry.isDirectory() ||
        createHash('sha256').update(entry.name).digest('hex') !== login.account
      )
        continue
      const sessions = path.join(agents, entry.name, 'workspace/.sessions')
      for (const session of fs.readdirSync(sessions, { withFileTypes: true })) {
        if (!session.isDirectory() || !/^\d{15,22}$/.test(session.name)) continue
        const folder = path.join(sessions, session.name)
        const created = fs.statSync(folder).birthtimeMs
        if (created > 0 && (created < started - 2000 || created > started + 600000)) continue
        const parent = path.join(folder, 'agents')
        if (!fs.existsSync(parent)) continue
        for (const agent of fs.readdirSync(parent, { withFileTypes: true })) {
          if (!agent.isDirectory()) continue
          const file = path.join(parent, agent.name, 'system/trajectory.jsonl')
          if (!fs.existsSync(file) || fs.realpathSync(file) !== file) continue
          const stat = fs.statSync(file)
          if (!stat.isFile() || stat.size > 4 * 1024 * 1024 || stat.mtimeMs < started) continue
          for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
            if (!line.includes(cwd) || !line.includes('FileBatchUpload')) continue
            const msg = JSON.parse(line)
            if (msg.role !== 'assistant' || !Array.isArray(msg.tool_calls)) continue
            for (const call of msg.tool_calls) {
              if (call.function?.name !== 'FileBatchUpload') continue
              const args = call.function.arguments
              const paths = (typeof args === 'string' ? JSON.parse(args) : args)?.path_list
              if (
                Array.isArray(paths) &&
                paths.some((p) => typeof p === 'string' && path.resolve(p).startsWith(cwd))
              )
                ids.add(session.name)
            }
          }
        }
      }
    }
  } catch {
    return
  }
  if (ids.size === 1) return [...ids][0]
}

function status(dir) {
  if (waiting.has(dir)) waiting.set(dir, performance.now())
  if (!fs.existsSync(dir)) return { phase: 'absent' }
  if (!fs.existsSync(path.join(dir, 'state.json')))
    return { phase: running.has(dir) ? 'running' : 'unknown' }
  const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'))
  if (state.phase === 'running' && !running.has(dir)) state.phase = 'unknown'
  if (state.phase === 'unknown' && !state.id) {
    const id = recoverSession(dir, state.started_at)
    if (id) return { ...state, id, recovered: true }
  }
  return state
}

async function generate(dir, prompt, refs, resume) {
  const cwd = path.join(dir, 'files')
  const state = { phase: 'running', uploaded: 0 }
  try {
    fs.mkdirSync(cwd)
    for (const [name, file] of refs) {
      fs.writeFileSync(path.join(cwd, name), new Uint8Array(await file.arrayBuffer()), {
        flag: 'wx',
      })
    }
    // 排队期间释放大文件。目录已独占，重复提交只会取回该任务的状态。
    const names = new Set(refs.keys())
    refs.clear()
    if (!(await reserveStart(dir))) {
      state.phase = 'abandoned'
      return
    }
    state.started_at = Date.now()
    record(dir, state)
    // 新会话交给 CLI 自动选工作模型，视频型号仍使用请求中指定的 Seedance。
    const args = ['--permission-mode', 'ask_always', '--output-format', 'stream-json']
    if (resume) args.push('--resume', resume)
    // 正文只从标准输入读取，不进入命令行、进程日志或 shell。
    const child = spawn('doubao', [...args, '-p', '-'], {
      cwd,
      timeout: 600000,
      stdio: ['pipe', 'pipe', 'ignore'],
      env: {
        HOME: process.env.HOME,
        PATH: process.env.PATH,
        LANG: 'C.UTF-8',
        LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH,
      },
    })
    const done = once(child, 'exit').catch(() => [-1])
    child.stdin.on('error', () => {})
    child.stdin.end(prompt)
    const batches = new Map(),
      uploaded = new Set()
    let finished = false
    for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
      let event
      try {
        event = JSON.parse(line)
      } catch {
        continue
      }
      const id = event.session_id
      if (
        !state.id &&
        typeof id === 'string' &&
        /^\d{15,22}$/.test(id) &&
        (!resume || id === resume)
      ) {
        state.id = id
        record(dir, state)
      }
      if (event.type === 'result' && event.session_id === state.id && !event.is_error)
        finished = true
      for (const b of event.message?.content || []) {
        if (
          b.type === 'tool_use' &&
          b.name === 'FileBatchUpload' &&
          Array.isArray(b.input?.path_list)
        )
          batches.set(b.id, b.input.path_list)
        if (b.type === 'tool_result' && !b.is_error)
          for (const file of batches.get(b.tool_use_id) || []) {
            if (typeof file === 'string' && names.has(path.basename(file)))
              uploaded.add(path.basename(file))
          }
      }
    }
    const [code, signal] = await done
    state.exit_code = code
    if (signal) state.signal = signal
    state.uploaded = uploaded.size
    state.phase = code === 0 && finished && state.id ? 'done' : 'unknown'
  } catch {
    state.phase = 'unknown'
  } finally {
    waiting.delete(dir)
    record(dir, state)
    running.delete(dir)
    fs.rmSync(cwd, { recursive: true, force: true })
  }
}

const extensions = {
  图: ['jpg', 'jpeg', 'png', 'webp'],
  视频: ['mp4', 'mov'],
  音频: ['wav', 'mp3'],
}

async function handle(req) {
  if (req.method === 'POST' && (req.url === '/login' || req.url === '/login/claim'))
    return login.login(
      req.headers['x-account'],
      req.headers['x-session'],
      req.url === '/login/claim'
    )
  const match = /^\/jobs\/([a-f0-9]{64})(\/confirm)?$/.exec(req.url)
  if (!match || !login.account || req.headers['x-account'] !== login.account)
    return { phase: 'denied' }
  const base = path.join(root, match[1])
  const dir = base + (match[2] ? '-confirm' : '')
  if (fs.existsSync(dir)) return status(dir)
  if (req.method === 'GET') {
    if (!(await login.canSubmit())) return { phase: 'login_required' }
    return status(dir)
  }
  const length = Number(req.headers['content-length'])
  if (
    req.method !== 'POST' ||
    !Number.isSafeInteger(length) ||
    length <= 0 ||
    length > 256 * 1024 * 1024
  )
    return { phase: 'invalid' }
  const body = new Request('http://localhost/', {
    method: 'POST',
    headers: { 'content-type': req.headers['content-type'] },
    body: Readable.toWeb(req),
    duplex: 'half',
  })
  const form = await body.formData()
  const spec = form.get('spec')
  if (!spec || spec.size > 262144) return { phase: 'invalid' }
  const { prompt, files, resume } = JSON.parse(await spec.text())
  if (
    typeof prompt !== 'string' ||
    !prompt ||
    !Array.isArray(files) ||
    files.length > 24 ||
    !!resume !== !!match[2]
  )
    return { phase: 'invalid' }
  if (resume && (!/^\d{15,22}$/.test(resume) || status(base).id !== resume))
    return { phase: 'invalid' }
  const refs = new Map()
  const counts = new Map()
  for (const [i, name] of files.entries()) {
    const f = form.get('ref' + i)
    const part =
      typeof name === 'string' && /^参考(图|视频|音频)([1-9]\d?)\.([a-z0-9]+)$/.exec(name)
    if (!part || typeof f?.arrayBuffer !== 'function' || !f.size) return { phase: 'invalid' }
    const [, kind, number, ext] = part
    const next = (counts.get(kind) || 0) + 1
    if (Number(number) !== next || !extensions[kind].includes(ext)) return { phase: 'invalid' }
    counts.set(kind, next)
    refs.set(name, f)
  }
  if (!(await login.canSubmit())) return { phase: 'login_required' }
  // mkdir 是独占提交点。重复 POST、网络超时和进程重启均不重跑已接单的任务。
  try {
    fs.mkdirSync(dir)
  } catch (err) {
    if (err.code === 'EEXIST') return status(dir)
    throw err
  }
  running.add(dir)
  record(dir, { phase: 'running' })
  void generate(dir, prompt, refs, resume).catch(() => {
    running.delete(dir)
  })
  return { phase: 'running' }
}
const server = http.createServer(async (req, res) => {
  let reply
  try {
    reply = await handle(req)
  } catch {
    reply = { phase: 'unknown' }
  }
  res.setHeader('content-type', 'application/json')
  res.end(JSON.stringify(reply))
})
server.listen({ fd: 3 })
