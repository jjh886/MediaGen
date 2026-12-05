function main(ctx) {
  const prompt = String(ctx.prompt || '').trim()
  if (!prompt) throw new Error('missing_input: 缺少视频提示词')
  const seconds = Math.max(5, Math.min(15, Number(ctx.seconds || 5) || 5))
  const dims = colabParseDimensions(ctx.size, ctx.video_aspect_ratio, 1280, 720)
  const saved = host.checkpoint() || {}
  if (saved.phase === 'completed' && saved.result) return saved.result

  let active = colabRequireActiveRuntime(ctx)
  let jobId = saved.phase === 'submitted' ? String(saved.job_id || '') : ''
  if (!jobId) {
    jobId = host.call('crypto.random_uuid').value
    const refFiles = colabUploadJobReferences(active.runtime, jobId, ctx.ref_image_locals)
    const request = {
      job_id: jobId,
      kind: 'video',
      prompt,
      seconds,
      width: dims.width,
      height: dims.height,
      ref_files: refFiles,
      precision: active.cfg.precision,
      text_encoder_repo: active.cfg.text_encoder_repo,
      video_model_repo: active.cfg.video_model_repo,
      video_lora_repo: active.cfg.video_lora_repo,
      video_lora_scale: active.cfg.video_lora_scale,
      ...(active.cfg.video_inference_steps > 0
        ? { num_inference_steps: active.cfg.video_inference_steps }
        : {}),
      hf_token: active.cfg.hf_token,
      weight_cache_mode: active.cfg.weight_cache_mode,
      drive_cache_dir: active.cfg.drive_cache_dir,
      drive_stage_to_local: active.cfg.drive_stage_to_local,
      created_at: Date.now(),
    }
    jupyterPutFile(
      active.runtime,
      'mediagen_jobs/' + jobId + '/request.json',
      JSON.stringify(request),
      'text'
    )
    host.checkpoint({ phase: 'submitted', job_id: jobId })
  }

  const done = colabPollJob(ctx, active.session, active.runtime, jobId)
  active.runtime = done.runtime
  const outName = done.status.output_file || 'output.mp4'
  const file = jupyterGetFile(active.runtime, 'mediagen_jobs/' + jobId + '/' + outName, 'base64')
  if (!file?.content) throw new Error('invalid_response: Colab 未返回生成视频')
  try {
    jupyterPutFile(active.runtime, 'mediagen_jobs/' + jobId + '/done.ack', '1', 'text')
  } catch (_) {}

  const result = {
    success: true,
    status: 'done',
    source: 'colab',
    model: 'colab-minimax-h3',
    task_id: jobId,
    videos: [
      {
        url: 'data:video/mp4;base64,' + String(file.content).replace(/\s+/g, ''),
        duration: Number(done.status.seconds || seconds),
      },
    ],
  }
  host.checkpoint({ phase: 'completed', job_id: jobId, result })
  return result
}
