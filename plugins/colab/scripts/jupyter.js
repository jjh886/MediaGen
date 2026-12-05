function jupyterRuntimePath(ctx) {
  return ctx.profile_dir + '/runtime.json'
}

function jupyterReadRuntime(ctx) {
  const res = host.tryCall('file.read_json', { path: jupyterRuntimePath(ctx) })
  return res.success && res.data && typeof res.data === 'object' ? res.data : null
}

function jupyterSaveRuntime(ctx, runtime) {
  host.call('file.write_json', { path: jupyterRuntimePath(ctx), value: runtime })
  return runtime
}

function jupyterRefreshIfNeeded(ctx, session, runtime) {
  if (!runtime?.endpoint || !runtime?.proxy_url) return runtime
  if (runtime.token_expires_at && Date.now() < runtime.token_expires_at - 120000) {
    return runtime
  }
  const key = 'colab-token:' + ctx.profile_dir
  host.call('lock.acquire', { key })
  try {
    const latest = jupyterReadRuntime(ctx) || runtime
    if (latest.token_expires_at && Date.now() < latest.token_expires_at - 120000) {
      return latest
    }
    const info = colabRefreshProxyToken(session, latest.endpoint)
    const ttl = Number(info.tokenExpiresInSeconds || 3600)
    const updated = {
      ...latest,
      proxy_url: String(info.url || latest.proxy_url).replace(/\/+$/, ''),
      proxy_token: info.token,
      token_expires_at: Date.now() + ttl * 1000,
      updated_at: new Date().toISOString(),
    }
    return jupyterSaveRuntime(ctx, updated)
  } finally {
    host.call('lock.release', { key })
  }
}

function jupyterHeaders(runtime, extra = {}) {
  return {
    accept: 'application/json',
    'x-colab-runtime-proxy-token': String(runtime.proxy_token || ''),
    'x-colab-client-agent': 'vscode',
    ...extra,
  }
}

function jupyterRequest(runtime, path, options = {}) {
  const base = String(runtime.proxy_url || '').replace(/\/+$/, '')
  if (!base) throw new Error('runtime_stopped: Colab 运行环境地址缺失')
  return host.call('http.request', {
    url: base + path,
    method: 'GET',
    timeout_ms: 60000,
    retry: { max_attempts: 1 },
    ...options,
    headers: jupyterHeaders(runtime, options.headers || {}),
  })
}

function jupyterContentPrefix(runtime) {
  if (typeof runtime.content_prefix === 'string') return runtime.content_prefix
  const res = jupyterRequest(runtime, '/api/contents/content?content=0')
  const prefix = res.status === 200 ? 'content/' : ''
  runtime.content_prefix = prefix
  return prefix
}

function jupyterEncodePath(relPath) {
  return String(relPath || '')
    .split('/')
    .filter(Boolean)
    .map(encodeURIComponent)
    .join('/')
}

function jupyterEnsureDir(runtime, relDir) {
  const prefix = jupyterContentPrefix(runtime)
  const parts = String(relDir || '')
    .split('/')
    .filter(Boolean)
  let current = prefix.replace(/\/$/, '')
  for (const part of parts) {
    current = current ? current + '/' + part : part
    const check = jupyterRequest(
      runtime,
      '/api/contents/' + jupyterEncodePath(current) + '?content=0'
    )
    if (check.status === 200) continue
    const putRes = jupyterRequest(runtime, '/api/contents/' + jupyterEncodePath(current), {
      method: 'PUT',
      body: { type: 'directory' },
    })
    if (!putRes.ok && putRes.status !== 200 && putRes.status !== 201 && putRes.status !== 409) {
      throw new Error('temporary_unavailable: 创建 Colab 工作目录失败 HTTP ' + putRes.status)
    }
  }
}

