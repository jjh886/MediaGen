// 每个 systemd 实例拥有独立 HOME。只保存核对过的身份摘要，凭据由官方 CLI 自行保管。
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { execFile, spawn } = require('node:child_process')
const { createHash } = require('node:crypto')
const { createInterface } = require('node:readline')
const { promisify } = require('node:util')

const env = Object.fromEntries(
  ['HOME', 'PATH', 'LANG', 'LD_LIBRARY_PATH'].map((k) => [k, process.env[k]])
)
const binding = path.join(env.HOME, 'cli-account.sha256')
const valid = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)

async function identity(verify) {
  try {
    const result = await promisify(execFile)(
      'doubao',
      ['auth', 'status', ...(verify ? ['--verify'] : [])],
      {
        env,
        timeout: 10000,
        maxBuffer: 16384,
      }
    )
    const id = (result.stdout + '\n' + result.stderr).match(
      /用户\s*ID[：:]\s*(\d{1,24})(?=\s|$)/i
    )?.[1]
    return id ? createHash('sha256').update(id).digest('hex') : undefined
  } catch (err) {
    return /login_required:/.test(String(err.stdout) + String(err.stderr)) ? null : undefined
  }
}

function qr(line) {
  const file = line.match(/=(\/[^\r\n]+\.png)\s*$/)?.[1]
  if (!file) return
  try {
    const real = fs.realpathSync(file)
    if (![fs.realpathSync(env.HOME) + '/', '/tmp/'].some((p) => real.startsWith(p))) return
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.size > 46000) return
    const bytes = fs.readFileSync(file)
    if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return bytes.toString('base64')
  } catch {
    return
  }
}

module.exports = function cliLogin(busy) {
  const pooled = /^[1-9]\d?$/.test(process.env.DOUBAO_SLOT || '')
  let account = pooled
    ? fs.existsSync(binding)
      ? fs.readFileSync(binding, 'utf8').trim()
      : null
    : process.env.DOUBAO_ACCOUNT_HASH
  if (account !== null && !valid(account)) throw Error('invalid account binding')
  let pending
  let failed
  function bind(hash) {
    if (!account) {
      fs.writeFileSync(binding, hash, { flag: 'wx', mode: 0o600 })
      account = hash
    }
  }
  async function authorize(attempt) {
    const current = await identity(true)
    if (current === attempt.hash) {
      bind(current)
      return
    }
    if (current !== null) throw Error(current ? 'mismatch' : 'unavailable')
    const child = spawn('doubao', ['login', '--qr=png'], {
      env,
      timeout: 90000,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    for (const stream of [child.stdout, child.stderr]) {
      createInterface({ input: stream }).on('line', (line) => {
        const png = qr(line)
        if (png) {
          attempt.png = png
          attempt.started = Date.now()
        }
      })
    }
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', resolve)
    })
    attempt.png = undefined
    if (code !== 0) throw Error('expired')
    const actual = await identity(true)
    if (!actual) throw Error('unavailable')
    if (actual !== attempt.hash) {
      // 仅清理本次错扫码产生的新登录，既有账号和在途任务不退出。
      if (!busy()) await promisify(execFile)('doubao', ['logout'], { env, timeout: 10000 })
      throw Error('mismatch')
    }
    bind(actual)
  }
  function login(hash, session, claim) {
    if (!valid(hash) || !valid(session)) return { phase: 'denied' }
    if (account && account !== hash) return { phase: 'occupied' }
    if (pending) {
      if (pending.hash !== hash) return { phase: 'occupied' }
      if (pending.session !== session) return { phase: 'busy' }
      return {
        phase: 'waiting',
        png: Date.now() - pending.started < 60000 ? pending.png : undefined,
      }
    }
    if (failed?.session === session && failed.hash === hash && Date.now() < failed.until)
      return { phase: failed.phase }
    if (!account && !claim) return { phase: 'free' }
    if (busy()) return { phase: 'running' }
    if (verified === hash && Date.now() < verifiedUntil) return { phase: 'ready' }
    pending = { hash, session }
    authorize(pending)
      .then(() => {
        verified = hash
        verifiedUntil = Date.now() + 30000
        failed = undefined
      })
      .catch((error) => {
        failed = {
          hash,
          session,
          phase: ['mismatch', 'expired'].includes(error.message) ? error.message : 'unavailable',
          until: Date.now() + 6000,
        }
      })
      .finally(() => {
        pending = undefined
      })
    return { phase: 'waiting' }
  }
  let verified,
    verifiedUntil = 0
  return {
    login,
    get account() {
      return account
    },
    async canSubmit() {
      return !!account && !pending && (await identity(false)) === account && !pending
    },
  }
}
