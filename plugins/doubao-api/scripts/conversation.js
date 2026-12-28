let doubaoUuidNode

function doubaoRandomBytes(length) {
  const value = host.call('crypto.random_base64url', { bytes: length }).value
  if (typeof value !== 'string') throw new Error('invalid_response: 随机字节回执无效')
  const text = value.replace(/-/g, '+').replace(/_/g, '/')
  return host.call('crypto.base64_decode_latin1', {
    text: text.padEnd(Math.ceil(text.length / 4) * 4, '='),
  }).value
}

function doubaoLocalConversationId() {
  const bytes = doubaoRandomBytes(16)
  if (typeof bytes !== 'string' || bytes.length !== 16)
    throw new Error('invalid_response: 会话随机字节无效')
  return (
    'local_' +
    bytes
      .split('')
      .map((char) => char.charCodeAt(0))
      .join('')
      .slice(0, 16)
  )
}

function doubaoMessageId() {
  if (!doubaoUuidNode) {
    const bytes = doubaoRandomBytes(6)
    if (typeof bytes !== 'string' || bytes.length !== 6)
      throw new Error('invalid_response: UUID 节点随机字节无效')
    const node = String.fromCharCode(bytes.charCodeAt(0) | 1) + bytes.slice(1)
    doubaoUuidNode = host.call('crypto.base64_encode_latin1', { text: node }).value
  }
  return host.call('crypto.uuid_v1', { node_base64: doubaoUuidNode }).value
}

// 新建、续接、媒体任务共用豆包工作协议。调度模型与生成工具的型号分开指定。
function doubaoPayload(prompt, options = {}) {
  const init = { need_ack_conversation: true }
  const separateAttachments = options.references?.length && !options.inlineReferences
  const collectionId = separateAttachments ? apiTextUuid() : ''
  const model = {
    model_item_key: '9',
    mode_id: '3',
    reasoning_effort: options.reasoning === 'none' ? '3' : '4',
  }
  const ext = {
    agent_mode: '1',
    use_deep_think: '10001',
    is_finish: '1',
    conversation_init_option: JSON.stringify(init),
    commerce_credit_config_enable: '0',
  }
  const payload = {
    client_meta: {
      local_conversation_id: options.conversationId || doubaoLocalConversationId(),
      conversation_id: '',
      bot_id: '7338286299411103781',
      last_section_id: '',
      last_message_index: null,
      local_permissions: [
        'ACCESS_COARSE_LOCATION',
        'ACCESS_FINE_LOCATION',
        'ACCESS_BACKGROUND_LOCATION',
      ].map((permission_name) => ({ permission_name, status: 3 })),
    },
    messages: [
      {
        local_message_id:
          (options.inlineReferences && options.reference_message_id) || doubaoMessageId(),
        message_status: 0,
        content_block: [
          ...(options.inlineReferences ? options.references : []),
          {
            block_type: 10000,
            block_id: apiTextUuid(),
            parent_id: '',
            meta_info: [],
            append_fields: [],
            content: {
              text_block: { text: prompt, icon_url: '', icon_url_dark: '', summary: '' },
              pc_event_block: '',
            },
          },
        ],
      },
    ],
    option: {
      send_message_scene: '',
      create_time_ms: Date.now(),
      collect_id: collectionId,
      is_audio: false,
      answer_with_suggest: false,
      tts_switch: false,
      need_deep_think: 10001,
      click_clear_context: false,
      from_suggest: false,
      is_regen: false,
      is_replace: false,
      is_from_click_option: false,
      is_from_click_softlink: false,
      disable_sse_cache: false,
      select_text_action: '',
      is_select_text: false,
      resend_for_regen: false,
      scene_type: 0,
      unique_key: apiTextUuid(),
      start_seq: 0,
      need_create_conversation: true,
      conversation_init_option: init,
      regen_query_id: [],
      edit_query_id: [],
      regen_instruction: '',
      no_replace_for_regen: false,
      message_from: 0,
      shared_app_name: '',
      shared_app_id: '',
      sse_recv_event_options: { support_chunk_delta: true },
      support_lazy_fetch_stream: true,
      is_ai_playground: false,
      is_old_user: true,
      recovery_option: {
        is_recovery: false,
        req_create_time_sec: Math.floor(Date.now() / 1000),
        append_sse_event_scene: 0,
      },
      message_storage_type: 0,
      related_deleted_message_ids: {},
      connector_info_list: [],
      agent_mode: 1,
      conversation_mode: 2,
      conversation_init_ext: model,
      model_config: {
        model_item_key: model.model_item_key,
        model_extra_params: { memory_profile: '256k', total_window_size: '256000' },
        reasoning_effort: Number(model.reasoning_effort),
      },
      aggregate_params: {
        mention_skill_list: options.skillName ? JSON.stringify([options.skillName]) : '[]',
        mention_plugin_list: '[]',
        mention_ext: options.skillName ? '[{"skill":1}]' : '[{}]',
        provider_id: '',
        ...model,
        conversation_mode: '2',
        agent_mode: '1',
      },
      ext,
    },
    user_context: [],
    ext: {
      ...ext,
      sub_conv_firstmet_type: '1',
      collection_id: collectionId,
      conversation_init_option: JSON.stringify({ project_id: '', ...init }),
    },
  }
  if (separateAttachments)
    payload.messages.unshift({
      local_message_id: options.reference_message_id,
      message_status: 0,
      content_block: options.references,
    })
  return payload
}

