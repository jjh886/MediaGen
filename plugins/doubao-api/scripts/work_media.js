// 工作模式用自动调度模型选择内置媒体工具。媒体型号须再用工具或计费回执确认。
function doubaoWorkOptions(ctx, selected) {
  const video = selected.kind === 'video'
  const ratio =
    (video ? ctx.video_aspect_ratio : ctx.image_aspect_ratio) || (video ? '16:9' : '1:1')
  const ratios = ['1:1', '16:9', '9:16', '4:3', '3:4', '21:9']
  if (!video) ratios.push('auto', '3:2', '2:3')
  if (!ratios.includes(ratio)) throw new Error('invalid_input: 豆包工作不支持该比例')
  const caps = ctx.model_capabilities || {}
  for (const [kind, label, paths] of [
    ['audio', '音频', ctx.ref_audio_locals],
    ['video', '视频', ctx.ref_video_locals],
  ]) {
    if (!paths?.length) continue
    if (!video || (Array.isArray(caps.input_modalities) && !caps.input_modalities.includes(kind)))
      throw new Error('invalid_input: 所选模型不支持参考' + label)
    const key = 'max_reference_' + kind + 's'
    const limit =
      caps.attachment_limits?.[key] ?? caps.limits?.[key] ?? caps.reference_limits?.[kind]
    if (Number.isSafeInteger(limit) && paths.length > limit)
      throw new Error('invalid_input: 参考' + label + '数量不能超过 ' + limit)
  }
  const options = { model: selected.work, ratio }
  if (!video) {
    const count = Number(ctx.max_images ?? 1)
    if (selected.work === 'seedream-5-5' && count !== 1)
      throw new Error('invalid_input: Seedream 5.5 每个任务仅生成一张图片')
    return count > 1 ? { ...options, count } : options
  }
  const duration = Number(ctx.seconds ?? ctx.duration ?? ctx.video_duration ?? 10)
  const maxSeconds = selected.work === 'seedance-2-0-fast' ? 15 : 30
  if (!Number.isInteger(duration) || duration < 4 || duration > maxSeconds)
    throw new Error('invalid_input: 视频时长须为 4 到 ' + maxSeconds + ' 秒')
  const dims = ctx.size?.match(/^(\d+)x(\d+)$/)
  const fromSize = dims && Math.min(Number(dims[1]), Number(dims[2])) + 'p'
  const resolution = ctx.generation_options?.resolution ?? fromSize ?? '720p'
  if ((ctx.size && !dims) || (fromSize && fromSize !== resolution))
    throw new Error('invalid_input: 视频尺寸与分辨率不一致')
  if (resolution !== '720p' && !(selected.work === 'seedance-2-6' && resolution === '1080p'))
    throw new Error('invalid_input: 当前模型不支持所选分辨率，不自动降级')
  return { ...options, duration, resolution }
}

// 视频只表达创作需求和规格，由工作模式调度，不附加商店技能链接。
function doubaoVideoInstruction(options) {
  return `使用工作模式，生成一条视频，${options.resolution}，${options.duration} 秒，比例 ${options.ratio}，模型 ${options.model}。正文如有冲突，以开头参数为准，分镜按总时长等比调整。\n`
}

function doubaoReferenceOrder(audioCount, videoCount) {
  if (!(audioCount > 1 || videoCount > 1)) return ''
  return '按文件编号分别传入音频和视频列表，@参考音频N、@参考视频N 对应各自第 N 个文件，不能合并或省略。\n'
}

function doubaoWorkPayload(prompt, selected, options, references) {
  const video = selected.kind === 'video'
  const skillName = video ? undefined : 'doubao-creative-design'
  const action = video
    ? doubaoVideoInstruction(options)
    : `给我生成${options.count || 1}张图片，比例 ${options.ratio}，模型 ${selected.work}。\n[创意设计](skill://${skillName}?type=2&id=344492585218)\n`
  const order = video
    ? doubaoReferenceOrder(
        references.filter((r) => r.is_audio).length,
        references.filter((r) => r.is_video).length
      )
    : ''
  const instruction = action + order + prompt.replace(/[。！？]+$/, '') + '。直接生成，不要询问。'
  return doubaoPayload(instruction, { skillName, ...doubaoWorkReferenceOptions(references) })
}

