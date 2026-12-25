function main(ctx) {
  const prompt = String(ctx.prompt || '').trim()
  if (!prompt) throw new Error('missing_input: 缺少图片提示词')
  const count = Number(ctx.max_images || 1)
  if (!Number.isInteger(count) || count < 1 || count > 4)
    throw new Error('invalid_input: 图片数量应为 1 至 4 张')
  const selected = doubaoSelectMediaModel(ctx, 'image')
  return doubaoWorkGenerate(ctx, selected, prompt)
}
