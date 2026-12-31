// 仅在部署时明确绑定的账号启用。账号切换、CLI 不可用、已受理但回包丢失均不可改走其他通道。
function doubaoCliSocket(slot) {
  if (!Number.isSafeInteger(slot) || slot < 0 || slot > 99)
    throw new Error('work_media_incomplete: 视频服务编号无效')
  return '/run/mediagen-doubao' + (slot ? '-' + slot : '') + '.sock'
}

function doubaoCliPool(ctx) {
  // 未安装多账号服务的桌面和单账号部署继续沿用原来的登录流程。
  if (!ctx.profile_dir?.startsWith('/')) return null
  const path = '/etc/mediagen-doubao-pool.json'
  const exists = host.call('process.run', { command: '/bin/test', args: ['-e', path] })
  if (!exists.ok && exists.status === 1) return null
  const result = host.call('process.run', { command: '/bin/cat', args: [path] })
  const pool = result.ok && JSON.parse(result.stdout)
  if (
    !Number.isInteger(pool?.slots) ||
    pool.slots < 1 ||
    pool.slots > 99 ||
    (pool.legacy && !/^[a-f0-9]{64}$/.test(pool.legacy))
  )
    throw new Error('work_media_incomplete: 视频服务配置无效')
  return pool
}

function doubaoCliEnabled(ctx, session, saved = {}) {
  let config
  try {
    config = host.call('file.read_json', { path: ctx.profile_dir + '/doubao-video-cli.json' })
  } catch (error) {
    if (!saved.cli_job && /No such file|os error 2\b|os error 3\b/i.test(error?.message)) {
      if (doubaoCliPool(ctx))
        throw new Error('account_model_unavailable: 该账号尚未登录视频服务，请重新登录')
      return false
    }
    throw new Error('work_media_incomplete: 无法确认豆包工作视频通道配置')
  }
  if (config?.enabled === false && !saved.cli_job) return false
  if (!config?.enabled || config.account !== doubaoHash(String(session.auth.user.user_id)))
    throw new Error('work_media_incomplete: 工作视频通道与当前账号不匹配')
  const slot = config.slot ?? 0
  if (
    saved.cli_job &&
    ((saved.cli_slot ?? 0) !== slot || (saved.cli_account && saved.cli_account !== config.account))
  )
    throw new Error('work_media_incomplete: 原任务的账号或视频服务已变更，未重复提交')
  session.cliSocket = doubaoCliSocket(slot)
  session.cliSlot = slot
  session.cliAccount = config.account
  return true
}

function doubaoCliFiles(ctx) {
  const files = []
  function add(path, name) {
    if (!/^\/[A-Za-z0-9._/-]+$/.test(path) || path.includes('/../'))
      throw new Error('invalid_input: 素材路径无效')
    files.push({ path, name })
  }
  const images = ctx.ref_image_locals || [],
    data = ctx.ref_image_dataurls || []
  // process.run 最多 64 个参数，每个文件占两个，预留请求和账号字段。
  if (
    Math.max(images.length, data.length) +
      (ctx.ref_audio_locals?.length || 0) +
      (ctx.ref_video_locals?.length || 0) >
    24
  )
    throw new Error('invalid_input: 单条工作任务的参考素材不能超过 24 个')
  for (let i = 0; i < Math.max(images.length, data.length); i++) {
    let path = images[i]
    if (!path) {
      const item = apiTextResponsesMedia([{ type: 'input_image', image_url: data[i] }])[0]
      path = apiTextMaterializeAttachment(ctx, item, i).path
    }
    const { mime } = host.call('file.inspect_image', { path })
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(mime))
      throw new Error('invalid_input: 参考图格式无效')
    add(path, '参考图' + (i + 1) + '.' + mime.split('/')[1])
  }
  for (const [index, path] of (ctx.ref_audio_locals || []).entries()) {
    if (!/\.(wav|mp3)$/i.test(path)) throw new Error('invalid_input: 参考音频格式无效')
    doubaoInspectAudio({ path })
    add(path, '参考音频' + (index + 1) + '.' + path.split('.').pop().toLowerCase())
  }
  for (const [index, path] of (ctx.ref_video_locals || []).entries()) {
    const info = host.call('file.inspect_media', { path })
    if (!/\.(mp4|mov)$/i.test(path) || !info.has_video || !(info.duration > 0))
      throw new Error('invalid_input: 参考视频无效')
    add(path, '参考视频' + (index + 1) + '.' + path.split('.').pop().toLowerCase())
  }
  return files
}

