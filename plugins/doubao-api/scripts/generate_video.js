function main(ctx) {
  const prompt = String(ctx.prompt || '').trim()
  if (!prompt) throw new Error('missing_input: 缺少视频提示词')
  const selected = doubaoSelectMediaModel(ctx, 'video')
  try {
    return doubaoWorkGenerate(ctx, selected, prompt)
  } catch (error) {
    // 工作会话的单项付费提示只能确认该请求被拒绝。按本次失败结束，
    // 防止每次查询原单都再次给账号下所有媒体设置同一段冷却时间。
    const denied = /^quota_exhausted: 豆包账号额度已耗尽(?:，retry after (\d+) seconds)?$/.exec(
      error?.message
    )
    if (denied) {
      const reset = new Date(Date.now() + Number(denied[1]) * 1000)
      const until = Number.isFinite(reset.getTime()) ? '; resets_at=' + reset.toISOString() : ''
      return {
        status: 'error',
        message: 'insufficient_quota: model_quota_exhausted; 豆包当前工作请求额度不足' + until,
      }
    }
    if (
      /^(?:work_video_uncharged|work_media_incomplete|generation_requires_confirmation|PROVIDER_SUBMISSION_UNKNOWN):/.test(
        error.message
      )
    )
      return { status: 'error', message: error.message }
    throw error
  }
}
