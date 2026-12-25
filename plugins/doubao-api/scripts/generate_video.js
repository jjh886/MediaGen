function main(ctx) {
  const prompt = String(ctx.prompt || '').trim()
  if (!prompt) throw new Error('missing_input: 缺少视频提示词')
  const selected = doubaoSelectMediaModel(ctx, 'video')
  return doubaoWorkGenerate(ctx, selected, prompt)
}