function doubaoCliCall(session, job, confirm, form = []) {
  if (!/^[a-f0-9]{64}$/.test(job)) throw new Error('work_media_incomplete: 工作任务标识无效')
  const request = {
    command: '/usr/bin/curl',
    args: [
      '--disable',
      '--silent',
      '--max-time',
      '45',
      '--noproxy',
      '*',
      '--unix-socket',
      session.cliSocket,
      '--header',
      'X-Account: ' + doubaoHash(String(session.auth.user.user_id)),
      'http://localhost/jobs/' + job + (confirm ? '/confirm' : ''),
    ],
    timeout_ms: 50000,
  }
  // 若 POST 回包丢失，只查同一个编号，不重放生成。
  const args = [...request.args.slice(0, -1), ...form, request.args.at(-1)]
  for (const delay of [0, 1000, 3000]) {
    if (delay) host.sleep(delay)
    let result
    try {
      result = host.call('process.run', delay ? request : { ...request, args })
    } catch (error) {
      if (!/timed? ?out|超时|connection reset|unexpected EOF/i.test(error?.message)) throw error
      continue
    }
    if (!result.ok) continue
    let state
    try {
      state = JSON.parse(result.stdout)
    } catch {
      continue
    }
    if (!state?.phase || (delay && form.length && state.phase === 'absent')) continue
    return state
  }
  throw new Error('PROVIDER_SUBMISSION_UNKNOWN: 无法核对工作任务状态，请恢复原单，勿重复提交')
}

// 刚收到 CLI 的会话编号时，历史接口可能短暂不可读。这里只重读，不重新提交任务。
function doubaoCliHistory(session, id, waiting = false) {
  for (const delay of [0, 1000, 3000, 6000]) {
    if (delay) host.sleep(delay)
    try {
      return doubaoHistory(session, id)
    } catch (error) {
      if (
        (waiting && delay === 6000) ||
        !/temporary_unavailable: 豆包会话回读失败|unexpected EOF|connection reset|timed? ?out|HTTP 50[234]/i.test(
          error?.message
        )
      )
        throw error
    }
  }
  throw new Error('PROVIDER_SUBMISSION_UNKNOWN: 原工作会话暂时无法回读，请恢复原单，勿重复生成')
}

function doubaoCliUser(messages, digest, localId) {
  const users = messages.filter((m) => {
    if (Number(m.user_type) !== 1) return false
    if (localId) return m.local_message_id === localId
    const text = (m.content_block || [])
      .map((b) => b.content?.text_block?.text || '')
      .join('')
      .trim()
    return digest && doubaoHash(text) === digest
  })
  return users.length === 1 ? users[0] : undefined
}

