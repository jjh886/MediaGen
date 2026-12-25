function codexFetchModels(ctx, auth) {
  return host.call('http.request', {
    method: 'GET',
    url: 'https://chatgpt.com/backend-api/codex/models?client_version=' + CODEX_UPSTREAM_VERSION,
    headers: codexUpstreamHeaders(
      codexAccessToken(auth),
      codexAccountId(auth),
      'application/json',
      ctx
    ),
    fingerprint: 'none',
    timeout_ms: 30000,
  })
}

function codexAccountCapabilities(item) {
  const levels = Array.isArray(item.supported_reasoning_levels)
    ? item.supported_reasoning_levels.map((level) =>
        typeof level === 'string' ? level : level?.effort
      )
    : CODEX_TEXT_EFFORTS[item.slug]
  const efforts = [...new Set(levels.filter((level) => codexSupportedEffort(level, item.slug)))]
  const modalities = Array.isArray(item.input_modalities) ? item.input_modalities : ['text']
  const inputs = new Set(['text'])
  for (const value of modalities) {
    const type = String(value).toLowerCase().split('/')[0]
    if (type === 'image' || (type === 'audio' && item.slug === 'gpt-6.3-astra')) inputs.add(type)
  }
  return {
    reasoning: {
      efforts,
      default_effort: efforts.includes(item.default_reasoning_level)
        ? item.default_reasoning_level
        : undefined,
    },
    input_types: [...inputs],
    input_modalities: [...inputs, 'file'],
  }
}

function main(ctx) {
  const auth = codexEnsureFreshAuth(ctx)
  let result = codexFetchModels(ctx, auth)
  if (result.status === 401)
    result = codexFetchModels(ctx, codexRefreshAuth(ctx, auth, '模型目录返回 401'))
  if (!result.ok || !Array.isArray(result.body?.models))
    throw new Error('模型目录获取失败: HTTP ' + result.status)
  if (result.body.models.length > 2048) throw new Error('invalid_response: 模型目录过大')
  const models = result.body.models
    .filter((item) => typeof item?.slug === 'string' && codexSupportedTextModel(item.slug))
    .map((item) => ({
      model_id: 'codex-' + item.slug,
      display_name:
        typeof item.display_name === 'string' && item.display_name.trim()
          ? item.display_name.slice(0, 200)
          : item.slug,
      task_kind: 'text',
      capabilities: {
        input_schema: {
          type: 'object',
          required: ['model', 'input'],
          properties: {
            model: { type: 'string' },
            input: { oneOf: [{ type: 'string' }, { type: 'array' }] },
            stream: { type: 'boolean' },
            instructions: { type: 'string' },
            reasoning: { type: 'object' },
          },
        },
        ...codexAccountCapabilities(item),
        output_modalities: ['text'],
        endpoints: ['/v1/responses', '/v1/chat/completions', '/v1/responses/compact'],
        streaming: true,
        tool_calling: true,
        transports: ['http', 'websocket'],
        unsupported_parameters: [
          'temperature',
          'top_p',
          'presence_penalty',
          'frequency_penalty',
          'max_output_tokens',
          'max_tool_calls',
          'prompt_cache_breakpoint',
          'stop',
          'logprobs',
          'top_logprobs',
          'logit_bias',
          'seed',
          'prediction',
          'audio',
          'modalities',
        ],
        context_window: item.context_window,
        max_context_window: item.max_context_window,
        service_tiers: codexServiceTiers(item, ctx.account_tier ?? ctx.account?.tier),
      },
    }))
  if (new Set(models.map((model) => model.model_id)).size !== models.length)
    throw new Error('invalid_response: 模型目录存在重复编号')
  return { models }
}
