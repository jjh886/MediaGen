// 先按网页身份查找已登录的实例，只有全部核对完才能申请空闲实例。
function main(ctx) {
  const pool = doubaoCliPool(ctx)
  if (!pool) {
    if (
      ctx.profile_dir?.startsWith('/') &&
      host.call('process.run', {
        command: '/bin/test',
        args: ['-S', doubaoCliSocket(0)],
      }).ok
    )
      return { message: '豆包工作 CLI 服务尚未启用多账号授权，请检查服务器配置' }
    return { ready: true }
  }
  const user = ctx.request?.user_id
  if (typeof user !== 'string' || !/^\d{1,24}$/.test(user) || !ctx.request.session_id)
    return { message: '请先完成网页账号登录' }
  const account = doubaoHash(user)
  const session = doubaoHash(ctx.request.session_id)
  function check(slot, claim = false) {
    const result = host.call('process.run', {
      command: '/usr/bin/curl',
      args: [
        '--disable',
        '--silent',
        '--max-time',
        '3',
        '--noproxy',
        '*',
        '--unix-socket',
        doubaoCliSocket(slot),
        '--header',
        'X-Account: ' + account,
        '--header',
        'X-Session: ' + session,
        '--request',
        'POST',
        'http://localhost/login' + (claim ? '/claim' : ''),
      ],
      timeout_ms: 4000,
    })
    if (!result.ok) return { phase: 'unavailable' }
    return JSON.parse(result.stdout)
  }
  function response(slot, state) {
    if (state.phase === 'ready') {
      host.call('file.write_json', {
        path: ctx.profile_dir + '/doubao-video-cli.json',
        value: { enabled: true, account, slot },
      })
      return { ready: true }
    }
    if (state.phase === 'waiting')
      return state.png
        ? { message: '请用刚才登录的同一豆包账号扫码，确认授权工作 CLI', png: state.png }
        : { message: '正在核对豆包工作 CLI 登录状态…' }
    const messages = {
      mismatch: '扫码账号与网页登录账号不一致，请用同一账号扫码',
      expired: '二维码已过期，正在刷新…',
      busy: '该账号正在另一个窗口授权，请先在原窗口完成扫码',
      running: '该账号正在执行视频任务，结束后自动核对 CLI 登录状态',
    }
    return { message: messages[state.phase] || '豆包工作 CLI 暂不可用，请检查登录服务' }
  }
  if (account === pool.legacy) return response(0, check(0))
  // 只探测创建过私有目录的实例。访问一个未使用的 socket 就会启动新进程。
  // 先查完已有绑定，再从编号最小的空位开始申请，避免重复登录占用多个实例。
  let used
  if (pool.auto) {
    const dirs = host.call('process.run', {
      command: '/usr/bin/find',
      args: ['/var/lib', '-maxdepth', '1', '-name', 'mg-doubao-[0-9]*', '-printf', '%f\\n'],
    })
    if (!dirs.ok) return { message: '无法核对已有的 CLI 实例，请检查服务状态' }
    used = new Set(dirs.stdout.split('\n'))
  }
  const free = []
  for (let i = 1; i <= pool.slots; i++) {
    if (used && !used.has('mg-doubao-' + i)) {
      free.push(i)
      continue
    }
    const state = check(i)
    if (state.phase === 'free') free.push(i)
    else if (state.phase !== 'occupied') return response(i, state)
  }
  for (const slot of free) {
    const state = check(slot, true)
    if (state.phase !== 'occupied') return response(slot, state)
  }
  return { message: '所有豆包工作 CLI 实例都已绑定或正在授权，请扩容或稍后再试' }
}
