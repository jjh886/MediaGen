// 只在原会话明确表示没有调用工具时补一次指令。超时、缺素材、审核失败或提交状态不明均不补发。
function doubaoVideoNoTool(messages, user, replies, model) {
  if (!user || !user.message_id || replies.length !== 1 || messages.length !== 2) return false
  const reply = replies[0]
  const ext = reply.ext || {}
  const blocks = reply.content_block || []
  const receipt = doubaoWorkMetadata(ext.commerce_model_data_v1)
  const models = receipt?.tracking_params?.model_keys
  // 普通助手也会返回纯文本用量。未知回执或含媒体模型的回执不能据此补发。
  const textOnly =
    ext.agent_name === '豆包' &&
    !ext.moa_skill_usage &&
    !receipt?.model_names &&
    Array.isArray(models) &&
    models.length === 1 &&
    models[0] === 'seed_default'
  if (
    ext.is_finish !== '1' ||
    ext.use_creation === '1' ||
    ext.ai_creation_tool_list ||
    (ext.commerce_model_data_v1 && !textOnly) ||
    ext.not_in_chat_context ||
    blocks.some(
      (b) =>
        ![10000, 10030].includes(Number(b.block_type)) ||
        b.content?.interaction_ask_block ||
        b.content?.generic_tool_block ||
        b.content?.creation_block ||
        b.content?.rich_media_layout_block
    )
  )
    return false
  const text = blocks
    .map((b) => b.content?.text_block?.text || '')
    .join('')
    .trim()
  const start = text.replace(/[\s*`]/g, '').slice(0, 400)
  const refusal =
    start.match(/^(?:很?抱歉[，,。]*)?(?:我当前|当前我|我目前|目前我|当前)(?:这边)?(.+)/)?.[1] ??
    start.match(/说明[：:]当前我这边(没有可直接调用.+)/)?.[1]
  if (
    !refusal ||
    /已.{0,15}提交|已经?(?:受理|生成)|正在生成|排队中|审核|违规|验证|授权|余额|充值|配额|额度不足|额外付费|缺少素材|素材缺失|未开通|订阅专属|无权使用|需要升级|缺少附件|未找到附件|缺少参考|重新上传|补充素材/.test(
      text
    )
  )
    return false
  if (
    !textOnly &&
    /^(?:没有(?:可直接调用的)?(?:video_generation(?:这个)?(?:视频)?|视频)生成(?:工具|接口)[，,。]*无法(?:直接|按)|无法直接调用内置视频生成技能)/.test(
      refusal
    )
  )
    return true
  // 明确表示不具备执行能力、只能整理提示词，且点名的是当前所选模型。
  const unavailable = refusal.match(
    /^(?:没办法|没有(?:可以?)?|无法|暂不支持)直接调用(seedance-[a-z0-9-]+)(?:模型)?(?:执行(?:[这该]条?)?视频生成任务|生成视频的执行(?:能力|入口)|来生成视频|的视频生成执行接口)[，,。]/i
  )
  return !!unavailable && unavailable[1].toLowerCase() === model && start.includes('提示词')
}

function doubaoVideoResumeTool(session, conversationId, options, input) {
  const saved = host.checkpoint()
  if (
    !saved.allow_tool_followup ||
    saved.tool_followup ||
    saved.ask_id ||
    saved.spec_ask_ids?.length ||
    !input?.prompt ||
    saved.conversation_id !== conversationId ||
    saved.phase !== 'accepted'
  )
    throw new Error('work_media_incomplete: 豆包工作未调用视频生成工具，未重复提交')
  // 续办可能被分配给没有上一轮上下文的助手。用原任务输入组装完整消息。
  const references = doubaoUploadReferences(input.ctx, session, input.selected, input.references)
  if (references.length !== saved.reference_count)
    throw new Error('work_media_incomplete: 续办时参考素材不完整，未重新提交')
  const referenceOptions = doubaoWorkReferenceOptions(references)
  // 重新登记耗时期间可能已收到成片或人工回复，发送前再次核对。
  const messages = doubaoHistory(session, conversationId)
  const { user, replies } = doubaoWorkTurn(messages, saved.local_message_id)
  if (
    replies.some(doubaoVideoPending) ||
    !doubaoVideoNoTool(messages, user, replies, options.model)
  )
    return
  const info = doubaoImRequest(session, '/im/conversation/info', 1110, {
    get_conv_info_uplink_body: {
      conversation_id: conversationId,
      ext: { cold_start: 'true' },
      bot_id: '',
      conversation_type: 3,
      option: { need_bot_info: true },
    },
  })
  const conversation = info.downlink_body?.get_conv_info_downlink_body?.conversation_info
  if (String(conversation?.conversation_id) !== String(conversationId))
    throw new Error('work_media_incomplete: 无法核对原视频会话，未重复提交')
  const prompt =
    doubaoVideoInstruction(options) +
    input.prompt.replace(/[。！？]+$/, '') +
    '。请直接制作成片，不要整理提示词。若已提交，只取回原成片，不再生成。'
  const payload = doubaoContinuationPayload(conversation, prompt, referenceOptions)
  // 先持久化防重标记。进程重启后即使没拿到回执也不会再次补发。
  host.checkpoint({ ...saved, tool_followup: true })
  try {
    doubaoSubmit(session, payload, undefined, (state) =>
      doubaoVideoHandleQuestions(session, state, options)
    )
  } catch (error) {
    if (!/generation_incomplete|timeout|connection reset/i.test(error?.message)) throw error
  }
}

// 选项尚未推送完整或需要用户处理时，保留会话继续等，不能提前判定视频失败。
function doubaoVideoHandleQuestions(session, state, options) {
  try {
    doubaoWorkConfirm(session, state, options)
  } catch (error) {
    if (!String(error?.message || '').startsWith('generation_requires_confirmation:')) throw error
  }
}

// 只能由豆包的异步失败回执授权重试，聊天文字、工具已调用或回读超时都不够。
function doubaoVideoUnchargedTask(replies) {
  let failed
  let submissions = 0
  for (const reply of replies) {
    doubaoCheckCommerce(reply)
    const blocks = reply.content_block || []
    if (reply.ext?.is_finish !== '1' || blocks.some((b) => doubaoBlockCreations(b).length)) return
    const text = blocks
      .map((b) => b.content?.text_block?.text || '')
      .join('')
      .trim()
    if (
      /限频|频控|频率限制|请求过于密集|审核|违规|验证|未授权|禁止重试|不要重试|不可重试/.test(text)
    )
      return
    const tools = doubaoWorkMetadata(reply.ext?.ai_creation_tool_list)
    if (!Array.isArray(tools) || tools.length !== 1) return
    const tool = tools[0]
    if (tool?.tool_name !== 'video_generation' || tool.file_type !== 'video') return
    // 工具已受理的同一条回复可能保留已结束的询问卡。活动卡或单独的询问不能重试。
    const asks = blocks.filter((b) => b.content?.interaction_ask_block)
    if (asks.length) {
      const card = asks[0].content.interaction_ask_block
      const q = card.questions?.[0]
      if (
        tool.status !== 4 ||
        asks.length !== 1 ||
        card.status !== 3 ||
        card.questions?.length !== 1 ||
        q?.type !== 1 ||
        q.title !== '确认是否生成视频？本次预计消耗额度暂时无法预估，是否确认生成？' ||
        q.description ||
        q.options?.length !== 2 ||
        q.options.some((o) => o.description || o.action_type) ||
        !q.options.some((o) => o.label === '确认生成') ||
        !q.options.some((o) => o.label === '暂不生成') ||
        !blocks.some((b) => b.content?.generic_tool_block?.tool_name === 'video_generation')
      )
        return
    }
    if (tool.status === 4 && !tool.failure_reason) {
      submissions++
      continue
    }
    if (
      failed ||
      tool.status !== 5 ||
      tool.failure_reason !== 'tool_failed' ||
      !/^\d{1,24}$/.test(tool.task_id) ||
      text !== '视频生成失败，请稍后重试。本次未消耗视频生成额度。'
    )
      return
    failed = tool.task_id
  }
  if (submissions === 1) return failed
}

// 助手正文结束不等于异步视频结束。表述已提交时只读等待，既不视作成片也不补发。
function doubaoVideoPending(reply) {
  if (reply.ext?.use_creation === '1' || reply.ext?.ai_creation_tool_list) return true
  return (reply.content_block || []).some(
    (block) =>
      block.content?.generic_tool_block?.tool_name === 'video_generation' ||
      doubaoBlockCreations(block).some((item) => item.video?.vid) ||
      /已.{0,15}提交.{0,20}(?:视频|任务)|(?:视频|任务).{0,12}(?:生成中|正在生成|已提交|排队中|已受理)|正在生成(?:中|视频)/.test(
        // “没有已提交的任务”不是提交回执，其他句子的进度信息仍然有效。
        (block.content?.text_block?.text || '').replace(
          /(?:没有|并无|不存在|(?:无法|不能)取回)已经?提交/g,
          ''
        )
      )
  )
}

function doubaoVideoReadQuestions(session, conversationId, replies, options) {
  let waiting = false
  for (const reply of replies) {
    const blocks = reply.content_block || []
    const asks = blocks.filter((b) => b.content?.interaction_ask_block)
    if (!asks.length) continue
    waiting = true
    if (!asks.some((b) => b.content.interaction_ask_block.status === 1)) continue
    const text = blocks.map((b) => b.content?.text_block?.text || '').join('\n')
    doubaoVideoHandleQuestions(session, { conversationId, blocks: asks, text }, options)
  }
  return waiting
}
