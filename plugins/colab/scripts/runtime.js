function colabRuntimeConfig(ctx) {
  const cfg =
    ctx.platform_config && typeof ctx.platform_config === 'object' ? ctx.platform_config : {}
  return {
    gpu_accelerator: String(cfg.gpu_accelerator || 'G4').trim() || 'G4',
    gpu_fallback_accelerators: String(cfg.gpu_fallback_accelerators || '').trim(),
    precision: String(cfg.precision || 'bf16').trim() || 'bf16',
    text_encoder_repo:
      String(cfg.text_encoder_repo || '').trim() ||
      'huihui-ai/Huihui-Qwen3-VL-32B-Instruct-abliterated',
    image_model_repo: String(cfg.image_model_repo || '').trim() || 'MiniMaxAI/MiniMax-H3-Image',
    video_model_repo: String(cfg.video_model_repo || '').trim() || 'MiniMaxAI/MiniMax-H3',
    image_lora_repo: String(cfg.image_lora_repo || '').trim(),
    hf_token: String(cfg.hf_token || '').trim(),
    auto_start_on_request: String(cfg.auto_start_on_request || 'false') === 'true',
  }
}

function colabTargetAccelerators(cfg) {
  const primary = String(cfg.gpu_accelerator || 'G4')
    .trim()
    .toUpperCase()
  if (!COLAB_PAID_ACCELERATORS.includes(primary)) {
    throw new Error(
      'invalid_input: 仅支持付费 GPU 卡型（G4 / H100 / A100 / L4），当前配置 ' +
        primary +
        ' 不允许使用'
    )
  }
  const targets = [primary]
  for (const part of String(cfg.gpu_fallback_accelerators || '').split(',')) {
    const item = part.trim().toUpperCase()
    if (item && COLAB_PAID_ACCELERATORS.includes(item) && !targets.includes(item)) {
      targets.push(item)
    }
  }
  return targets
}

function colabBootWorker(runtime) {
  jupyterPutFile(runtime, 'mediagen_h3_worker.py', COLAB_H3_WORKER_PY, 'text')
  const launcher = [
    'import os, subprocess, sys',
    'base = "/content" if os.path.isdir("/content") else os.getcwd()',
    'pid_file = os.path.join(base, "mediagen_worker.pid")',
    'worker = os.path.join(base, "mediagen_h3_worker.py")',
    'log_path = os.path.join(base, "mediagen_worker.log")',
    'alive = False',
    'if os.path.isfile(pid_file):',
    '    try:',
    '        os.kill(int(open(pid_file).read().strip()), 0)',
    '        alive = True',
    '    except Exception:',
    '        alive = False',
    'if not alive:',
    '    log = open(log_path, "a", encoding="utf-8")',
    '    subprocess.Popen([sys.executable, "-u", worker], start_new_session=True, stdout=log, stderr=subprocess.STDOUT)',
    'print("WORKER_READY" if alive else "WORKER_SPAWNED")',
  ].join('\n')
  const exec = jupyterExecCode(runtime, launcher, 90000)
  if (!exec.ok) {
    throw new Error('temporary_unavailable: 启动 Colab 推理守护进程失败：' + exec.error)
  }
  return exec.stdout.trim()
}

function colabFindLiveAssignment(session, savedRuntime, allowedTargets) {
  const allowed = Array.isArray(allowedTargets) && allowedTargets.length ? allowedTargets : null
  const matchesTarget = (item) => {
    if (!item?.endpoint) return false
    if (!allowed) return true
    const acc = String(item.accelerator || '')
      .trim()
      .toUpperCase()
    return !acc || allowed.includes(acc)
  }
  const list = colabListAssignments(session).filter(matchesTarget)
  if (savedRuntime?.endpoint) {
    const matched = list.find((item) => item?.endpoint === savedRuntime.endpoint)
    if (matched) return matched
  }
  return list.find((item) => item?.endpoint) || null
}

function colabRuntimeFromAssignment(assignment, fallbackAccelerator) {
  const proxy = assignment?.runtimeProxyInfo || {}
  const ttl = Number(proxy.tokenExpiresInSeconds || 3600)
  return {
    running: true,
    state: 'running',
    endpoint: String(assignment.endpoint || ''),
    accelerator: String(assignment.accelerator || fallbackAccelerator || 'G4'),
    proxy_url: String(proxy.url || '').replace(/\/+$/, ''),
    proxy_token: String(proxy.token || ''),
    token_expires_at: Date.now() + ttl * 1000,
    updated_at: new Date().toISOString(),
  }
}

function colabReadWorkerState(runtime) {
  const file = jupyterGetFile(runtime, 'mediagen_state.json', 'text')
  if (!file?.content) return null
  try {
    return JSON.parse(file.content)
  } catch (_) {
    return null
  }
}