// 上传登记、工具指令和历史回执须对应同一条用户消息，附件块排在文字块前。
function doubaoWorkReferenceOptions(references) {
  const messageId = references[0]?.message_id
  if (references.length && (!messageId || references.some((file) => file.message_id !== messageId)))
    throw new Error('upload_failed: 参考素材登记不完整，未提交生成')
  return {
    references: doubaoReferenceBlocks(references, true),
    reference_message_id: messageId,
    inlineReferences: true,
  }
}

function doubaoWorkMetadata(value) {
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value)
  } catch (_) {
    return null
  }
}

function doubaoWorkModelMatches(replies, selected) {
  // 异步视频的计费回执可能更新在首条回复，视频卡片另发。只合并同一用户消息的回复。
  const keys = replies.flatMap((message) => {
    const data = doubaoWorkMetadata(message.ext?.commerce_model_data_v1)
    return [data?.tracking_params?.model_keys, data?.model_names].flatMap((list) =>
      Array.isArray(list) ? list : []
    )
  })
  const names = keys
    .filter((k) => typeof k === 'string' && /^seed(ream|ance)/i.test(k))
    .map((k) =>
      k
        .toLowerCase()
        .trim()
        .replace(/[ ._-]+/g, '-')
        .replace(/^seedance-v(?=\d)/, 'seedance-')
    )
  if (names.length) return names.every((n) => n === selected.work)
  return (
    selected.work === 'seedream-5-5' &&
    replies.some((message) => {
      const tools = doubaoWorkMetadata(message.ext?.ai_creation_tool_list)
      return (
        Array.isArray(tools) &&
        tools.some((t) => t?.tool_name === 'image_gen' && t.req_key === 'seedream_v55_flow')
      )
    })
  )
}

function doubaoWorkCreations(replies, selected, count) {
  // 仅采信助手消息的成品，不能将用户附件、工具图标或文字里的链接当成结果。
  const items = new Map()
  for (const message of replies) {
    doubaoCheckCommerce(message)
    for (const item of (message.content_block || []).flatMap(doubaoBlockCreations)) {
      if (selected.kind === 'image' && item.image?.image_ori_raw?.url) {
        items.set(item.image.key || item.image.image_ori_raw.url, item)
      } else if (selected.kind === 'video' && item.video?.vid && Number(item.video.status) === 3) {
        items.set(item.video.vid, item)
      }
    }
  }
  if (items.size >= count) {
    // 已关联到本轮回复的成片优先交付，型号回执可能迟到或与用户在工作会话的选择不同。
    if (selected.kind === 'video' || doubaoWorkModelMatches(replies, selected))
      return Array.from(items.values()).slice(0, count)
    if (replies.some((r) => r.ext?.is_finish === '1' && r.ext?.commerce_model_data_v1))
      throw new Error('work_media_incomplete: 成品型号与请求不符或无法核实，未交付')
  }
  for (const message of replies) {
    if (message.ext?.is_finish !== '1') continue
    const blocks = message.content_block || []
    const text = blocks.map((b) => b.content?.text_block?.text || '').join('\n')
    if (selected.kind === 'video' && blocks.some((b) => b.content?.interaction_ask_block)) continue
    if (
      selected.kind === 'video' &&
      /生成失败|未受理|未开始生成/.test(text) &&
      /频控|频率限制|请求过于密集/.test(text)
    )
      throw new Error('work_media_incomplete: 豆包视频生成触发频率限制，未自动重试')
    if (/未授权人脸|素材合规承诺/.test(text))
      throw new Error(
        'work_permission_denied: 豆包要求确认真人肖像素材的使用授权，请检查内容生成与产物设置'
      )
    if (/订阅专属|未开通.{0,12}权益|订阅权益.{0,10}不足|无权使用|需要升级/.test(text))
      throw new Error('work_permission_denied: 豆包工作提示当前订阅未开放所选功能')
    const tools = doubaoWorkMetadata(message.ext?.ai_creation_tool_list)
    if (
      selected.kind === 'video' &&
      tools?.some?.(
        (t) =>
          t.tool_name === 'video_generation' && t.status === 5 && t.failure_reason === 'tool_failed'
      )
    )
      throw new Error('work_media_incomplete: 豆包视频工具执行失败，未取得可安全重试的完整回执')
    if (
      tools?.some?.((t) => t.failure_reason) ||
      /不支持|无法生成|生成失败|未生成|请确认|是否生成|等待确认/.test(text)
    )
      throw new Error('work_media_incomplete: 豆包工作未生成指定媒体，请查看原工作会话')
  }
}