function doubaoStreamState() {
  return {
    text: '',
    blocks: {},
    lastTextBlock: '',
    finished: false,
    conversationId: '',
    messageIds: [],
    legacyMessageId: '',
    legacyText: '',
  }
}

function doubaoLegacyText(content) {
  if (Number(content?.content_type) !== 1 || typeof content.content !== 'string') return ''
  let value
  try {
    value = JSON.parse(content.content)
  } catch (_) {
    throw new Error('invalid_response: 豆包正文不是有效 JSON')
  }
  return typeof value?.text === 'string' ? value.text : ''
}

function doubaoConsumeLegacyText(state, text, append, onText) {
  const previous = state.legacyText
  if (!append && !text.startsWith(previous))
    throw new Error('generation_incomplete: 豆包已输出文本被改写，请恢复原会话')
  const delta = append ? text : text.slice(previous.length)
  state.legacyText = append ? previous + text : text
  state.text += delta
  if (delta && onText) onText(delta)
}

function doubaoIsAnswerBlock(block, blocks) {
  if (Number(block?.block_type) !== 10000) return false
  const visited = new Set()
  while (block.parent_id) {
    if (visited.has(block.parent_id)) return false
    visited.add(block.parent_id)
    block = blocks[block.parent_id]
    if (!block || Number(block.block_type) === 10040 || block.content?.thinking_block) return false
  }
  return true
}

function doubaoConsume(state, event, onText, session) {
  const data = apiSessionEventData(event)
  if (event.event === 'STREAM_ERROR') {
    if (!state.conversationId && Number(data.error_code) === 710022004)
      host.checkpoint({ ...host.checkpoint(), phase: 'ready' })
    doubaoCheckError({ ...data, code: data.error_code, message: data.error_msg }, session)
    throw new Error('platform_rejected: 豆包生成被拒绝')
  }
  doubaoCheckError(data, session)
  if (event.event === 'SSE_ERROR') throw new Error('platform_rejected: 豆包拒绝生成')
  if (data.ack_client_meta?.conversation_id) {
    state.conversationId = data.ack_client_meta.conversation_id
    host.checkpoint({
      ...host.checkpoint(),
      phase: 'accepted',
      conversation_id: state.conversationId,
    })
  }
  if (event.event === 'CHUNK_DELTA' && typeof data.text === 'string') {
    const block = state.blocks[state.lastTextBlock]
    if (!block) throw new Error('invalid_response: 豆包文本增量缺少所属区块')
    block.content.text_block.text = (block.content.text_block.text || '') + data.text
    if (doubaoIsAnswerBlock(block, state.blocks)) {
      state.text += data.text
      if (onText) onText(data.text)
    }
  }
  const acceptBlocks = (blocks) => {
    for (const block of blocks || []) {
      const text = block.content?.text_block?.text
      const previous = state.blocks[block.block_id]
      const append = block.patch_type === 1
      const oldText = previous?.content?.text_block?.text || ''
      if (block.content && Object.keys(block.content).length) {
        state.blocks[block.block_id] = {
          ...previous,
          ...block,
          content: { ...previous?.content, ...block.content },
        }
        if (block.content.text_block)
          state.blocks[block.block_id].content.text_block.text = append
            ? oldText + (text || '')
            : (text ?? oldText)
      }
      if (block.content?.text_block) state.lastTextBlock = block.block_id
      if (
        typeof text === 'string' &&
        doubaoIsAnswerBlock(state.blocks[block.block_id], state.blocks)
      ) {
        if (!append && !text.startsWith(oldText))
          throw new Error('generation_incomplete: 豆包已输出文本被改写，请恢复原会话')
        const delta = append ? text : text.slice(oldText.length)
        state.text += delta
        if (onText && delta) onText(delta)
      }
    }
  }
  if (event.event === 'STREAM_MSG_NOTIFY') {
    doubaoCheckCommerce(data.content)
    if (data.meta?.message_id) state.messageIds.push(data.meta.message_id)
    if (Number(data.meta?.user_type) === 2 && Number(data.content?.content_type) === 1) {
      state.legacyMessageId = data.meta.message_id
      state.legacyText = ''
      doubaoConsumeLegacyText(state, doubaoLegacyText(data.content), false, onText)
    }
    acceptBlocks(data.content?.content_block)
  }
  if (event.event === 'STREAM_CHUNK') {
    for (const patch of data.patch_op || []) {
      if (patch.patch_object === 1) acceptBlocks(patch.patch_value?.content_block)
      if (
        patch.patch_object === 102 &&
        data.message_id === state.legacyMessageId &&
        [1, 2].includes(patch.patch_type)
      )
        doubaoConsumeLegacyText(
          state,
          doubaoLegacyText({ content_type: 1, content: patch.patch_value?.content }),
          patch.patch_type === 1,
          onText
        )
    }
  }
  if (event.event === 'SSE_REPLY_END' && data.end_type >= 2) state.finished = true
}

