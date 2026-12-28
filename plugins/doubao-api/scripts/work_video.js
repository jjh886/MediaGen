// 额度确认只允许原规格的单条生成。规格澄清另行核对，不等同于同意扣款。
function doubaoVideoApproval(question, state, options) {
  const title = question.title || ''
  const choices = question.options || []
  const yes = choices.find((o) => o.label === '确认生成')
  const no = choices.find((o) => o.label === '暂不生成')
  const plan = state.text
    .toLowerCase()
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
    /^确认是否生成视频[？?](?:(?:本次)?额度(?:预估)?工具(?:当前|暂时|暂)?不可用[，,。]?(?:暂无法预估消耗[，,])?实际(?:消耗|扣费)以生成(?:结果|后扣费|后实际扣费)(?:与额度计算)?为准[，,。]?(?:仅使用订阅额度)?|本次预计消耗\s*\d+(?:\.\d+)?\s*(?:点|订阅|免费|团队订阅)\s*(?:点|额度)?)?[。？?]?$/.test(
      title
    )
  const matches = (pattern, value) => {
    const specs = plan.match(pattern) || []
    return specs.length > 0 && specs.every((x) => x === value)
  }
  if (
    choices.length !== 2 ||
    !yes?.option_id ||
    !no?.option_id ||
    yes.option_id === no.option_id ||
    choices.some((o) => o.description || o.action_type) ||
    !titleOk ||
    !modelOK ||
    !matches(/\d+:\d+/g, options.ratio) ||
    !matches(/\d{3,4}p/g, options.resolution) ||
    !matches(/\d+条/g, '1条') ||
    !matches(/\d+(?:\.\d+)?秒/g, options.duration + '秒') ||
    /充值|额外付费|购买|升级套餐|修改规格|素材缺失|未找到|更换模型|开通|支付|人民币|现金|银行卡|验证码/.test(
      plan
    )
  )
    return null
  return yes.option_id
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

// 只改发送给工作工具的规格声明。分镜时间轴、镜头时长和引号内的台词保持原样。
function doubaoVideoInstruction(prompt, options) {
  const { model, duration, resolution, ratio } = options
  const body = prompt
    .split(/(“[^”]*”|「[^」]*」|"[^"\n]*")/g)
    .map((part, index) => {
      if (index % 2) return part
      return part
        .replace(
          /\b(?:doubao-api-)?seedance[ _.-]*v?2[._-][056](?:[ _.-]*(?:flash|fast|mini|pro|std))?(?![a-z0-9])/gi,
          model
        )
        .replace(
          /(^|[^\w.\-])2[._-][056][ _.-]*(?:flash|fast|mini|pro|std)(?![a-z0-9])/gi,
          '$1' + model
        )
        .replace(/((?:模型(?:版本)?|生成版本|^版本)[ ：:=]*)2\.[056](?![\w.])/gm, '$1' + model)
        .replace(
          /((?:总时长|总片长|成片时长|视频时长|全片时长|视频长度|全片|片长|^时长|生成(?:一条|一段)?(?= *\d+ *(?:秒|s)(?:的)?视频))[ \t:：=为约]*)(\d+(?:\.\d+)?) *(?:秒|s\b)/gim,
          (_, field) => field + duration + '秒'
        )
        .replace(
          /(^|[\s，,｜|：:])(\d+(?:\.\d+)?) *(?:秒|s) *(?=[·•｜|,，] *(?:共)?\d+ *(?:个)?镜)/gim,
          (_, prefix) => prefix + duration + '秒'
        )
        .replace(
          /((?:分辨率|清晰度)[ \t:：=为]*)(?:\d{3,4}p|[248]k)\b/gi,
          (_, field) => field + resolution
        )
        .replace(
          /((?:画幅(?:比例)?|画面比例|宽高比|视频比例|^比例)[ \t:：=为]*)\d+ *[:：] *\d+/gm,
          (_, field) => field + ratio
        )
    })
    .join('')
  return [
    '调用 video_generation 直接生成一条视频。',
    '',
    '模型：' + model,
    '时长：' + duration + '秒',
    '分辨率：' + resolution,
    '比例：' + ratio,
    '',
    '以上参数为最终指定参数，优先级最高，不允许修改。忽略以下创作内容中与上述参数冲突的模型、时长、分辨率和比例要求。若分镜总时长不一致，按指定时长等比例调整分镜节奏，保留原有剧情、台词、人物和镜头顺序。',
    '',
    '直接调用工具生成，无需询问、确认或提供备选方案。',
    '',
    '创作内容：',
    body,
  ].join('\n')
}

function doubaoVideoSpecChoice(question, options, answered) {
  const title = question.title || ''
  const topic = String(title).split(/[？?。\n]/)[0]
  if (
    /音频|配乐|参考视频|素材|镜头时长|分镜时长|字幕|单镜|分段|首帧|尾帧|分辨率|画幅|比例/.test(
      topic
    )
  )
    return null
  const duration = /时长|片长|秒数|多少秒/.test(topic)
  const model = /模型|型号/.test(topic) || (!duration && /版本/.test(topic))
  const field = model ? 'model' : 'duration'
  if (model === duration || answered.has(field)) return null
  // 仅匹配选项标题里的完整规格，不根据序号、描述或另一个选项推断。
  const matches = question.options.filter((option) => {
    const label = String(option.label || '')
      .toLowerCase()
      .replace(/[\s`*]/g, '')
      .replace(/^(?:按|使用|选择|采用|以|保持|指定|生成)(?:开头|正文)?(?:指定|要求)?的?[:：]?/, '')
      .replace(
        /(?:为准|生成|[（(](?:推荐|按(?:开头|正文)(?:指定|要求)?|等比(?:调整|拉伸|缩放)(?:分镜)?)[）)])$/,
        ''
      )
    if (model) {
      const m = label.match(
        /^(?:seedance[_.-]?)?v?(\d)[_.-](\d)(?:[_.-]?(flash|fast|mini|pro|std))?$/
      )
      return m && ['seedance', ...m.slice(1).filter(Boolean)].join('-') === options.model
    }
    const seconds = label.match(/^(\d+(?:\.0+)?)(?:秒|s)$/)
    return seconds && Number(seconds[1]) === options.duration
  })
  if (matches.length !== 1) return null
  const choice = matches[0]
  const context = [title, question.description, choice.description].join(' ')
  if (
    /充值|付费|购买|开通|升级套餐|支付|人民币|现金|银行卡|验证码|人机验证|授权|合规|缺少|缺失|未找到|忽略素材|舍弃|删减|去掉|截断|更换模型|不支持|额外扣费|多条|拆分生成/.test(
      context
    )
  )
    return null
  answered.add(field)
  return choice.option_id
}

function doubaoWorkConfirm(session, state, options) {
  const refuse = () => {
    throw new Error('generation_requires_confirmation: 请在豆包工作核对这次生成的参数或参考素材')
  }
  for (const block of Object.values(state.blocks)) {
    const card = block.content?.interaction_ask_block
    if (!card || card.status !== 1 || !card.clarify_id || !card.questions?.length) continue
    const saved = host.checkpoint() || {}
    if (saved.ask_id === card.clarify_id || saved.spec_ask_ids?.includes(card.clarify_id)) continue
    if (
      !state.conversationId ||
      saved.conversation_id !== state.conversationId ||
      !Array.isArray(card.questions) ||
      card.questions.length > 2 ||
      saved.ask_id
    )
      refuse()
    const approval =
      card.questions.length === 1 && /^确认是否生成视频/.test(card.questions[0]?.title)
    const answered = new Set(saved.spec_fields || [])
    const ids = new Set()
    // 一张卡全部匹配成功后才回传，避免部分选择误确认其他事项。
    const questions = card.questions.map((question) => {
      const choices = question?.options
      if (
        question?.type !== 1 ||
        !question.question_id ||
        ids.has(question.question_id) ||
        !Array.isArray(choices) ||
        choices.length < 2 ||
        choices.some((o) => !o?.option_id || o.action_type) ||
        new Set(choices.map((o) => o.option_id)).size !== choices.length
      )
        refuse()
      ids.add(question.question_id)
      const id = approval
        ? doubaoVideoApproval(question, state, options)
        : doubaoVideoSpecChoice(question, options, answered)
      if (!id) refuse()
      const answer = { question_id: question.question_id, status: 2, selected_option_ids: [id] }
      return { ...question, answer }
    })
    // 规格选择和单条生成确认分别去重，断流后只恢复原会话。
    const update = approval
      ? { ask_id: card.clarify_id }
      : {
          spec_ask_ids: [...(saved.spec_ask_ids || []), card.clarify_id],
          spec_fields: [...answered],
        }
    host.checkpoint({ ...saved, ...update })
    doubaoSendVideoAnswer(session, card, questions)
  }
}
