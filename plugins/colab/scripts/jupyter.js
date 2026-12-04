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
  if (listRes.ok && Array.isArray(listRes.body) && listRes.body.length > 0) {
    return listRes.body[0].id
  }
  const createRes = jupyterRequest(runtime, '/api/kernels', {
    method: 'POST',
    timeout_ms: 60000,
    body: { name: 'python3' },
  })
  if (!createRes.ok || !createRes.body?.id) {
    throw new Error('temporary_unavailable: 启动 Colab Python 内核失败 HTTP ' + createRes.status)
  }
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
  const kernelId = jupyterEnsureKernel(runtime)
  jupyterWaitKernelReady(runtime, kernelId)
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      return jupyterExecCodeOnce(runtime, kernelId, code, timeoutMs)
    } catch (err) {
      if (attempt < 2) {
        host.call('time.sleep', { milliseconds: 1500 })
        continue
      }
      throw err
    }
  }
}
