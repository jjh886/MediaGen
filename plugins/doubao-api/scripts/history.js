function doubaoHistory(session, conversationId) {
  const result = doubaoRequest(session, '/im/chain/single', {
    cmd: 3100,
    sequence_id: apiTextUuid(),
    channel: 2,
    version: '1',
    uplink_body: {
      pull_singe_chain_uplink_body: {
        conversation_id: conversationId,
        anchor_index: Number.MAX_SAFE_INTEGER,
        conversation_type: 3,
        direction: 1,
        limit: 20,
        ext: {},
        filter: { index_list: [] },
        evaluate_ab_params: '',
        evaluate_common_params: '',
        option: { lazy_load_strategy: 0 },
      },
    },
  })
  if (result.status_code !== 0) throw new Error('temporary_unavailable: 豆包会话回读失败')
  return result.downlink_body?.pull_singe_chain_downlink_body?.messages || []
}

// 卡片下载地址和普通播放流都可能带可见水印。仅信任账号有权下载的原件。
function doubaoOriginalResource(session, kind, id) {
  const video = kind === 'video'
  if (typeof id !== 'string' || !id.trim())
    throw new Error('download_pending: 豆包成品缺少资源标识')
  const data = doubaoRequest(
    session,
    '/creativity/resource/get_without_watermark',
    video ? { vid: [id] } : { uri: [id] },
    'POST',
    30000
  )
  if (data?.without_watermark !== true)
    throw new Error('work_permission_denied: 豆包未允许无水印下载，请检查内容生成与产物设置')
  const original = video ? data.download_video?.[id] : data.download_image?.[id]
  if (!original) throw new Error('download_pending: 豆包无水印原件还未就绪，请恢复原任务')
  const url = video ? original.download_url : original.url
  const trusted = video
    ? /^https:\/\/[a-z0-9-]+\.doubao\.com\/[^\s\\]+$/i
    : /^https:\/\/[a-z0-9-]+\.(?:byteimg|doubaopic)\.com\/[^\s\\]+$/i
  if (
    typeof url !== 'string' ||
    !trusted.test(url) ||
    (video && original.vid && original.vid !== id)
  )
    throw new Error('invalid_response: 豆包无水印原件链接无效')
  return url
}

function doubaoOriginalImage(session, creation) {
  const raw = creation.image?.image_ori_raw
  const url = doubaoOriginalResource(session, 'image', creation.image?.key)
  return { url, width: raw?.width, height: raw?.height }
}

function doubaoVideoDownload(session, vid) {
  const deadline = Date.now() + 5 * 60 * 1000
  while (true) {
    try {
      return doubaoOriginalResource(session, 'video', vid)
    } catch (error) {
      if (!String(error?.message || '').startsWith('download_pending:') || Date.now() >= deadline)
        throw error
    }
    host.sleep(5000)
    doubaoHeartbeatTick(session)
  }
}
