function doubaoFlowTrace() {
  const randomId = () => Math.floor(Math.random() * Number.MAX_SAFE_INTEGER + 1)
  const hex = (value) => value.toString(16).padStart(16, '0')
  let span = randomId() + 1
  while (span >= Number.MAX_SAFE_INTEGER) span = randomId() + 1
  return '04-' + hex(randomId()) + hex(randomId()) + '-' + hex(span) + '-01'
}

function doubaoImRequest(session, path, cmd, uplink, timeoutMs = 60000) {
  const response = doubaoRequest(
    session,
    path,
    {
      cmd,
      uplink_body: uplink,
      sequence_id: apiTextUuid(),
      channel: 2,
      version: '1',
    },
    'POST',
    timeoutMs
  )
  if (Number(response.status_code) !== 0) throw new Error('temporary_unavailable: 豆包会话同步失败')
  return response
}

function doubaoMarkConversationRead(session, conversationId) {
  doubaoImRequest(session, '/im/message/mark_conv_read', 2100, {
    mark_conv_read_uplink_body: { conversation_id: conversationId, conversation_type: 3 },
  })
}