function doubaoCliSubmit(ctx, session, prompt, options, confirmation, retry = 0) {
  const saved = host.checkpoint() || {}
  // 每轮重试使用独立作业，不传 resume。相同轮次中断恢复仍查同一作业。
  const job = retry
    ? doubaoHash(saved.cli_job + '/retry')
    : saved.cli_job || doubaoHash(ctx.workspace_dir)
  const confirm = !!confirmation
  const previous = confirm ? saved.conversation_id : ''
  // 给等待启动的任务预留时间，CLI 自身仍限制在 10 分钟内。
  const deadline = Date.now() + 16 * 60 * 1000
  let state = doubaoCliCall(session, job, confirm)
  // 只有新作业在上传前已明确发现登录失效，才允许调度器选择其他获授权账号。
  if (state.phase === 'login_required' && !saved.cli_job && !confirm && !retry)
    throw new Error('account_model_unavailable: 视频服务需要重新登录')
  const existing = state.phase !== 'absent'
  if (retry && existing) {
    // 并发恢复已创建同一轮作业，只读取原编号，不能再次提交或绑定上一轮的消息。
    host.checkpoint(doubaoCliRetryCheckpoint(saved, job, retry))
  }
  if (!existing) {
    if (!retry && saved.cli_job && (!confirm || saved.cli_confirming))
      throw new Error('PROVIDER_SUBMISSION_UNKNOWN: 原工作任务回执缺失，不重复提交')
    // CLI 每轮在空工作目录运行。确认也要带齐原文件，不能只靠前一轮的上传记录。
    const files = doubaoCliFiles(ctx)
    if ((confirm || retry) && files.length !== saved.reference_count)
      throw new Error('work_media_incomplete: 参考素材数量不一致，已停止提交')
    const instruction = confirm
      ? confirmation
      : doubaoVideoInstruction(options) +
        (files.length
          ? '当前工作目录中的' +
            files.map((f) => f.name).join('、') +
            '全部作为实际参考传给视频工具，缺少任何素材则暂停，不要改成纯文生视频。\n' +
            doubaoReferenceOrder(ctx.ref_audio_locals?.length, ctx.ref_video_locals?.length)
          : '') +
        prompt.replace(/[。！？]+$/, '') +
        '。直接生成，不要询问。'
    const digest = doubaoHash(instruction)
    if (retry && saved.cli_original_digest && digest !== saved.cli_original_digest)
      throw new Error('work_media_incomplete: 原始提示词不一致，已停止重试')
    const path = ctx.workspace_dir + '/cli-request.json'
    if (!/^\/[A-Za-z0-9._/-]+$/.test(path)) throw new Error('invalid_input: 工作目录无效')
    host.call('file.write_json', {
      path,
      value: { prompt: instruction, files: files.map((f) => f.name), resume: previous },
    })
    const form = ['--form', 'spec=@' + path]
    files.forEach((f, i) => form.push('--form', 'ref' + i + '=@' + f.path))
    host.checkpoint({
      ...(retry ? doubaoCliRetryCheckpoint(saved, job, retry) : saved),
      cli_retries: retry || saved.cli_retries || 0,
      cli_original_digest: confirm ? saved.cli_original_digest : digest,
      phase: 'submitting',
      cli_job: job,
      cli_slot: session.cliSlot,
      cli_account: session.cliAccount,
      cli_confirming: confirm,
      media_options: options,
      reference_count: files.length,
      cli_prompt_digest: digest,
    })
    try {
      state = doubaoCliCall(session, job, confirm, form)
    } finally {
      host.call('file.write_json', { path, value: {} })
    }
  }
  if (state.phase === 'denied') throw new Error('work_media_incomplete: 视频服务未绑定当前豆包账号')
  if (state.phase === 'login_required')
    throw new Error('work_media_incomplete: 视频服务登录已失效或账号不符，请重新登录原账号')
  if (state.phase === 'invalid') throw new Error('invalid_input: 工作视频请求或素材不符合要求')
  while (state.phase === 'running' && Date.now() < deadline) {
    host.sleep(3000)
    state = doubaoCliCall(session, job, confirm)
  }
  if (state.phase === 'abandoned')
    throw new Error('work_media_incomplete: 等待启动期间连接中断，未向豆包提交生成')
  // CLI 退出、工作进程接管或网络断开都可能晚于平台受理。只读复核，绝不重放 POST。
  for (const delay of [1500, 3500, 7000]) {
    if (state.phase !== 'unknown' || state.id) break
    host.sleep(delay)
    state = doubaoCliCall(session, job, confirm)
  }
  if (!/^\d{15,22}$/.test(state.id) || (confirm && state.id !== previous))
    throw new Error('PROVIDER_SUBMISSION_UNKNOWN: 未取得工作会话编号，受理结果未知，请勿重复生成')
  const checkpoint = host.checkpoint()
  for (let i = 0; i < 8; i++) {
    const messages = doubaoCliHistory(session, state.id)
    const user = doubaoCliUser(messages, checkpoint.cli_prompt_digest)
    if (user?.local_message_id) {
      host.checkpoint({
        ...checkpoint,
        phase: 'accepted',
        conversation_id: state.id,
        local_message_id: user.local_message_id,
        cli_confirming: false,
        cli_confirmed: confirm,
        cli_read_only: existing || state.phase !== 'done' || !!state.recovered,
        cli_uploaded: confirm ? checkpoint.cli_uploaded : state.uploaded,
      })
      return state.id
    }
    host.sleep(2000)
  }
  throw new Error('PROVIDER_SUBMISSION_UNKNOWN: 无法唯一绑定工作消息，请恢复原单，勿重复生成')
}

function doubaoCliRetryCheckpoint(saved, job, retry) {
  return {
    phase: 'submitting',
    cli_job: job,
    cli_slot: saved.cli_slot ?? 0,
    cli_account: saved.cli_account,
    cli_retries: retry,
    media_options: saved.media_options,
    reference_count: saved.reference_count,
    cli_original_digest: saved.cli_original_digest,
    cli_prompt_digest: saved.cli_original_digest,
    cli_prior_turns: [
      ...(saved.cli_prior_turns || []),
      { conversation_id: saved.conversation_id, local_message_id: saved.local_message_id },
    ],
  }
}

