function main(ctx) {
  const prompt = String(ctx.prompt || '').trim()
  if (!prompt) throw new Error('missing_input: 缺少视频提示词')
  const selected = doubaoSelectMediaModel(ctx, 'video')
  try {
    return doubaoWorkGenerate(ctx, selected, prompt)
  } catch (error) {
    if (
      /^(?:work_video_uncharged|work_media_incomplete|generation_requires_confirmation|PROVIDER_SUBMISSION_UNKNOWN):/.test(
        error.message
      )
    )
      return { status: 'error', message: error.message }
    throw error
  }
}
