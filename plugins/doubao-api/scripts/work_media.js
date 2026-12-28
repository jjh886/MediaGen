// 工作模式用自动调度模型选择内置媒体工具。媒体型号须再用工具或计费回执确认。
function doubaoWorkOptions(ctx, selected) {
  const video = selected.kind === 'video'
  const ratio =
    (video ? ctx.video_aspect_ratio : ctx.image_aspect_ratio) || (video ? '16:9' : '1:1')
  const ratios = ['1:1', '16:9', '9:16', '4:3', '3:4', '21:9']
  if (!video) ratios.push('auto', '3:2', '2:3')
  if (!ratios.includes(ratio)) throw new Error('invalid_input: 豆包工作不支持该比例')
  if (ctx.ref_audio_locals?.length && (!video || ctx.ref_audio_locals.length > 1))
    throw new Error('invalid_input: 视频任务最多可附一条参考音频')
  if (ctx.ref_video_locals?.length && (!video || ctx.ref_video_locals.length > 1))
    throw new Error('invalid_input: 视频任务最多可附一条参考视频')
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
  const resolution = ctx.generation_options?.resolution ?? '720p'
  if (resolution !== '720p')
    throw new Error('invalid_input: 豆包工作视频仅接受 720p，不自动调整清晰度')
  return { ...options, duration, resolution }
}

function doubaoWorkPayload(prompt, selected, options, references) {
  const video = selected.kind === 'video'
  const instruction = video
    ? doubaoVideoInstruction(prompt, options)
    : '调用 image_gen 生成' +
      (options.count || 1) +
      '张图片，比例 ' +
      options.ratio +
      '，模型 ' +
      selected.work +
      '。' +
      prompt.replace(/[。！？]+$/, '') +
      '。直接生成，不要询问。'
  // 上传登记、工具指令和历史回执须对应同一条用户消息，附件块排在文字块前。
  const messageId = references[0]?.message_id
  if (references.length && (!messageId || references.some((file) => file.message_id !== messageId)))
    throw new Error('upload_failed: 参考素材登记不完整，未提交生成')
  return doubaoPayload(instruction, {
    references: doubaoReferenceBlocks(references, true),
    reference_message_id: messageId,
    inlineReferences: true,
  })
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
    if (doubaoWorkModelMatches(replies, selected)) return Array.from(items.values()).slice(0, count)
    if (replies.some((r) => r.ext?.is_finish === '1' && r.ext?.commerce_model_data_v1))
      throw new Error('work_media_incomplete: 成品型号与请求不符或无法核实，未交付')
  }
  for (const message of replies) {
    if (message.ext?.is_finish !== '1') continue
    const blocks = message.content_block || []
    // 澄清卡片的说明文字可能包含“请确认”，不能把已处理的提问误判为终态。
    if (selected.kind === 'video' && blocks.some((b) => b.content?.interaction_ask_block)) continue
    const text = blocks.map((b) => b.content?.text_block?.text || '').join('\n')
    if (/未授权人脸|素材合规承诺/.test(text))
      throw new Error(
        'work_permission_denied: 豆包要求确认真人肖像素材的使用授权，请检查内容生成与产物设置'
      )
    if (/订阅专属|未开通.{0,12}权益|订阅权益.{0,10}不足|无权使用|需要升级/.test(text))
      throw new Error('work_permission_denied: 豆包工作提示当前订阅未开放所选功能')
    if (
      doubaoWorkMetadata(message.ext?.ai_creation_tool_list)?.some?.((t) => t.failure_reason) ||
      /不支持|无法生成|生成失败|未生成|请确认|是否生成|等待确认/.test(text)
    )
      throw new Error('work_media_incomplete: 豆包工作未生成指定媒体，请查看原工作会话')
  }
}

function doubaoWorkWait(session, conversationId, selected, options) {
  const count = options.count || 1
  if (!/^\d+$/.test(String(conversationId)))
    throw new Error('PROVIDER_SUBMISSION_UNKNOWN: 豆包工作未返回有效会话编号')
  const deadline = Date.now() + 30 * 60 * 1000
  const localId = host.checkpoint()?.local_message_id
  if (!localId) throw new Error('work_media_incomplete: 原任务缺少消息编号，无法核实成品归属')
  let finishedAt
  while (Date.now() < deadline) {
    const messages = doubaoHistory(session, conversationId)
    const user = messages.find((m) => Number(m.user_type) === 1 && m.local_message_id === localId)
    const replies = messages.filter(
      (m) =>
        Number(m.user_type) === 2 && user?.message_id && m.bot_reply_message_id === user.message_id
    )
    const creations = doubaoWorkCreations(replies, selected, count)
    if (creations) return creations
    // 断流或重启后先查成品，再核对同一用户消息的澄清卡片，不重建任务。
    if (selected.kind === 'video') {
      for (const reply of replies) {
        const blocks = reply.content_block || []
        if (!blocks.some((b) => b.content?.interaction_ask_block?.status === 1)) continue
        const text = blocks.map((b) => b.content?.text_block?.text || '').join('\n')
        doubaoWorkConfirm(session, { conversationId, blocks, text }, options)
      }
    }
    if (
      replies.some(
        (m) =>
          m.ext?.is_finish === '1' &&
          !m.content_block?.some((b) => b.content?.interaction_ask_block)
      )
    ) {
      finishedAt ??= Date.now()
      if (Date.now() - finishedAt > 60000 && !replies.some((m) => m.ext?.ai_creation_tool_list))
        break
    }
    host.sleep(5000)
    doubaoHeartbeatTick(session)
  }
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
  if (!conversationId && saved.phase === 'submitting')
    throw new Error('PROVIDER_SUBMISSION_UNKNOWN: 工作任务提交状态未知，不能重复提交')
  const session = apiSessionRead(ctx)
  doubaoRequireVerified(session)
  doubaoStartHeartbeats(session)
  if (!conversationId) {
    const references = doubaoUploadReferences(ctx, session, selected)
    const payload = doubaoWorkPayload(prompt, selected, options, references)
    host.checkpoint({ phase: 'ready', media_options: options, reference_count: references.length })
    try {
      const onEvent =
        selected.kind === 'video'
          ? (state) => doubaoWorkConfirm(session, state, options)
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
  const items = doubaoWorkWait(session, conversationId, selected, options)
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
    if (!Number.isFinite(duration) || Math.abs(duration - options.duration) > 0.15)
      throw new Error('work_media_incomplete: 视频时长与请求不一致或无法核实')
    const [w, h] = options.ratio.split(':').map(Number)
    if (
      !(video.width > 0 && video.height > 0) ||
      Math.abs(video.width / video.height / (w / h) - 1) > 0.02 ||
      Math.min(video.width, video.height) !== parseInt(options.resolution, 10)
    )
      throw new Error('work_media_incomplete: 视频比例或清晰度与请求不一致或无法核实')
    const url = doubaoVideoDownload(session, video.vid)
    result.videos = [
      {
        download: { url, authorization: 'url' },
        duration,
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
