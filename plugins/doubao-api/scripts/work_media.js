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

// 视频只表达创作需求和规格，由工作模式调度，不附加商店技能链接。
function doubaoVideoInstruction(options) {
  return `使用工作模式，生成一条视频，${options.resolution}，${options.duration} 秒，比例 ${options.ratio}，模型 ${options.model}。正文如有冲突，以开头参数为准，分镜按总时长等比调整。\n`
}

function doubaoWorkPayload(prompt, selected, options, references) {
  const video = selected.kind === 'video'
  const skillName = video ? undefined : 'doubao-creative-design'
  const action = video
    ? doubaoVideoInstruction(options)
    : `给我生成${options.count || 1}张图片，比例 ${options.ratio}，模型 ${selected.work}。\n[创意设计](skill://${skillName}?type=2&id=344492585218)\n`
  const instruction = action + prompt.replace(/[。！？]+$/, '') + '。直接生成，不要询问。'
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

// 只认平台明确标注的推荐，不把第一项、默认焦点或回车图标当成推荐。
function doubaoVideoRecommended(question, option) {
  const flag = option.is_recommended ?? option.is_recommend ?? option.recommended
  const marked =
    /^(?:推荐(?:$|[：:，,\s])|[（(【\[]推荐[）)】\]])|(?:[（(【\[]推荐[）)】\]]|\s推荐)$/
  return (
    flag === true ||
    flag === 1 ||
    question.recommended_option_id === option.option_id ||
    [option.label, option.tag, option.description].some(
      (value) => typeof value === 'string' && marked.test(value.trim())
    )
  )
}

function doubaoVideoChoiceValue(option, field) {
  const label = String(option.label || '')
    .toLowerCase()
    .replace(/^(?:推荐[：:\s]+|[（(【\[]推荐[）)】\]])|(?:[（(【\[]推荐[）)】\]]|\s推荐)$/g, '')
    .replace(/[\s`*]/g, '')
    .replace(/^(?:按|使用|选择|采用|以|保持|指定|生成)(?:开头|正文)?(?:指定|要求)?的?[:：]?/, '')
    .replace(
      /(?:为准|生成|[（(](?:按(?:开头|正文)(?:指定|要求|参数)?|按\d+镜卡点|等比(?:调整|拉伸|缩放)(?:分镜)?)[）)])$/,
      ''
    )
  if (field === 'ratio') return label.replace('：', ':')
  if (field === 'resolution') return label
  if (field === 'model') {
    const m = label.match(
      /^(?:seedance[_.-]?)?v?(\d)[_.-](\d)(?:[_.-]?(flash|fast|mini|pro|std))?$/
    )
    if (!m) return null
    const key = ['seedance', ...m.slice(1).filter(Boolean)].join('-')
    return Object.values(DOUBAO_MEDIA_MODELS).some(
      (item) => item.kind === 'video' && item.work === key
    )
      ? key
      : null
  }
  const seconds = label.match(/^(\d+(?:\.0+)?)(?:秒|s)$/)
  return seconds ? Number(seconds[1]) : null
}

function doubaoVideoSpecChoice(question, options, decisions) {
  const title = question.title || ''
  const topic = String(title).split(/[？?。\n]/)[0]
  if (/音频|配乐|参考|素材|镜头|分镜|字幕|单镜|分段|首帧|尾帧/.test(topic)) return null
  const fields = []
  if (/时长|片长|秒数|多少秒/.test(topic)) fields.push('duration')
  if (/分辨率|清晰度/.test(topic)) fields.push('resolution')
  if (/画幅|宽高比|画面比例|视频比例|^比例/.test(topic)) fields.push('ratio')
  if (/模型|型号/.test(topic) || (!fields.length && /版本/.test(topic))) fields.push('model')
  const [field] = fields
  if (fields.length !== 1 || !options[field] || Object.hasOwn(decisions, field)) return null
  // 推荐只在符合所选规格的选项之间生效，不能覆盖用户提交的参数。
  const matches = question.options.filter(
    (o) => doubaoVideoChoiceValue(o, field) === options[field]
  )
  const recommended = matches.filter((o) => doubaoVideoRecommended(question, o))
  const choice =
    recommended.length === 1 ? recommended[0] : matches.length === 1 ? matches[0] : null
  if (!choice) return null
  const context = [title, question.description, choice.description].join(' ')
  if (
    /充值|付费|购买|开通|升级套餐|支付|人民币|现金|银行卡|验证码|人机验证|授权|合规|缺少|缺失|未找到|忽略素材|舍弃|删减|去掉|截断|更换模型|不支持|额外扣费|多条|拆分生成/.test(
      context
    )
  )
    return null
  decisions[field] = options[field]
  return choice.option_id
}

// 只接受与原任务四项参数一致的单选题。整张卡逐题核对，不能只提交其中一部分。
function doubaoVideoSpecAnswers(card, options, saved) {
  if (!Array.isArray(card.questions) || card.questions.length > 4) return null
  const decisions = { ...saved.spec_decisions }
  const questions = []
  for (const question of card.questions) {
    const choices = question?.options
    if (
      question?.type !== 1 ||
      !question.question_id ||
      questions.some((q) => q.question_id === question.question_id) ||
      !Array.isArray(choices) ||
      choices.length < 2 ||
      choices.some((o) => !o?.option_id || o.action_type) ||
      new Set(choices.map((o) => o.option_id)).size !== choices.length
    )
      return null
    const id = doubaoVideoSpecChoice(question, options, decisions)
    if (!id) return null
    const answer = { question_id: question.question_id, status: 2, selected_option_ids: [id] }
    questions.push({ ...question, answer })
  }
  if (Object.keys(decisions).some((field) => decisions[field] !== options[field])) return null
  return { questions, decisions }
}

function doubaoWorkConfirm(session, state, options) {
  for (const block of Object.values(state.blocks)) {
    const card = block.content?.interaction_ask_block
    if (!card || card.status !== 1 || !card.clarify_id || !card.questions?.length) continue
    const saved = host.checkpoint() || {}
    if (saved.ask_id === card.clarify_id || saved.spec_ask_ids?.includes(card.clarify_id)) continue
    if (!state.conversationId || saved.conversation_id !== state.conversationId)
      throw new Error('generation_requires_confirmation: 请在豆包工作核对这次生成的参数或参考素材')
    const specs = doubaoVideoSpecAnswers(card, options, saved)
    if (specs) {
      host.checkpoint({
        ...saved,
        spec_ask_ids: [...(saved.spec_ask_ids || []), card.clarify_id],
        spec_decisions: specs.decisions,
      })
      doubaoSendVideoAnswer(session, card, specs.questions)
      continue
    }
    // 规格澄清不代表扣点确认，仍按原规则单独核对。
    const question = card.questions[0]
    const title = question.title || ''
    const choices = question.options || []
    const yes = choices.find((o) => o.label === '确认生成')
    const no = choices.find((o) => o.label === '暂不生成')
    const plan = state.text
      .toLowerCase()
      // 保留参数行的分隔，避免“比例 16:9”与下一行“条数 1 条”拼成“9条”。
      .replace(/(?:^|[\r\n]+)[ \t]*(?:[-+*•][ \t]+)?/g, '，')
      .replace(/[`*\s|]/g, '')
      .replace(/：/g, ':')
    const modelNames =
      plan.match(/seedance[_.-]?v?\d[_.-]\d(?:[_.-]?(?:fast|flash|mini|pro|std))?/g) || []
    const modelOK =
      modelNames.length > 0 &&
      modelNames.every(
        (name) =>
          name
            .replace(/^seedance[_.-]?v?/, 'seedance-')
            .replace(/[_.]/g, '-')
            .replace(/(\d)(flash|fast|mini|pro|std)$/, '$1-$2') === options.model
      )
    const titleOk =
      title === '确认是否生成视频？本次预计消耗以实际生成扣费为准（额度计算工具暂不可用）。' ||
      title === '确认是否生成视频？本次预计消耗以生成时实际计费为准。' ||
      /^确认是否生成视频[？?](?:(?:本次)?额度(?:预估)?工具(?:当前|暂时|暂)?不可用[，,。]?(?:未取得预估消耗数值|(?:暂无法预估消耗[，,])?实际(?:消耗|扣费)以生成(?:结果|后扣费|后实际扣费)(?:与额度计算)?为准[，,。]?(?:仅使用订阅额度)?)|本次预计消耗\s*\d+(?:\.\d+)?\s*(?:点|订阅|免费|团队订阅)\s*(?:点|额度)?)?[。？?]?$/.test(
        title
      )
    const matches = (pattern, value) => {
      const specs = plan.match(pattern) || []
      return specs.length > 0 && specs.every((x) => x === value)
    }
    // 分镜或参考音频也可能出现所选秒数，不能据此确认另一个总时长。
    const totals = [
      ...plan.matchAll(
        /(?:总时长|成片时长|视频时长|片长|(?:^|[，,。；;])时长)[:为]?(\d+(?:\.\d+)?)秒/g
      ),
    ]
    const durationOK = totals.length
      ? totals.every((m) => Number(m[1]) === options.duration)
      : matches(/\d+(?:\.\d+)?秒/g, options.duration + '秒')
    if (
      saved.ask_id ||
      card.questions.length !== 1 ||
      question.type !== 1 ||
      !question.question_id ||
      choices.length !== 2 ||
      !yes?.option_id ||
      !no?.option_id ||
      yes.option_id === no.option_id ||
      choices.some((o) => o.description || o.action_type) ||
      !titleOk ||
      !modelOK ||
      !matches(/\d+:\d+/g, options.ratio) ||
      !matches(/\d{3,4}p/g, options.resolution) ||
      !matches(/\d+条(?!数)/g, '1条') ||
      !durationOK ||
      /充值|额外付费|购买|升级套餐|修改规格|素材缺失|缺少素材|缺少参考|未找到|更换模型|开通|支付|人民币|现金|银行卡|验证码/.test(
        plan
      )
    )
      throw new Error('generation_requires_confirmation: 请在豆包工作核对这次生成的参数或参考素材')
    const answer = {
      question_id: question.question_id,
      status: 2,
      selected_option_ids: [yes.option_id],
    }
    host.checkpoint({ ...saved, ask_id: card.clarify_id })
    doubaoSendVideoAnswer(session, card, [{ ...question, answer }])
  }
}

