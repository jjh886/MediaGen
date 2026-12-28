// 只读本次平台验证的完成通知。完整的账号登录检查仍由接管完成流程执行。
;(() => {
  const context = globalThis.__pluginLoginContext
  const result = globalThis.__doubaoLoginVerification
  return (
    context?.requires_manual_verification === true &&
    Number.isFinite(context.captured_at) &&
    result?.capturedAt === context.captured_at &&
    result.completed === true
  )
})()