function jupyterPutFile(runtime, relPath, content, format = 'text') {
  const prefix = jupyterContentPrefix(runtime)
  const clean = String(relPath || '').replace(/^\/+/, '')
  const segments = clean.split('/').filter(Boolean)
  if (segments.length > 1) {
    jupyterEnsureDir(runtime, segments.slice(0, -1).join('/'))
  }
  const fullPath = prefix + clean
  const res = jupyterRequest(runtime, '/api/contents/' + jupyterEncodePath(fullPath), {
    method: 'PUT',
    timeout_ms: 120000,
    body: {
      type: 'file',
      format,
      content,
    },
  })
  if (!res.ok) {
    throw new Error('temporary_unavailable: 上传文件到 Colab 失败 HTTP ' + res.status)
  }
  return res.body
}

function jupyterGetFile(runtime, relPath, format = 'text') {
  const prefix = jupyterContentPrefix(runtime)
  const fullPath = prefix + String(relPath || '').replace(/^\/+/, '')
  const res = jupyterRequest(
    runtime,
    '/api/contents/' +
      jupyterEncodePath(fullPath) +
      '?content=1&format=' +
      encodeURIComponent(format),
    { timeout_ms: 180000 }
  )
  if (res.status === 404) return null
  if (!res.ok) {
    throw new Error('temporary_unavailable: 读取 Colab 文件失败 HTTP ' + res.status)
  }
  return res.body
}

function jupyterDeletePath(runtime, relPath) {
  const prefix = jupyterContentPrefix(runtime)
  const fullPath = prefix + String(relPath || '').replace(/^\/+/, '')
  return jupyterRequest(runtime, '/api/contents/' + jupyterEncodePath(fullPath), {
    method: 'DELETE',
  })
}

function jupyterEnsureKernel(runtime) {
  const listRes = jupyterRequest(runtime, '/api/kernels')
  const kernels = listRes.ok && Array.isArray(listRes.body) ? listRes.body : []
  if (runtime.worker_kernel_id) {
    const existing = kernels.find(
      (k) => k?.id === runtime.worker_kernel_id && String(k?.execution_state || '') !== 'dead'
    )
    if (existing) return existing.id
  }
  const idleUnattached = kernels.find(
    (k) => k?.id && String(k?.execution_state || '') === 'idle' && Number(k?.connections || 0) === 0
  )
  if (idleUnattached) {
    runtime.worker_kernel_id = idleUnattached.id
    return idleUnattached.id
  }
  const createRes = jupyterRequest(runtime, '/api/kernels', {
    method: 'POST',
    timeout_ms: 60000,
    body: { name: 'python3' },
  })
  if (!createRes.ok || !createRes.body?.id) {
    throw new Error('temporary_unavailable: 启动 Colab Python 内核失败 HTTP ' + createRes.status)
  }
  runtime.worker_kernel_id = createRes.body.id
  return createRes.body.id
}

function jupyterWaitKernelReady(runtime, kernelId, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const res = jupyterRequest(runtime, '/api/kernels/' + encodeURIComponent(kernelId))
    const state = String(res?.body?.execution_state || '')
    if (res.ok && state && state !== 'starting') {
      return state
    }
    host.call('time.sleep', { milliseconds: 500 })
  }
  return ''
}

