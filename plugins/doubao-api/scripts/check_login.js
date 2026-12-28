;(async () => {
  try {
    const context = globalThis.__pluginLoginContext
    if (context?.requires_manual_verification) {
      const waiting = (verification_state, reason) =>
        JSON.stringify({ loggedIn: false, verification_state, reason })
      if (!context.decision) return waiting('unavailable', '缺少有效的豆包验证信息，请重新登录')
      let state = globalThis.__doubaoLoginVerification
      if (state?.capturedAt !== context.captured_at) state = undefined
      if (!state) {
        const method = String(context.decision.code) === '10000' ? 'renderCaptcha' : 'autoRender'
        if (typeof window.verifySDK?.[method] !== 'function')
          return waiting('loading', '豆包验证组件尚未就绪，请稍后重试')
        state = globalThis.__doubaoLoginVerification = {
          capturedAt: context.captured_at,
          completed: false,
        }
        const complete = () => {
          state.completed = true
        }
        const close = () => {
          if (!state.completed && globalThis.__doubaoLoginVerification === state)
            delete globalThis.__doubaoLoginVerification
        }
        const options = {
          commonOptions: { aid: 497858 },
          verify_data: context.decision,
          captchaOptions: { showMode: 'mask', successCb: complete, closeCb: close },
          secondVerifyWebOptions: { callBack: complete, closeCallBack: close },
        }
        try {
          await window.verifySDK[method](options)
        } catch {
          close()
          return waiting('error', '豆包验证组件加载失败，请刷新页面后重试')
        }
      }
      if (!state.completed) return waiting('presented', '请先在豆包窗口完成人机验证')
    }
    const url = doubaoBrowserAccountUrl(
      performance.getEntriesByType('resource').map((entry) => entry.name)
    )
    const response = await fetch(url.href, {
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
    })
    const body = await response.json()
    const user = body.data
    const loggedIn = response.ok && Boolean(user?.user_id_str || user?.user_id)
    if (loggedIn)
      doubaoBrowserPassportCapture(
        performance.getEntriesByType('resource').map((entry) => entry.name)
      )
    return JSON.stringify({
      loggedIn,
      userId: String(user?.user_id_str || user?.user_id || ''),
      username: user?.screen_name || user?.name || user?.mobile || user?.email || '',
      email: user?.mobile || user?.email || '',
      avatarUrl: user?.avatar_url || '',
    })
  } catch (_) {
    return JSON.stringify({ loggedIn: false })
  }
})()