function doubaoWorkTurn(messages, localId) {
  const user = messages.find((m) => Number(m.user_type) === 1 && m.local_message_id === localId)
  const replies = messages.filter(
    (m) =>
      Number(m.user_type) === 2 && user?.message_id && m.bot_reply_message_id === user.message_id
  )
  return { user, replies }
}

function doubaoWorkWait(session, conversationId, selected, options, input) {
  const count = options.count || 1
  if (!/^\d+$/.test(String(conversationId)))
    throw new Error('PROVIDER_SUBMISSION_UNKNOWN: 豆包工作未返回有效会话编号')
  const deadline = Date.now() + 30 * 60 * 1000
  let localId = host.checkpoint()?.local_message_id
  if (!localId) throw new Error('work_media_incomplete: 原任务缺少消息编号，无法核实成品归属')
  const video = selected.kind === 'video'
  let pending = false
  let finishedAt
  while (Date.now() < deadline) {
    let messages
    try {
      messages = input?.cli
        ? doubaoCliHistory(session, conversationId, true)
        : doubaoHistory(session, conversationId)
    } catch (error) {
      if (
        !video ||
        (!/unexpected EOF|connection reset|timed? ?out|HTTP 50[234]/i.test(error?.message) &&
          !(input?.cli && /temporary_unavailable: 豆包会话回读失败/.test(error?.message)))
      )
        throw error
      // 只重读原会话，不重传素材或重新创建任务。
      host.sleep(5000)
      continue
    }
    const { user, replies } = doubaoWorkTurn(messages, localId)
    if (video && input?.cli && doubaoVideoUnchargedTask(replies)) {
      const saved = host.checkpoint()
      if (input.ctx?.generation_options?.auto_retry === false)
        throw new Error(
          'work_video_uncharged: 豆包视频生成失败，本次未扣视频生成额度，已关闭自动重试'
        )
      if (saved.cli_read_only)
        throw new Error(
          'work_video_uncharged: 豆包视频生成失败，本次未扣视频生成额度，只读核对未重发'
        )
      const previous = saved.cli_retry_ids?.length || 0
      const retries = saved.cli_retries ?? previous
      if (retries >= 3)
        throw new Error('work_video_uncharged: 豆包视频生成失败，已重试 3 次，本次未扣视频生成额度')
      if (
        !saved.cli_job ||
        messages.filter((m) => Number(m.user_type) === 1).length !==
          1 + previous + Number(!!saved.cli_confirmed)
      )
        throw new Error('work_video_uncharged: 豆包视频生成失败，未扣视频生成额度，无法核对原请求')
      conversationId = doubaoCliSubmit(
        input.ctx,
        session,
        input.prompt,
        options,
        undefined,
        retries + 1
      )
      localId = host.checkpoint().local_message_id
      pending = false
      finishedAt = undefined
      continue
    }
    if (video && replies.some(doubaoVideoPending)) pending = true
    if (
      video &&
      !input?.cli &&
      input?.ctx?.generation_options?.auto_retry !== false &&
      !pending &&
      doubaoVideoNoTool(messages, user, replies, options.model)
    ) {
      doubaoVideoResumeTool(session, conversationId, options, input)
      localId = host.checkpoint().local_message_id
      finishedAt = undefined
      continue
    }
    const creations = doubaoWorkCreations(replies, selected, count)
    if (creations) return creations
    if (
      video &&
      input?.cli &&
      !pending &&
      doubaoCliConfirm(session, input, options, replies, messages, user)
    ) {
      localId = host.checkpoint().local_message_id
      finishedAt = undefined
      continue
    }
    const waiting =
      !input?.cli &&
      selected.kind === 'video' &&
      doubaoVideoReadQuestions(session, conversationId, replies, options)
    if (!pending && !waiting && replies.some((m) => m.ext?.is_finish === '1')) {
      if (
        input?.cli &&
        replies.some((m) => m.content_block?.some((b) => b.content?.interaction_ask_block))
      )
        throw new Error(
          'generation_requires_confirmation: 豆包需要核对视频参数或素材，请查看原工作会话，未重复提交'
        )
      finishedAt ??= Date.now()
      if (Date.now() - finishedAt > 60000 && !replies.some((m) => m.ext?.ai_creation_tool_list)) {
        if (video)
          throw new Error('work_media_incomplete: 豆包只返回了文字，未收到视频工具回执或成片')
        break
      }
    }
    host.sleep(5000)
    doubaoHeartbeatTick(session)
  }
  if (input?.cli)
    throw new Error('PROVIDER_SUBMISSION_UNKNOWN: 等待视频回执超时，请恢复原工作会话，勿重复生成')
  if (pending)
    throw new Error('work_media_incomplete: 豆包尚未返回视频文件，请核对原工作会话，不要重复生成')
  throw new Error('work_media_incomplete: 未取得可核实的成品，请恢复原工作会话')
}

