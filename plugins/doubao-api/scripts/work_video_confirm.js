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
    const answer = doubaoCheckVideoConfirmation(card, state.text, options, saved)
    host.checkpoint({ ...saved, ask_id: card.clarify_id })
    doubaoSendVideoAnswer(session, card, [{ ...question, answer }])
  }
}

function doubaoCheckVideoConfirmation(card, text, options, saved, cli = false) {
  const question = card.questions[0]
  const title = question.title || ''
  const choices = question.options || []
  const yes = choices.find((o) => o.label === '确认生成')
  const no = choices.find((o) => o.label === '暂不生成')
  const plan = text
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
    (cli &&
      (title === '确认是否生成视频？本次预计消耗无法计算，额度类型暂无法确认。' ||
        title === '确认是否生成视频？本次预计消耗额度暂时无法预估，是否确认生成？' ||
        title ===
          '确认是否生成视频？额度预估工具当前不可用，' +
            options.model.replace(/-(\d)-(\d)/, '-$1.$2') +
            ' 为会员模型、会消耗更多额度，实际扣费以生成结果为准。' ||
        title === '确认是否生成视频？当前无法估算本次消耗，额度类型暂无法确认。')) ||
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
    /充值|额外付费|购买|升级套餐|修改规格|素材缺失|缺少素材|缺少参考|未找到|更换模型|开通|支付|人民币|现金|银行卡|验证码|人机验证|授权|合规/.test(
      plan + (question.description || '')
    )
  )
    throw new Error('generation_requires_confirmation: 请在豆包工作核对这次生成的参数或参考素材')
  return {
    question_id: question.question_id,
    status: 2,
    selected_option_ids: [yes.option_id],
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