function colabReadWorkerDetail(runtime) {
  const state = colabReadWorkerState(runtime)
  if (!state) return 'Colab GPU 实例运行中'
  return String(state.detail || state.phase || 'Colab GPU 实例运行中')
}

function colabWorkerAlive(runtime) {
  const state = colabReadWorkerState(runtime)
  if (!state || state.phase === 'error' || typeof state.updated_at !== 'number') return false
  return Date.now() / 1000 - state.updated_at < 120
}

function colabStartRuntime(ctx) {
  const key = 'colab-runtime:' + ctx.profile_dir
  host.call('lock.acquire', { key })
  try {
    return colabStartRuntimeUnchecked(ctx)
  } finally {
    host.call('lock.release', { key })
  }
}

function colabStartRuntimeUnchecked(ctx) {
  const session = apiSessionRead(ctx)
  const cfg = colabRuntimeConfig(ctx)
  const targets = colabTargetAccelerators(cfg)
  const saved = jupyterReadRuntime(ctx)
  let assignment = colabFindLiveAssignment(session, saved, targets)
  let runtime
  if (assignment) {
    runtime =
      saved?.endpoint === assignment.endpoint && saved?.proxy_url
        ? {
            ...saved,
            running: true,
            state: 'running',
            accelerator: assignment.accelerator || saved.accelerator || targets[0],
          }
        : colabRuntimeFromAssignment(assignment, targets[0])
    if (!runtime.proxy_url || !runtime.proxy_token) {
      const refreshed = colabRefreshProxyToken(session, runtime.endpoint)
      runtime.proxy_url = String(refreshed.url || runtime.proxy_url).replace(/\/+$/, '')
      runtime.proxy_token = refreshed.token
      runtime.token_expires_at = Date.now() + Number(refreshed.tokenExpiresInSeconds || 3600) * 1000
    } else {
      runtime = jupyterRefreshIfNeeded(ctx, session, runtime)
    }
  } else {
    let lastUnavailableError = null
    for (const acc of targets) {
      try {
        assignment = colabAssignRuntime(session, acc)
        break
      } catch (err) {
        const msg = String(err?.message || err || '')
        if (msg.includes('temporary_unavailable')) {
          lastUnavailableError = msg
          continue
        }
        throw err
      }
    }
    if (!assignment) {
      throw new Error(
        'temporary_unavailable: Colab 当前暂无可用付费 GPU（已尝试 ' +
          targets.join(' / ') +
          '），等待下一轮自动抢占' +
          (lastUnavailableError ? '；最近返回：' + lastUnavailableError : '')
      )
    }
    runtime = colabRuntimeFromAssignment(assignment, targets[0])
  }
  jupyterSaveRuntime(ctx, runtime)
  colabBootWorker(runtime)
  const detail = colabReadWorkerDetail(runtime)
  runtime.detail = detail
  jupyterSaveRuntime(ctx, runtime)
  return {
    running: true,
    state: 'running',
    accelerator: runtime.accelerator,
    endpoint: runtime.endpoint,
    detail,
    updated_at: runtime.updated_at,
  }
}

function colabStopRuntime(ctx) {
  const key = 'colab-runtime:' + ctx.profile_dir
  host.call('lock.acquire', { key })
  try {
    const session = apiSessionRead(ctx)
    const cfg = colabRuntimeConfig(ctx)
    const targetLabel = colabTargetAccelerators(cfg).join(' / ')
    const saved = jupyterReadRuntime(ctx)
    const endpoints = new Set()
    if (saved?.endpoint) endpoints.add(saved.endpoint)
    for (const item of colabListAssignments(session)) {
      if (item?.endpoint) endpoints.add(item.endpoint)
    }
    for (const endpoint of endpoints) {
      colabUnassignRuntime(session, endpoint)
    }
    const stopped = {
      running: false,
      state: 'stopped',
      accelerator: targetLabel,
      endpoint: '',
      detail: endpoints.size ? 'Colab GPU 实例已释放' : 'Colab GPU 实例未运行',
      updated_at: new Date().toISOString(),
    }
    jupyterSaveRuntime(ctx, stopped)
    return stopped
  } finally {
    host.call('lock.release', { key })
  }
}

