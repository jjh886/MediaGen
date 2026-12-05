const COLAB_ORIGIN = 'https://colab.research.google.com'
const COLAB_PAID_ACCELERATORS = ['G4', 'H100', 'A100', 'L4']

function colabAuthUser(session) {
  const user = Number(session.auth.authuser || 0)
  return Number.isInteger(user) && user >= 0 && user <= 99 ? user : 0
}

function colabSapisidHeader(session, hostname, pathname) {
  const cookie = apiSessionCookies(session, hostname, pathname)
  const read = (name) =>
    session.cookies.find((c) => c.name === name && cookie.includes(c.name + '=' + c.value))?.value
  const primary = read('SAPISID') || read('__Secure-3PAPISID')
  if (!primary) throw new Error('LOGIN_EXPIRED: Google Colab 缺少有效 Google 登录 Cookie')
  const time = Math.floor(Date.now() / 1000)
  return [
    ['SAPISIDHASH', primary],
    ['SAPISID1PHASH', read('__Secure-1PAPISID')],
    ['SAPISID3PHASH', read('__Secure-3PAPISID')],
  ]
    .filter(([, secret]) => secret)
    .map(([scheme, secret]) => {
      const data = host.call('crypto.base64_encode_utf8', {
        text: time + ' ' + secret + ' ' + COLAB_ORIGIN,
      }).value
      const hash = host.call('crypto.digest_bytes', { algorithm: 'sha1', data_base64: data }).value
      const bytes = host.call('crypto.base64_decode_latin1', { text: hash }).value
      const hex = Array.from(bytes, (c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('')
      return scheme + ' ' + time + '_' + hex
    })
    .join(' ')
}

function colabHeaders(session, url, authorize = true) {
  const match = /^https:\/\/([^/?#]+)(\/[^?#]*)?/.exec(url)
  if (!match) throw new Error('invalid_input: Colab 请求地址无效')
  const cookie = apiSessionCookies(session, match[1], match[2] || '/')
  const headers = {
    accept: 'application/json, text/plain, */*',
    origin: COLAB_ORIGIN,
    referer: COLAB_ORIGIN + '/',
    'x-goog-authuser': String(colabAuthUser(session)),
    'x-same-domain': '1',
    ...(cookie ? { cookie } : {}),
  }
  if (authorize && match[1].endsWith('.google.com')) {
    headers.authorization = colabSapisidHeader(session, match[1], match[2] || '/')
  }
  return headers
}

function colabRequireOk(response, label) {
  const status = Number(response?.status || 0)
  const location = String(response?.final_url || response?.headers?.location || '')
  if (status === 401 || /accounts\.google\.com\/(?:ServiceLogin|v\d\/signin)/.test(location)) {
    throw new Error('LOGIN_EXPIRED: Google 登录已失效，请重新登录')
  }
  if (
    /google\.com\/sorry/.test(location) ||
    /<form[^>]+(?:captcha|challenge)/i.test(response?.body_text || '')
  ) {
    throw new Error('verification_required: Google 要求完成安全验证')
  }
  if (response?.ok) return response
  const category =
    status === 429
      ? 'rate_limit_exceeded'
      : status === 400
        ? 'invalid_input'
        : 'temporary_unavailable'
  const snippet = String(response?.body_text || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240)
  throw new Error(category + ': ' + label + ' HTTP ' + status + (snippet ? ' - ' + snippet : ''))
}

function colabRequest(session, url, options = {}) {
  const response = host.call('http.request', {
    url,
    method: 'GET',
    timeout_ms: 60000,
    retry: { max_attempts: 1 },
    include_final_url: true,
    ...options,
    headers: { ...colabHeaders(session, url, options.authorize !== false), ...options.headers },
  })
  const hostname = /^https:\/\/([^/]+)/.exec(url)?.[1]
  if (
    hostname &&
    (hostname === 'google.com' || hostname.endsWith('.google.com')) &&
    apiSessionUpdateCookies(session, response.headers, hostname, '/', 'google.com')
  ) {
    host.call('file.write_json', { path: session.auth_path, value: session })
  }
  return colabRequireOk(response, options.label || 'Colab API')
}

function colabCcuInfo(session) {
  const url = COLAB_ORIGIN + '/tun/m/ccu-info?authuser=' + colabAuthUser(session)
  const res = colabRequest(session, url, { label: '读取 Colab 算力信息' })
  const data = colabNormalizeCcu(colabStripXssi(res.body_text))
  if (!data) {
    throw new Error('AUTH_INCONCLUSIVE: Colab 返回的算力响应无效')
  }
  return data
}

function colabListAssignments(session) {
  const url = COLAB_ORIGIN + '/tun/m/assignments?authuser=' + colabAuthUser(session)
  const res = colabRequest(session, url, { label: '查询 Colab 实例列表' })
  const data = colabStripXssi(res.body_text)
  if (Array.isArray(data)) return data
  if (Array.isArray(data?.assignments)) return data.assignments
  return []
}

function colabAssignRuntime(session, accelerator) {
  const acc = String(accelerator || 'G4')
    .trim()
    .toUpperCase()
  if (!COLAB_PAID_ACCELERATORS.includes(acc)) {
    throw new Error('invalid_input: 仅支持付费 GPU 卡型（G4 / H100 / A100 / L4），禁止申请免费资源')
  }
  const nbh = host.call('crypto.random_base64url', { bytes: 33 }).value
  const query =
    'nbh=' +
    encodeURIComponent(nbh) +
    '&variant=GPU&accelerator=' +
    encodeURIComponent(acc) +
    (acc === 'A100' ? '&shape=hm' : '') +
    '&authuser=' +
    colabAuthUser(session)
  const url = COLAB_ORIGIN + '/tun/m/assign?' + query
  const getRes = colabRequest(session, url, { label: '申请 Colab GPU 令牌' })
  const initial = colabStripXssi(getRes.body_text)
  if (initial?.endpoint && initial?.runtimeProxyInfo?.url) {
    return initial
  }
  if (initial?.p === true) {
    throw new Error(
      'verification_required: Google Colab 要求完成安全验证（reCAPTCHA），请先在网页端打开 Colab 验证'
    )
  }
  const xsrf = String(initial?.token || '')
  if (!xsrf) {
    throw new Error('AUTH_INCONCLUSIVE: Colab 未返回分配令牌')
  }
  let postRes
  try {
    postRes = colabRequest(session, url, {
      method: 'POST',
      timeout_ms: 180000,
      body_format: 'text',
      body: '',
      headers: { 'x-goog-colab-token': xsrf, 'x-colab-tunnel': 'Google' },
      label: '分配 Colab GPU 实例',
    })
  } catch (err) {
    const msg = String(err?.message || err || '')
    if (msg.includes('HTTP 503') || msg.includes('HTTP 412')) {
      const list = colabListAssignments(session)
      const existing =
        list.find(
          (item) =>
            item?.endpoint &&
            String(item?.accelerator || '')
              .trim()
              .toUpperCase() === acc
        ) ||
        (msg.includes('HTTP 412')
          ? list.find((item) => {
              const foundAcc = String(item?.accelerator || '')
                .trim()
                .toUpperCase()
              return item?.endpoint && COLAB_PAID_ACCELERATORS.includes(foundAcc)
            })
          : null)
      if (existing) {
        if (existing.runtimeProxyInfo?.url) return existing
        const refreshed = colabRefreshProxyToken(session, existing.endpoint)
        return { ...existing, runtimeProxyInfo: refreshed }
      }
      if (msg.includes('HTTP 412')) {
        throw new Error(
          'temporary_unavailable: Colab 当前账号已达到同时运行实例上限（HTTP 412），请接管或释放现有实例'
        )
      }
      throw new Error(
        'temporary_unavailable: Colab 当前暂无可用 ' +
          acc +
          ' GPU 资源（HTTP 503, acc=' +
          String(initial?.acc || '') +
          ', variant=' +
          String(initial?.variant || '') +
          '）'
      )
    }
    throw err
  }
  const assigned = colabStripXssi(postRes.body_text)
  if (
    assigned?.outcome === 1 ||
    assigned?.outcome === 2 ||
    assigned?.outcome === 'OUTCOME_QUOTA_DENIED'
  ) {
    throw new Error('quota_exhausted: Colab 算力点数不足或当前账号无权申请该卡型')
  }
  if (assigned?.outcome === 5) {
    throw new Error('AUTH_EXPIRED: Colab 当前账号被限制分配运行时')
  }
  if (!assigned?.endpoint || !assigned?.runtimeProxyInfo?.url) {
    throw new Error('temporary_unavailable: Colab 暂未分配可用 GPU 实例，请稍后重试')
  }
  return assigned
}

function colabUnassignRuntime(session, endpoint) {
  const url =
    COLAB_ORIGIN +
    '/tun/m/unassign/' +
    encodeURIComponent(endpoint) +
    '?authuser=' +
    colabAuthUser(session)
  const getRes = colabRequest(session, url, { label: '申请释放 Colab 实例令牌' })
  const initial = colabStripXssi(getRes.body_text)
  const xsrf = String(initial?.token || '')
  if (!xsrf) return { unassigned: true }
  const postRes = colabRequest(session, url, {
    method: 'POST',
    headers: { 'x-goog-colab-token': xsrf },
    label: '释放 Colab GPU 实例',
  })
  return colabStripXssi(postRes.body_text) || { unassigned: true }
}

function colabRefreshProxyToken(session, endpoint) {
  const url =
    COLAB_ORIGIN +
    '/tun/m/runtime-proxy-token?endpoint=' +
    encodeURIComponent(endpoint) +
    '&port=8080&authuser=' +
    colabAuthUser(session)
  const res = colabRequest(session, url, { label: '刷新 Colab 代理令牌' })
  const info = colabStripXssi(res.body_text)
  if (!info?.token) {
    throw new Error('temporary_unavailable: 刷新 Colab 代理令牌失败')
  }
  return info
}

function colabSendKeepAlive(session, endpoint) {
  if (!endpoint) return
  const url =
    COLAB_ORIGIN +
    '/tun/m/' +
    encodeURIComponent(endpoint) +
    '/keep-alive/?authuser=' +
    colabAuthUser(session)
  colabRequest(session, url, {
    method: 'GET',
    timeout_ms: 30000,
    headers: { 'x-colab-tunnel': 'Google' },
    label: '发送 Colab 保活心跳',
  })
}

function colabPropagateDriveCredentials(session, endpoint) {
  if (!endpoint) return { ok: false, error: 'missing_endpoint' }
  try {
    const url =
      COLAB_ORIGIN +
      '/tun/m/credentials-propagation/' +
      encodeURIComponent(endpoint) +
      '?authtype=dfs_ephemeral&version=2&dryrun=false&propagate=true&record=false&authuser=' +
      colabAuthUser(session)
    const getRes = colabRequest(session, url, {
      method: 'GET',
      timeout_ms: 30000,
      headers: { 'x-colab-tunnel': 'Google' },
      label: '申请 Colab Drive 凭证传播令牌',
    })
    const initial = colabStripXssi(getRes.body_text)
    const xsrf = String(initial?.token || '')
    if (!xsrf) {
      return { ok: false, error: 'missing_xsrf_token' }
    }
    const postRes = colabRequest(session, url, {
      method: 'POST',
      timeout_ms: 30000,
      body_format: 'text',
      body: '',
      headers: { 'x-goog-colab-token': xsrf, 'x-colab-tunnel': 'Google' },
      label: '传播 Colab Drive 访问凭证',
    })
    const result = colabStripXssi(postRes.body_text) || {}
    return {
      ok: Boolean(result?.success),
      redirect_url: String(
        result?.unauthorized_redirect_uri || result?.unauthorizedRedirectUri || ''
      ),
    }
  } catch (err) {
    return { ok: false, error: String(err?.message || err || '') }
  }
}