function jupyterExecCodeOnce(runtime, kernelId, code, timeoutMs) {
  const base = String(runtime.proxy_url || '')
    .replace(/^https:/, 'wss:')
    .replace(/\/+$/, '')
  const sessionId = host.call('crypto.random_uuid').value
  const wsUrl =
    base +
    '/api/kernels/' +
    encodeURIComponent(kernelId) +
    '/channels?session_id=' +
    encodeURIComponent(sessionId)
  const opened = host.call('http.websocket_open', {
    url: wsUrl,
    headers: {
      'x-colab-runtime-proxy-token': String(runtime.proxy_token || ''),
      'x-colab-client-agent': 'vscode',
      origin: COLAB_ORIGIN,
    },
  })
  const connectionId = opened.connection_id
  const msgId = host.call('crypto.random_uuid').value
  const payload = {
    header: {
      msg_id: msgId,
      username: 'mediagen',
      session: sessionId,
      date: new Date().toISOString(),
      msg_type: 'execute_request',
      version: '5.3',
    },
    parent_header: {},
    metadata: {},
    content: {
      code,
      silent: false,
      store_history: false,
      user_expressions: {},
      allow_stdin: false,
      stop_on_error: true,
    },
    buffers: [],
    channel: 'shell',
  }
  try {
    host.call('http.websocket_send', { connection_id: connectionId, text: JSON.stringify(payload) })
    const deadline = Date.now() + timeoutMs
    let stdout = ''
    let stderr = ''
    let errorMessage = ''
    while (Date.now() < deadline) {
      const msg = host.call('http.websocket_receive', {
        connection_id: connectionId,
        timeout_ms: Math.min(15000, Math.max(100, deadline - Date.now())),
      })
      if (msg.closed) break
      if (msg.timeout || !msg.text) continue
      let frame
      try {
        frame = JSON.parse(msg.text)
      } catch (_) {
        continue
      }
      if (frame?.parent_header?.msg_id !== msgId) continue
      if (frame.msg_type === 'stream') {
        if (frame.content?.name === 'stderr') stderr += frame.content?.text || ''
        else stdout += frame.content?.text || ''
      } else if (frame.msg_type === 'error') {
        errorMessage = (frame.content?.ename || 'Error') + ': ' + (frame.content?.evalue || '')
      } else if (frame.msg_type === 'execute_reply') {
        if (frame.content?.status === 'error' && !errorMessage) {
          errorMessage = (frame.content?.ename || 'Error') + ': ' + (frame.content?.evalue || '')
        }
        return { ok: !errorMessage, stdout, stderr, error: errorMessage }
      }
    }
    throw new Error('generation_timeout: Colab 内核执行超时')
  } finally {
    host.tryCall('http.websocket_close', { connection_id: connectionId })
  }
}

function jupyterExecCode(runtime, code, timeoutMs = 90000) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const kernelId = jupyterEnsureKernel(runtime)
      jupyterWaitKernelReady(runtime, kernelId)
      return jupyterExecCodeOnce(runtime, kernelId, code, timeoutMs)
    } catch (err) {
      if (attempt < 2) {
        runtime.worker_kernel_id = ''
        host.call('time.sleep', { milliseconds: 1500 })
        continue
      }
      throw err
    }
  }
}

function jupyterPingKernelActivity(runtime) {
  try {
    const res = jupyterExecCode(runtime, 'pass', 20000)
    return Boolean(res?.ok)
  } catch (_) {
    return false
  }
}

function colabBuildInjectedConfig(cfg) {
  return {
    precision: cfg.precision,
    text_encoder_repo: cfg.text_encoder_repo,
    image_model_repo: cfg.image_model_repo,
    video_model_repo: cfg.video_model_repo,
    image_lora_repo: cfg.image_lora_repo,
    video_lora_repo: cfg.video_lora_repo,
    video_lora_scale: cfg.video_lora_scale,
    video_inference_steps: cfg.video_inference_steps,
    hf_token: cfg.hf_token,
    weight_cache_mode: cfg.weight_cache_mode,
    drive_cache_dir: cfg.drive_cache_dir,
    drive_stage_to_local: cfg.drive_stage_to_local,
    prewarm_on_start: cfg.prewarm_on_start,
    worker_version: COLAB_WORKER_VERSION,
    updated_at: new Date().toISOString(),
  }
}

function colabConfigFingerprint(cfg) {
  const raw = JSON.stringify([
    cfg.precision,
    cfg.text_encoder_repo,
    cfg.image_model_repo,
    cfg.video_model_repo,
    cfg.image_lora_repo,
    cfg.video_lora_repo,
    cfg.video_lora_scale,
    cfg.video_inference_steps,
    cfg.hf_token,
    cfg.weight_cache_mode,
    cfg.drive_cache_dir,
    cfg.drive_stage_to_local,
    cfg.prewarm_on_start,
    COLAB_WORKER_VERSION,
  ])
  const encoded = host.call('crypto.base64_encode_utf8', { text: raw }).value
  return host.call('crypto.digest_bytes', { algorithm: 'sha1', data_base64: encoded }).value
}