function doubaoSubmit(session, payload, onText, onEvent) {
  const state = doubaoStreamState()
  state.conversationId = payload.client_meta.conversation_id || ''
  host.checkpoint({
    ...host.checkpoint(),
    phase: 'submitting',
    ...(payload.client_meta.conversation_id
      ? { conversation_id: payload.client_meta.conversation_id }
      : {}),
    local_message_id: payload.messages.at(-1)?.local_message_id,
  })
  const request = doubaoSignedRequest(session, '/chat/completion', payload, 'POST', {
    accept: 'text/event-stream',
    'agw-js-conv': 'str, str',
    'last-event-id': 'undefined',
    'x-flow-trace': doubaoFlowTrace(),
  })
  let receivedHeaders = false
  const response = apiSessionRequireOk(
    host.stream(
      'http.sse_request',
      {
        ...request,
        timeout_ms: onText ? 10800000 : 900000,
        include_sse_metadata: true,
        include_http_metadata: true,
        collect_body: true,
        idle_interval_ms: 1000,
      },
      (event) => {
        if (event.type === 'http_response') {
          receivedHeaders = true
          doubaoRefreshSecurity(session, event, '/chat/completion')
          return
        }
        session.securityRuntime?.tick()
        doubaoHeartbeatTick(session)
        if (event.type === 'http_idle') return null
        doubaoConsume(state, event, onText, session)
        if (onEvent) onEvent(state, event)
      }
    ),
    '豆包生成失败'
  )
  if (!receivedHeaders) doubaoRefreshSecurity(session, response, '/chat/completion')
  else {
    session.securityRuntime.finish(response)
    doubaoPersistSecurityStorage(session)
  }
  if (!state.finished) throw new Error('generation_incomplete: 豆包事件流提前结束')
  if (!state.conversationId) throw new Error('PROVIDER_SUBMISSION_UNKNOWN: 豆包未返回会话编号')
  return state
}

function doubaoContinuationPayload(conversation, prompt, options = {}) {
  if (
    !/^\d+$/.test(String(conversation?.conversation_id || '')) ||
    !/^\d+$/.test(String(conversation.last_section_id || '')) ||
    !Number.isSafeInteger(Number(conversation.latest_index))
  )
    throw new Error('invalid_response: 豆包原会话缺少继续生成所需信息')
  const payload = doubaoPayload(prompt, {
    ...options,
    conversationId: String(conversation.conversation_id),
  })
  delete payload.client_meta.local_conversation_id
  Object.assign(payload.client_meta, {
    conversation_id: String(conversation.conversation_id),
    last_section_id: String(conversation.last_section_id),
    last_message_index: Number(conversation.latest_index),
  })
  payload.option.need_create_conversation = false
  delete payload.option.conversation_init_option
  delete payload.option.conversation_init_ext
  delete payload.option.ext.conversation_init_option
  delete payload.ext.sub_conv_firstmet_type
  delete payload.ext.conversation_init_option
  return payload
}

function doubaoBlockCreations(block) {
  const content = block?.content
  const cards = content?.rich_media_layout_block?.media
  const creations = content?.creation_block?.creations
  return [
    ...(Array.isArray(creations) ? creations : []),
    ...(Array.isArray(cards) ? cards.map((m) => m?.creation) : []),
  ].filter((c) => c?.image || c?.video)
}

function doubaoCreations(state) {
  return Object.values(state.blocks).flatMap(doubaoBlockCreations)
}
