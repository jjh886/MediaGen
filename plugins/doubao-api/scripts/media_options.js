// 保留历史 API 型号，工作工具接收对应的正式型号名称。
const DOUBAO_MEDIA_MODELS = {
  'seedream-5-5': { kind: 'image', value: 'Seedream 5.5', work: 'seedream-5-5' },
  'doubao-api-seedream-5-pro': {
    kind: 'image',
    value: 'Seedream 5.0 Pro',
    work: 'seedream-5-0-pro',
  },
  'doubao-api-seedream-5-flash': {
    kind: 'image',
    value: 'Seedream 5.0 Flash',
    work: 'seedream-5-0-flash',
  },
  'seedance-2-6': { kind: 'video', value: 'Seedance 2.6', work: 'seedance-2-6' },
  'seedance-2-6-flash': { kind: 'video', value: 'Seedance 2.6 Flash', work: 'seedance-2-6-flash' },
  'doubao-api-seedance-2-5': { kind: 'video', value: 'Seedance 2.5', work: 'seedance-2-5' },
  'doubao-api-seedance-2': { kind: 'video', value: 'Seedance 2.0', work: 'seedance-2-0' },
  'doubao-api-seedance-2-fast': {
    kind: 'video',
    value: 'Seedance 2.0 Fast',
    work: 'seedance-2-0-fast',
  },
  'doubao-api-seedance-2-mini': {
    kind: 'video',
    value: 'Seedance 2.0 Mini',
    work: 'seedance-2-0-mini',
  },
}

function doubaoSelectMediaModel(ctx, kind) {
  const id = ctx.model_id
  if (!Object.hasOwn(DOUBAO_MEDIA_MODELS, id))
    throw new Error('invalid_input: 必须指定具体的豆包生成模型')
  const selected = DOUBAO_MEDIA_MODELS[id]
  if (selected.kind !== kind) throw new Error('invalid_input: 生成类型与模型不一致')
  const requested = ctx.generation_options?.model
  if (requested && requested !== selected.value && requested !== selected.work && requested !== id)
    throw new Error('invalid_input: 模型编号与生成参数中的模型不一致')
  return selected
}