function colabDriveMounted(runtime) {
  try {
    const prefix = jupyterContentPrefix(runtime)
    const check = jupyterRequest(
      runtime,
      '/api/contents/' + jupyterEncodePath(prefix + 'drive/MyDrive') + '?content=0'
    )
    return check.status === 200
  } catch (_) {
    return false
  }
}

function colabInjectWorkerAndConfig(session, runtime, cfg) {
  jupyterPutFile(
    runtime,
    'mediagen_config.json',
    JSON.stringify(colabBuildInjectedConfig(cfg), null, 2),
    'text'
  )
  runtime.injected_config_sig = colabConfigFingerprint(cfg)

  const state = colabReadWorkerState(runtime)
  const alive = colabWorkerAlive(runtime)
  const sameVersion = Boolean(state && state.worker_version === COLAB_WORKER_VERSION)
  const busy = Boolean(state && state.active_job)

  let shouldMountDrive = false
  const wantsDriveMount =
    (cfg.weight_cache_mode === 'drive' || cfg.weight_cache_mode === 'auto') &&
    String(cfg.drive_cache_dir || '/content/drive/MyDrive/MediaGen/hf_cache').startsWith(
      '/content/drive'
    )
  if (wantsDriveMount && !(alive && busy) && !colabDriveMounted(runtime)) {
    const prop = colabPropagateDriveCredentials(session, runtime.endpoint)
    shouldMountDrive = Boolean(prop?.ok)
  }

  if (alive && sameVersion && !shouldMountDrive) {
    return 'WORKER_CONFIG_SYNCED'
  }

  jupyterPutFile(runtime, 'mediagen_h3_worker.py', COLAB_H3_WORKER_PY, 'text')
  if (alive && !sameVersion && busy && !shouldMountDrive) {
    return 'WORKER_UPDATE_DEFERRED'
  }

  const restartIfOld = alive && !sameVersion && !busy
  const launcher = [
    'import os, signal, subprocess, sys, time',
    'base = "/content" if os.path.isdir("/content") else os.getcwd()',
    'pid_file = os.path.join(base, "mediagen_worker.pid")',
    'worker = os.path.join(base, "mediagen_h3_worker.py")',
    'log_path = os.path.join(base, "mediagen_worker.log")',
    ...(shouldMountDrive
      ? [
          'if not os.path.isdir("/content/drive/MyDrive"):',
          '    try:',
          '        from google.colab import drive',
          '        drive.mount("/content/drive", force_remount=False)',
          '    except Exception as _drive_err:',
          '        print("DRIVE_MOUNT_WARN:", _drive_err)',
        ]
      : []),
    'alive = False',
    'old_pid = None',
    'if os.path.isfile(pid_file):',
    '    try:',
    '        old_pid = int(open(pid_file).read().strip())',
    '        os.kill(old_pid, 0)',
    '        alive = True',
    '    except Exception:',
    '        alive = False',
    ...(restartIfOld
      ? [
          'restarted = False',
          'if alive and old_pid:',
          '    try:',
          '        os.kill(old_pid, signal.SIGTERM)',
          '        restarted = True',
          '        for _ in range(15):',
          '            time.sleep(0.2)',
          '            try:',
          '                os.kill(old_pid, 0)',
          '            except Exception:',
          '                alive = False',
          '                break',
          '    except Exception:',
          '        alive = False',
        ]
      : ['restarted = False']),
    'if not alive:',
    '    log = open(log_path, "a", encoding="utf-8")',
    '    subprocess.Popen([sys.executable, "-u", worker], start_new_session=True, stdout=log, stderr=subprocess.STDOUT)',
    'print("WORKER_RESTARTED" if restarted else ("WORKER_READY" if alive else "WORKER_SPAWNED"))',
  ].join('\n')
  const exec = jupyterExecCode(runtime, launcher, 90000)
  if (!exec.ok) {
    throw new Error('temporary_unavailable: 启动 Colab 推理守护进程失败：' + exec.error)
  }
  return exec.stdout.trim()
}
