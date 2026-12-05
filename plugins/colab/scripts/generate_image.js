function main(ctx) {
  const prompt = String(ctx.prompt || '').trim()
  if (!prompt) throw new Error('missing_input: 缺少图片提示词')
  const count = Number(ctx.max_images || 1)
  if (!Number.isInteger(count) || count < 1 || count > 4) {
    throw new Error('invalid_input: 图片数量应为 1 至 4 张')
  }
  const format = ['png', 'jpeg', 'webp'].includes(String(ctx.output_format || '').toLowerCase())
    ? String(ctx.output_format).toLowerCase()
    : 'png'
  const dims = colabParseDimensions(ctx.size, ctx.image_aspect_ratio, 1024, 1024)
  const saved = host.checkpoint() || {}
  const images = Array.isArray(saved.images) ? [...saved.images] : []
  let active = colabRequireActiveRuntime(ctx)
  let currentJobId = saved.phase === 'submitted' ? String(saved.job_id || '') : ''

  while (images.length < count) {
    if (!currentJobId) {
      currentJobId = host.call('crypto.random_uuid').value
      const refFiles = colabUploadJobReferences(active.runtime, currentJobId, ctx.ref_image_locals)
      const request = {
        job_id: currentJobId,
        kind: 'image',
        prompt,
        width: dims.width,
        height: dims.height,
        output_format: format,
        ref_files: refFiles,
        precision: active.cfg.precision,
        text_encoder_repo: active.cfg.text_encoder_repo,
        image_model_repo: active.cfg.image_model_repo,
        image_lora_repo: active.cfg.image_lora_repo,
        hf_token: active.cfg.hf_token,
        weight_cache_mode: active.cfg.weight_cache_mode,
        drive_cache_dir: active.cfg.drive_cache_dir,
        drive_stage_to_local: active.cfg.drive_stage_to_local,
        created_at: Date.now(),
      }
      jupyterPutFile(
        active.runtime,
        'mediagen_jobs/' + currentJobId + '/request.json',
        JSON.stringify(request),
        'text'
      )
      host.checkpoint({ phase: 'submitted', job_id: currentJobId, images })
    }
    const done = colabPollJob(ctx, active.session, active.runtime, currentJobId)
    active.runtime = done.runtime
    const outName = done.status.output_file || 'output.' + (format === 'jpeg' ? 'jpg' : format)
    const file = jupyterGetFile(
      active.runtime,
      'mediagen_jobs/' + currentJobId + '/' + outName,
      'base64'
    )
    if (!file?.content) throw new Error('invalid_response: Colab 未返回生成图片')
    try {
      jupyterPutFile(active.runtime, 'mediagen_jobs/' + currentJobId + '/done.ack', '1', 'text')
    } catch (_) {}
    const mime = done.status.mime || 'image/' + format
    images.push({
      url: 'data:' + mime + ';base64,' + String(file.content).replace(/\s+/g, ''),
      width: Number(done.status.width || dims.width),
      height: Number(done.status.height || dims.height),
      revised_prompt: null,
    })
    currentJobId = ''
    host.checkpoint({ phase: 'ready', job_id: '', images })
  }

  return {
    success: true,
    status: 'done',
    source: 'colab',
    model: 'colab-minimax-h3-image',
    images,
    imageCount: images.length,
  }
}
