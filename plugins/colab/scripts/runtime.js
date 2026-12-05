function colabRuntimeConfig(ctx) {
  const cfg =
    ctx.platform_config && typeof ctx.platform_config === 'object' ? ctx.platform_config : {}
  return {
    gpu_accelerator: String(cfg.gpu_accelerator || 'G4').trim() || 'G4',
    gpu_fallback_accelerators: String(cfg.gpu_fallback_accelerators || '').trim(),
    adopt_existing_runtime: String(cfg.adopt_existing_runtime || 'true') !== 'false',
    weight_cache_mode: String(cfg.weight_cache_mode || 'auto').trim() || 'auto',
    drive_cache_dir:
      String(cfg.drive_cache_dir || '/content/drive/MyDrive/MediaGen/hf_cache').trim() ||
      '/content/drive/MyDrive/MediaGen/hf_cache',
    drive_stage_to_local: String(cfg.drive_stage_to_local || 'true') !== 'false',
    prewarm_on_start: String(cfg.prewarm_on_start || 'image').trim() || 'image',
    precision: String(cfg.precision || 'bf16').trim() || 'bf16',
    text_encoder_repo:
      String(cfg.text_encoder_repo || '').trim() ||
      'huihui-ai/Huihui-Qwen3-VL-32B-Instruct-abliterated',
    image_model_repo: String(cfg.image_model_repo || '').trim() || 'MiniMaxAI/MiniMax-H3-Image',
    video_model_repo: String(cfg.video_model_repo || '').trim() || 'MiniMaxAI/MiniMax-H3',
    image_lora_repo: String(cfg.image_lora_repo || '').trim(),
    video_lora_repo: String(cfg.video_lora_repo || '').trim(),
    video_lora_scale: (() => {
      const raw = Number.parseFloat(String(cfg.video_lora_scale ?? '1.0').trim())
      if (!Number.isFinite(raw) || raw <= 0) return 1.0
      return Math.min(3.0, Math.max(0.05, Math.round(raw * 1000) / 1000))
    })(),
    video_inference_steps: (() => {
      const raw = Number.parseInt(String(cfg.video_inference_steps ?? '').trim(), 10)
      return Number.isFinite(raw) && raw >= 1 && raw <= 100 ? raw : 0
    })(),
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

function colabIsCompatibleGpuAssignment(item) {
  const acc = String(item?.accelerator || '')
    .trim()
    .toUpperCase()
  return Boolean(acc && COLAB_PAID_ACCELERATORS.includes(acc))
}

function colabFindLiveAssignment(
  session,
  savedRuntime,
  allowedTargets,
  adoptAny = true,
  requireGpu = true
) {
  const raw = colabListAssignments(session).filter((item) => item?.endpoint)
  const all = requireGpu ? raw.filter(colabIsCompatibleGpuAssignment) : raw
  const allowed = (Array.isArray(allowedTargets) ? allowedTargets : [])
    .map((item) =>
      String(item || '')
        .trim()
        .toUpperCase()
    )
    .filter(Boolean)
  const normAcc = (item) =>
    String(item?.accelerator || '')
      .trim()
      .toUpperCase()
  const list =
    !adoptAny && allowed.length
      ? all.filter((item) => {
          const acc = normAcc(item)
          return !acc || allowed.includes(acc)
        })
      : all
  if (savedRuntime?.endpoint) {
    const matched = list.find((item) => item.endpoint === savedRuntime.endpoint)
    if (matched) return matched
  }
  for (const acc of allowed) {
    const matched = list.find((item) => normAcc(item) === acc)
    if (matched) return matched
  }
  for (const paid of COLAB_PAID_ACCELERATORS) {
    const matched = list.find((item) => normAcc(item) === paid)
    if (matched) return matched
  }
  return list[0] || null
}

function colabKeepAliveTick(ctx, session, runtime, force = false) {
  const key = 'colab-ka:' + String(ctx?.profile_dir || 'default')
  host.call('lock.acquire', { key })
  try {
    const saved = jupyterReadRuntime(ctx)
    const base =
      saved?.endpoint && runtime?.endpoint && saved.endpoint === runtime.endpoint
        ? { ...runtime, ...saved }
        : runtime
    let updated = jupyterRefreshIfNeeded(ctx, session, base)
    let changed =
      updated.proxy_url !== base?.proxy_url || updated.token_expires_at !== base?.token_expires_at
    const now = Date.now()
    if (force || !updated.last_keepalive_at || now - Number(updated.last_keepalive_at) >= 60000) {
      try {
        colabSendKeepAlive(session, updated.endpoint)
        updated.last_keepalive_at = Date.now()
        changed = true
      } catch (_) {}
    }
    if (
      force ||
      !updated.last_kernel_ping_at ||
      now - Number(updated.last_kernel_ping_at) >= 300000
    ) {
      if (jupyterPingKernelActivity(updated)) {
        updated.last_kernel_ping_at = Date.now()
        changed = true
      }
    }
    if (changed && saved?.endpoint === updated.endpoint) {
      jupyterSaveRuntime(ctx, updated)
    }
    return updated
  } finally {
    host.call('lock.release', { key })
  }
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

function colabReadWorkerDetail(runtime, fallbackDetail) {
  const state = colabReadWorkerState(runtime)
  if (!state) return fallbackDetail || 'Colab GPU 实例运行中'
  return String(state.detail || state.phase || fallbackDetail || 'Colab GPU 实例运行中')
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
  let assignment = colabFindLiveAssignment(session, saved, targets, cfg.adopt_existing_runtime)
  let runtime
  let adopted = false
  if (assignment) {
    adopted = saved?.endpoint !== assignment.endpoint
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
  runtime.adopted = adopted
  jupyterSaveRuntime(ctx, runtime)
  colabInjectWorkerAndConfig(session, runtime, cfg)
  runtime = colabKeepAliveTick(ctx, session, runtime, true)
  const detail = colabReadWorkerDetail(runtime)
  runtime.detail = adopted ? '已接管已有实例 · ' + detail : detail
  jupyterSaveRuntime(ctx, runtime)
  return {
    running: true,
    state: 'running',
    accelerator: runtime.accelerator,
    endpoint: runtime.endpoint,
    adopted,
    detail: runtime.detail,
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
      if (item?.endpoint && colabIsCompatibleGpuAssignment(item)) endpoints.add(item.endpoint)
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
  const assignment = colabFindLiveAssignment(
    session,
    saved,
    targets,
    cfg.adopt_existing_runtime,
    true
  )
  if (!assignment) {
    const incompatible = colabListAssignments(session)
      .filter((item) => item?.endpoint && !colabIsCompatibleGpuAssignment(item))
      .map(
        (item) =>
          String(item?.accelerator || 'NONE')
            .trim()
            .toUpperCase() || 'NONE'
      )
    const uniqueIncompat = [...new Set(incompatible)]
    const stopped = {
      running: false,
      state: 'stopped',
      accelerator: targetLabel,
      endpoint: '',
      detail: uniqueIncompat.length
        ? '检测到不兼容实例（' +
          uniqueIncompat.join('/') +
          ' 显存不足，已自动忽略），请切换到 G4/H100/A100 付费 GPU 或点击开启实例抢占付费卡'
        : 'Colab GPU 实例未启动',
      updated_at: new Date().toISOString(),
    }
    jupyterSaveRuntime(ctx, stopped)
    return stopped
  }
  let runtime =
    saved?.endpoint === assignment.endpoint && saved?.proxy_url
      ? {
          ...saved,
          running: true,
          state: 'running',
          accelerator: assignment.accelerator || saved.accelerator || cfg.gpu_accelerator,
        }
      : colabRuntimeFromAssignment(assignment, cfg.gpu_accelerator)
  if (!runtime.proxy_url || !runtime.proxy_token) {
    const refreshed = colabRefreshProxyToken(session, runtime.endpoint)
    runtime.proxy_url = String(refreshed.url || runtime.proxy_url).replace(/\/+$/, '')
    runtime.proxy_token = refreshed.token
    runtime.token_expires_at = Date.now() + Number(refreshed.tokenExpiresInSeconds || 3600) * 1000
  }
  runtime = colabKeepAliveTick(ctx, session, runtime, false)
  const fallbackDetail =
    '已发现运行中 Colab 实例（' +
    runtime.accelerator +
    '），点击开启或发起请求将自动注入配置与 Worker'
  runtime.detail = colabReadWorkerDetail(runtime, fallbackDetail)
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
      const session = apiSessionRead(ctx)
      let runtime = jupyterRefreshIfNeeded(ctx, session, jupyterReadRuntime(ctx))
      const expectedSig = colabConfigFingerprint(cfg)
      if (!colabWorkerAlive(runtime) || runtime.injected_config_sig !== expectedSig) {
        colabInjectWorkerAndConfig(session, runtime, cfg)
        jupyterSaveRuntime(ctx, runtime)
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
  let lastLivenessCheckAt = Date.now()
  let consecutiveReadErrors = 0
  while (Date.now() < deadline) {
    currentRuntime = colabKeepAliveTick(ctx, session, currentRuntime, false)
    let statusFile = null
    try {
      statusFile = jupyterGetFile(currentRuntime, 'mediagen_jobs/' + jobId + '/status.json', 'text')
      consecutiveReadErrors = 0
    } catch (err) {
      consecutiveReadErrors++
      if (consecutiveReadErrors >= 3) {
        if (!colabFindLiveAssignment(session, currentRuntime, null, true, true)) {
          throw new Error('runtime_stopped: Google Colab 实例已断开或被回收，请重新开启实例后重试')
        }
        throw err
      }
      host.call('time.sleep', { milliseconds: 3000 })
      continue
    }
    if (statusFile?.content) {
      const status = JSON.parse(statusFile.content)
      if (status.status === 'completed') return { status, runtime: currentRuntime }
      if (status.status === 'failed') {
        throw new Error('upstream_generation_failed: ' + (status.error || 'Colab 生成失败'))
      }
    } else if (Date.now() - lastLivenessCheckAt >= 30000) {
      lastLivenessCheckAt = Date.now()
      if (!colabFindLiveAssignment(session, currentRuntime, null, true, true)) {
        throw new Error('runtime_stopped: Google Colab 实例已断开或被回收，请重新开启实例后重试')
      }
    }
    host.call('time.sleep', { milliseconds: 1500 })
  }
  throw new Error('generation_timeout: Colab 生成任务超时')
}
