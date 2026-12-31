function main(ctx) {
  try {
    const session = apiSessionRead(ctx)
    const user = doubaoRequest(session, '/passport/account/info/v2/', undefined, 'GET')
    if (!user.user_id && !user.user_id_str) throw new Error('LOGIN_EXPIRED: 豆包身份已失效')
    const overview = doubaoRequest(session, '/alice/commerce/sale/subscription/quota/summary/', {})
    const team = overview.member_info?.hasEnterpriseSubscription === true
    const section = team ? overview.enterprise_window_limit_section : overview.window_limit_section
    const quota = doubaoQuotaWindows(
      section,
      team ? overview.enterprise_subscription?.display?.short_name || '企业' : ''
    )
    const video = session.auth.verification_required ? null : doubaoVideoQuota(session)
    if (video) quota.push(video)
    // 团队套餐点数和视频剩余次数独立返回。还有视频次数时，不能把整个账号停用。
    const subscriptionExhausted = section?.usage_exhausted === true
    const videoAvailable = video?.unlimited === true || video?.remaining_count > 0
    const exhausted = subscriptionExhausted && !videoAvailable
    return {
      logged_in: true,
      status: session.auth.verification_required
        ? 'verification_required'
        : exhausted
          ? 'daily_quota_exhausted'
          : 'available',
      user_id: String(user.user_id_str || user.user_id),
      username: user.screen_name || user.name || user.mobile || user.email || '',
      name: user.screen_name || user.name || user.mobile || user.email || '',
      email: user.mobile || user.email || '',
      avatar_url: user.avatar_url || '',
      reason: session.auth.verification_required
        ? '账号登录有效，但生成请求需要在登录窗口完成验证'
        : exhausted
          ? '豆包当前使用额度已耗尽'
          : subscriptionExhausted
            ? '订阅点数已用完，仍有视频权益，具体型号可用性以平台为准'
            : '豆包登录有效',
      // 只有明确查到媒体权益才能解除历史媒体限制。登录成功或查询失败都不足以清除。
      ...(videoAvailable && !session.auth.verification_required
        ? { quota_task_kind: 'media' }
        : {}),
      quota_windows: quota,
    }
  } catch (error) {
    return apiSessionHealthError(error)
  }
}

// 该接口只返回次数，没有型号和重置周期，不能据此判断某个模型的使用权限。
function doubaoVideoQuota(session) {
  try {
    const info = doubaoRequest(
      session,
      '/samantha/video/query_video_gen_info',
      undefined,
      'POST',
      10000
    )
    if (info?.is_unlimited === true || info?.unlimited === true)
      return { name: '视频次数（不限）', task_kind: 'video', unlimited: true }
    if (Number.isSafeInteger(info?.remain_count) && info.remain_count >= 0)
      return {
        name: '视频次数（未区分型号）',
        task_kind: 'video',
        remaining_count: info.remain_count,
        unit: '次',
      }
  } catch (error) {
    // 单项查询失败时保留已查到的订阅额度。验证状态由 doubaoCheckError 写入。
    if (String(error?.message).startsWith('LOGIN_EXPIRED:')) throw error
  }
}

function doubaoQuotaAmount(value) {
  if (!['string', 'number'].includes(typeof value)) return
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(String(value))) return
  const amount = Number(String(value).replace(/,/g, ''))
  if (Number.isSafeInteger(amount)) return amount
}

function doubaoQuotaWindows(section, teamLabel) {
  return (section?.window_limit_groups || []).flatMap((group) =>
    (group.window_limits || []).flatMap((window) => {
      if (
        !Number.isFinite(window.used_percent) ||
        window.used_percent < 0 ||
        window.used_percent > 100
      )
        return []
      const total = doubaoQuotaAmount(window.total_amount)
      const used = doubaoQuotaAmount(window.used_amount)
      const remaining = total > 0 && total >= used ? total - used : undefined
      const period =
        group.feature_group === 'monthly_quota'
          ? '月额度'
          : window.window_type === 2
            ? '近 7 天'
            : '当前时段'
      return [
        {
          name: teamLabel ? '团队' + teamLabel + ' · ' + period : period,
          ...(teamLabel ? {} : { task_kind: 'text' }),
          ...(remaining !== undefined ? { remaining_count: remaining, unit: '点' } : {}),
          remaining_percent:
            total > 0 && remaining !== undefined
              ? (100 * remaining) / total
              : 100 - window.used_percent,
          reset_at: window.end_time > 0 ? new Date(window.end_time).toISOString() : null,
        },
      ]
    })
  )
}