function doubaoWorkGenerate(ctx, selected, prompt) {
  const options = doubaoWorkOptions(ctx, selected)
  const saved = host.checkpoint() || {}
  if (
    saved.media_options &&
    Object.keys({ ...saved.media_options, ...options }).some(
      (k) => saved.media_options[k] !== options[k]
    )
  )
    throw new Error('invalid_input: 恢复时不能更改豆包工作任务参数')
  let conversationId = saved.conversation_id
  if (!conversationId && !saved.cli_job && saved.phase === 'submitting')
    throw new Error('PROVIDER_SUBMISSION_UNKNOWN: 工作任务提交状态未知，不能重复提交')
  const session = apiSessionRead(ctx)
  doubaoRequireVerified(session)
  doubaoStartHeartbeats(session)
  const input = { ctx, prompt, selected }
  if (
    selected.kind === 'video' &&
    typeof doubaoCliEnabled === 'function' &&
    (saved.cli_job || (!conversationId && !saved.phase)) &&
    doubaoCliEnabled(ctx, session, saved)
  ) {
    input.cli = true
  } else if (!conversationId) {
    const references = doubaoUploadReferences(ctx, session, selected)
    input.references = references
    const payload = doubaoWorkPayload(prompt, selected, options, references)
    host.checkpoint({
      phase: 'ready',
      media_options: options,
      reference_count: references.length,
      allow_tool_followup: selected.kind === 'video',
    })
    try {
      const onEvent =
        selected.kind === 'video'
          ? (state) => doubaoVideoHandleQuestions(session, state, options)
          : undefined
      conversationId = doubaoSubmit(session, payload, undefined, onEvent).conversationId
    } catch (error) {
      // SSE 提前中断时只读已经受理的会话，不再发起新的生成。
      conversationId = host.checkpoint()?.conversation_id
      if (
        !conversationId ||
        !/generation_incomplete|timeout|connection reset/i.test(error?.message)
      )
        throw error
    }
  }
  const items = input.cli
    ? doubaoCliGenerate(session, input, options, saved)
    : doubaoWorkWait(session, conversationId, selected, options, input)
  conversationId = host.checkpoint().conversation_id || conversationId
  const result = {
    success: true,
    status: 'done',
    source: 'doubao-api',
    model: ctx.model_id,
    aspect_ratio: options.ratio,
    task_id: conversationId,
    creative_prompt_receipt: { stage: 'doubao_work', prompts: [prompt] },
  }
  if (selected.kind === 'image') {
    result.images = items.map((item) => {
      const raw = doubaoOriginalImage(session, item)
      return {
        url: raw.url,
        width: raw.width,
        height: raw.height,
        file_id: item.image.key,
        conversation_id: conversationId,
        revised_prompt: null,
        submitted_prompt: prompt,
      }
    })
    result.imageCount = items.length
    result.reference_image_count = host.checkpoint().reference_count || 0
  } else {
    const video = items[0].video
    const duration = Number(video.duration)
    // 只下载当前用户消息下已就绪的原件，规格差异不能丢掉已生成的视频。
    const url = doubaoVideoDownload(session, video.vid)
    result.videos = [
      {
        download: { url, authorization: 'url' },
        ...(Number.isFinite(duration) && duration > 0 ? { duration } : {}),
        ...(video.width > 0 && video.height > 0
          ? { width: video.width, height: video.height }
          : {}),
        cover_url: video.cover?.image_ori?.url || video.cover?.image_thumb?.url || '',
        video_id: video.vid,
      },
    ]
  }
  host.checkpoint({
    ...host.checkpoint(),
    phase: 'completed',
    conversation_id: conversationId,
    result,
  })
  return result
}