// 新一轮失去回执时，原会话的异步卡片可能已到达。只接收已绑定轮次下的成片。
function doubaoCliRecoverPrior(session, ctx) {
  const saved = host.checkpoint() || {}
  const turns = [...(saved.cli_prior_turns || [])]
  // 旧检查点在重试时会丢失上一轮的会话号。按工作目录验证作业链，再用原文摘要绑定。
  if (
    !turns.length &&
    saved.cli_retries > 0 &&
    saved.cli_retries <= 3 &&
    saved.cli_original_digest
  ) {
    let job = doubaoHash(ctx.workspace_dir)
    const jobs = []
    for (let i = 0; i < saved.cli_retries; i++) {
      jobs.push(job)
      job = doubaoHash(job + '/retry')
    }
    if (job !== saved.cli_job) return
    for (const prior of jobs) {
      const state = doubaoCliCall(session, prior, false)
      if (state.id) turns.push({ conversation_id: state.id })
    }
  }
  for (const turn of turns.reverse()) {
    if (!/^\d{15,22}$/.test(turn.conversation_id)) continue
    const messages = doubaoCliHistory(session, turn.conversation_id)
    const localId = doubaoCliUser(
      messages,
      saved.cli_original_digest,
      turn.local_message_id
    )?.local_message_id
    if (!localId) continue
    const { replies } = doubaoWorkTurn(messages, localId)
    const items = replies
      .flatMap((m) => (m.content_block || []).flatMap(doubaoBlockCreations))
      .filter((c) => c.video?.vid && Number(c.video.status) === 3)
    if (!items.length) continue
    host.checkpoint({
      ...saved,
      phase: 'accepted',
      conversation_id: turn.conversation_id,
      local_message_id: localId,
      cli_read_only: true,
      cli_confirming: false,
    })
    return items
  }
}

function doubaoCliGenerate(session, input, options, saved) {
  try {
    const id =
      saved.conversation_id && !saved.cli_confirming
        ? saved.conversation_id
        : doubaoCliSubmit(
            input.ctx,
            session,
            input.prompt,
            options,
            saved.cli_confirming ? doubaoCliAnswer(options) : undefined
          )
    return doubaoWorkWait(session, id, input.selected, options, input)
  } catch (error) {
    if (!/^(?:PROVIDER_SUBMISSION_UNKNOWN|work_media_incomplete):/.test(error.message)) throw error
    // 只查历史成片。查不到时保留当前轮的受理状态，不能用上一轮失败覆盖它。
    let items
    try {
      items = doubaoCliRecoverPrior(session, input.ctx)
    } catch {
      throw error
    }
    if (!items) throw error
    return items
  }
}

// 非交互 CLI 会在需要确认时结束当前轮次。只续接明确未调用工具的原会话。
function doubaoCliConfirm(session, input, options, replies, messages, user) {
  const saved = host.checkpoint()
  if (
    saved.cli_confirmed ||
    saved.cli_read_only ||
    (saved.reference_count > 0 && saved.cli_uploaded !== saved.reference_count) ||
    replies.length !== 1 ||
    messages.filter((m) => Number(m.user_type) === 1).length !== 1 ||
    !user
  )
    return false
  const reply = replies[0],
    blocks = reply.content_block || []
  if (
    reply.ext?.is_finish !== '1' ||
    reply.ext?.agent_name !== 'Agent-GeneralTask' ||
    doubaoVideoPending(reply)
  )
    return false
  const asks = blocks.filter((b) => b.content?.interaction_ask_block)
  if (asks.length !== 1) return false
  const card = asks[0].content.interaction_ask_block
  if (card.status !== 3 || !card.questions?.length) return false
  const text = blocks.map((b) => b.content?.text_block?.text || '').join('\n')
  const specs = doubaoVideoSpecAnswers(card, options, saved)
  if (!specs) {
    if (
      !/(?:尚未|还未|未)(?:调用视频生成|提交生成|开始生成|发起生成)|本次尚未生成视频|先不生成，如果你要跳过确认这一步直接出片/.test(
        text
      )
    )
      return false
    try {
      doubaoCheckVideoConfirmation(card, text, options, saved, true)
    } catch (error) {
      if (String(error.message).startsWith('generation_requires_confirmation:')) return false
      throw error
    }
  }
  doubaoCliSubmit(input.ctx, session, input.prompt, options, doubaoCliAnswer(options))
  return true
}
function doubaoCliAnswer(options) {
  return (
    '确认生成。仍按原参数 ' +
    options.model +
    '、' +
    options.resolution +
    '、' +
    options.ratio +
    '、' +
    options.duration +
    ' 秒，只制作一条，允许消耗团队订阅点数，不购买额外服务。若已提交，只取回原成片。'
  )
}