function doubaoSendVideoAnswer(session, card, questions) {
  const completed = { ...card, status: 2, questions }
  doubaoRequest(
    session,
    '/alice/office/tool_local/upload_ask_human_result',
    {
      ask_human_result: {
        tool_call_id: card.clarify_id,
        InteractionAsk: { interaction_ask_block_json: JSON.stringify(completed) },
      },
    },
    'POST',
    15000
  )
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
      messages = doubaoHistory(session, conversationId)
    } catch (error) {
      if (
        !video ||
        !/unexpected EOF|connection reset|timed? ?out|HTTP 50[234]/i.test(error?.message)
      )
        throw error
      // 只重读原会话，不重传素材或重新创建任务。
      host.sleep(5000)
      continue
    }
    const { user, replies } = doubaoWorkTurn(messages, localId)
    if (video && replies.some(doubaoVideoPending)) pending = true
    if (video && !pending && doubaoVideoNoTool(messages, user, replies, options.model)) {
      doubaoVideoResumeTool(session, conversationId, options, input)
      localId = host.checkpoint().local_message_id
      finishedAt = undefined
      continue
    }
    const creations = doubaoWorkCreations(replies, selected, count)
    if (creations) return creations
    const waiting =
      selected.kind === 'video' &&
      doubaoVideoReadQuestions(session, conversationId, replies, options)
    if (!pending && !waiting && replies.some((m) => m.ext?.is_finish === '1')) {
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
  if (!conversationId && saved.phase === 'submitting')
    throw new Error('PROVIDER_SUBMISSION_UNKNOWN: 工作任务提交状态未知，不能重复提交')
  const session = apiSessionRead(ctx)
  doubaoRequireVerified(session)
  doubaoStartHeartbeats(session)
  const input = { ctx, prompt, selected }
  if (!conversationId) {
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
  const items = doubaoWorkWait(session, conversationId, selected, options, input)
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
