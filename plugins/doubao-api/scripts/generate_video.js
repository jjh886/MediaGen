function main(ctx) {
  const prompt = String(ctx.prompt || '').trim()
  if (!prompt) throw new Error('missing_input: 缺少视频提示词')
  const selected = doubaoSelectMediaModel(ctx, 'video')
  try {
    return doubaoWorkGenerate(ctx, selected, prompt)
  } catch (error) {
    if (/^work_(?:video_uncharged|media_incomplete):/.test(error.message))
      return { status: 'error', message: error.message }
    throw error
  }
}