function colabStatusRuntime(ctx) {
  const session = apiSessionRead(ctx)
  const cfg = colabRuntimeConfig(ctx)
  const targets = colabTargetAccelerators(cfg)
  const targetLabel = targets.join(' / ')
  const saved = jupyterReadRuntime(ctx)
  const assignment = colabFindLiveAssignment(session, saved, targets)
  if (!assignment) {
    const stopped = {
      running: false,
      state: 'stopped',
      accelerator: targetLabel,
      endpoint: '',
      detail: 'Colab GPU 实例未启动',
      updated_at: new Date().toISOString(),
    }
    jupyterSaveRuntime(ctx, stopped)
    return stopped
  }
  let runtime =
    saved?.endpoint === assignment.endpoint && saved?.proxy_url
      ? { ...saved, running: true, state: 'running' }
      : colabRuntimeFromAssignment(assignment, cfg.gpu_accelerator)
  if (!runtime.proxy_url || !runtime.proxy_token) {
    const refreshed = colabRefreshProxyToken(session, runtime.endpoint)
    runtime.proxy_url = String(refreshed.url || runtime.proxy_url).replace(/\/+$/, '')
    runtime.proxy_token = refreshed.token
    runtime.token_expires_at = Date.now() + Number(refreshed.tokenExpiresInSeconds || 3600) * 1000
  } else {
    runtime = jupyterRefreshIfNeeded(ctx, session, runtime)
  }
  if (!runtime.last_keepalive_at || Date.now() - Number(runtime.last_keepalive_at) >= 60000) {
    try {
      colabSendKeepAlive(session, runtime.endpoint)
      runtime.last_keepalive_at = Date.now()
    } catch (_) {}
  }
  runtime.detail = colabReadWorkerDetail(runtime)
  runtime.updated_at = new Date().toISOString()
  jupyterSaveRuntime(ctx, runtime)
  return {
    running: true,
    state: 'running',
    accelerator: runtime.accelerator,
    endpoint: runtime.endpoint,
    detail: runtime.detail,
    updated_at: runtime.updated_at,
  }
}

function colabRequireActiveRuntime(ctx) {
  const key = 'colab-runtime:' + ctx.profile_dir
  host.call('lock.acquire', { key })
  try {
    const cfg = colabRuntimeConfig(ctx)
    const status = colabStatusRuntime(ctx)
    if (!status.running) {
      if (!cfg.auto_start_on_request) {
        throw new Error(
          'runtime_stopped: Google Colab 运行环境未开启，请先在账号管理中点击「开启实例」或配置每日定时开启'
        )
      }
      colabStartRuntimeUnchecked(ctx)
    } else {
      const runtime = jupyterReadRuntime(ctx)
      if (!colabWorkerAlive(runtime)) {
        colabBootWorker(runtime)
      }
    }
    const session = apiSessionRead(ctx)
    const runtime = jupyterRefreshIfNeeded(ctx, session, jupyterReadRuntime(ctx))
    return { session, runtime, cfg }
  } finally {
    host.call('lock.release', { key })
  }
}

function colabParseDimensions(size, aspectRatio, fallbackWidth, fallbackHeight) {
  const match = /^(\d+)x(\d+)$/.exec(String(size || '').trim())
  if (match) {
    return { width: Number(match[1]), height: Number(match[2]) }
  }
  const presets = {
    '1:1': { width: 1024, height: 1024 },
    '16:9': { width: 1280, height: 720 },
    '9:16': { width: 720, height: 1280 },
    '4:3': { width: 1152, height: 864 },
    '3:4': { width: 864, height: 1152 },
    '21:9': { width: 1344, height: 576 },
  }
  return (
    presets[String(aspectRatio || '').trim()] || { width: fallbackWidth, height: fallbackHeight }
  )
}

function colabUploadJobReferences(runtime, jobId, refLocals) {
  const refs = Array.isArray(refLocals) ? refLocals.slice(0, 16) : []
  const names = []
  for (let i = 0; i < refs.length; i++) {
    const encoded = host.call('file.read_base64', { path: refs[i] })
    const name = 'ref_' + i + '.png'
    jupyterPutFile(runtime, 'mediagen_jobs/' + jobId + '/' + name, encoded.base64, 'base64')
    names.push(name)
  }
  return names
}

function colabPollJob(ctx, session, runtime, jobId, timeoutMs = 3300000) {
  const deadline = Date.now() + timeoutMs
  let currentRuntime = runtime
  while (Date.now() < deadline) {
    currentRuntime = jupyterRefreshIfNeeded(ctx, session, currentRuntime)
    const statusFile = jupyterGetFile(
      currentRuntime,
      'mediagen_jobs/' + jobId + '/status.json',
      'text'
    )
    if (statusFile?.content) {
      const status = JSON.parse(statusFile.content)
      if (status.status === 'completed') return { status, runtime: currentRuntime }
      if (status.status === 'failed') {
        throw new Error('upstream_generation_failed: ' + (status.error || 'Colab 生成失败'))
      }
    }
    host.call('time.sleep', { milliseconds: 3000 })
  }
  throw new Error('generation_timeout: Colab 生成任务超时')
}
