const AUTH_URL = 'https://auth.openai.com/oauth/authorize'
const CALLBACK_PORT = 1455
// 五分钟仅用于等待用户授权。外层流程另留浏览器启动、换取令牌、验证及清理时间。
const CALLBACK_WAIT_MS = 5 * 60 * 1000

function main(ctx) {
  let server = null
  try {
    const state = randomToken(32)
    server = startCallbackServer(state)
    const flow = prepareLogin(ctx, server, state)
    const callback = waitForOAuthCallback(server.server_id, state, ctx.profile_dir)
    const token = exchangeToken(callback.code, server.redirect_uri, flow.codeVerifier, ctx)
    return saveAccount(ctx, token)
  } finally {
    safeCall('browser.close', { profile_dir: ctx.profile_dir, force: true })
    if (server && server.server_id) {
      safeCall('callback_server.stop', { server_id: server.server_id })
    }
  }
}

function prepareLogin(ctx, server, state) {
  const codeVerifier = randomToken(64)
  const codeChallenge = host.call('crypto.sha256_base64url', { text: codeVerifier }).value
  host.call('browser.open_login', {
    url: buildLoginUrl(server.redirect_uri, codeChallenge, state),
    profile_dir: ctx.profile_dir,
    browser_os: ctx.browser_os,
    browser_version: ctx.browser_version,
    window_title: 'Codex 登录',
    force_restart: true,
  })
  return { codeVerifier, state, server }
}

function startCallbackServer(expectedState) {
  return host.call('callback_server.start', {
    port: CALLBACK_PORT,
    path: '/auth/callback',
    redirect_host: 'localhost',
    expected_state: expectedState,
  })
}

function buildLoginUrl(redirectUri, codeChallenge, state) {
  return (
    AUTH_URL +
    '?' +
    queryString({
      response_type: 'code',
      client_id: CODEX_CLIENT_ID,
      redirect_uri: redirectUri,
      scope: 'openid profile email offline_access',
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      id_token_add_organizations: true,
      codex_cli_simplified_flow: true,
      state,
    })
  )
}

function waitForOAuthCallback(serverId, expectedState, profileDir) {
  const deadline = Date.now() + CALLBACK_WAIT_MS
  while (true) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new Error('CALLBACK_TIMEOUT: 等待登录授权超时')
    const request = host.call('callback_server.wait_request', {
      server_id: serverId,
      profile_dir: profileDir,
      timeout_ms: Math.min(remaining, CALLBACK_WAIT_MS),
    })
    if (request.query.state !== expectedState) {
      host.call('callback_server.respond', {
        server_id: serverId,
        request_id: request.request_id,
        status: 400,
        body: htmlPage('登录校验失败，请回到应用重新开始。'),
      })
      continue
    }
    if (request.query.error) {
      const message = request.query.error_description || request.query.error
      host.call('callback_server.respond', {
        server_id: serverId,
        request_id: request.request_id,
        status: 400,
        body: htmlPage('登录失败：' + escapeHtml(message)),
      })
      throw new Error(message)
    }
    if (request.query.code) {
      host.call('callback_server.respond', {
        server_id: serverId,
        request_id: request.request_id,
        status: 200,
        body: htmlPage('登录已完成，可以关闭这个窗口。'),
      })
      return { code: request.query.code }
    }
    host.call('callback_server.respond', {
      server_id: serverId,
      request_id: request.request_id,
      status: 400,
      body: htmlPage('登录回调缺少授权码，请重新登录。'),
    })
  }
}

function exchangeToken(code, redirectUri, codeVerifier, ctx) {
  const response = host.call('http.request', {
    method: 'POST',
    url: CODEX_TOKEN_URL,
    proxy: 'system',
    body_format: 'form',
    headers: codexAuthHeaders(ctx),
    retry: { max_attempts: 1 },
    body: {
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: CODEX_CLIENT_ID,
      code_verifier: codeVerifier,
    },
    timeout_ms: 30000,
  })
  if (response.ok !== true || !response.body?.access_token) {
    throw new Error('Codex 授权交换失败（HTTP ' + response.status + '），请重新登录。')
  }
  return response.body
}

function saveAccount(ctx, token) {
  const auth = codexBuildAuthFile(token, {})
  const health = codexHealthFromHttpResult(codexFetchAccountProfile(auth, ctx), auth)
  if (health.status !== 'available')
    throw new Error(
      (health.status === 'login_expired' ? 'LOGIN_EXPIRED: ' : 'AUTH_INCONCLUSIVE: ') +
        'Codex 授权后实际接口验证失败'
    )
  host.call('file.write_json', { path: ctx.profile_dir + '/auth.json', value: auth })
  const claims = codexDecodeJwtPayload(codexAccessToken(auth))
  const tier = claims?.['https://api.openai.com/auth']?.chatgpt_plan_type || ''
  return { loggedIn: true, account: { ...health.account, account_id: codexAccountId(auth), tier } }
}

function randomToken(bytes) {
  return host.call('crypto.random_base64url', { bytes }).value
}

function queryString(values) {
  const parts = []
  for (const key of Object.keys(values)) {
    if (values[key] === undefined || values[key] === null || values[key] === '') continue
    parts.push(encodeURIComponent(key) + '=' + encodeURIComponent(String(values[key])))
  }
  return parts.join('&')
}

function safeCall(action, params) {
  try {
    host.tryCall(action, params)
  } catch (_) {}
}

function htmlPage(message) {
  return (
    '<!doctype html><meta charset="utf-8"><title>codex 登录</title><p>' +
    message +
    '</p><script>setTimeout(()=>window.close(),800)</script>'
  )
}

function escapeHtml(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}
