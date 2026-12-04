function main(ctx) {
  try {
    const session = apiSessionRead(ctx)
    const ccu = colabCcuInfo(session)
    const balance = Math.round(Number(ccu.currentBalance || 0) * 100) / 100
    const account = {
      user_id: session.auth.user_id || session.auth.email || 'colab-user',
      email: session.auth.email || '',
      username: session.auth.username || session.auth.email || 'Colab 账号',
      avatar_url: session.auth.avatar_url || '',
      tier: colabTierFromCcu(ccu),
    }
    const quota = colabQuotaWindows(ccu)
    return {
      logged_in: true,
      status: balance <= 0 ? 'cooldown' : 'available',
      reason: balance <= 0 ? 'Colab 算力点数已用尽' : 'Colab 会话正常 · 剩余 ' + balance + ' 点',
      account,
      quota_windows: quota,
    }
  } catch (error) {
    if (String(error.message).startsWith('verification_required:')) {
      return { logged_in: null, status: 'verification_required', reason: error.message }
    }
    return { ...apiSessionHealthError(error), reason: error.message }
  }
}
