import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

function script(name, globals) {
  const file = new URL('../../plugins/doubao-api/scripts/' + name + '.js', import.meta.url)
  return runInNewContext(readFileSync(file, 'utf8') + '\nmain', globals)
}
function check(info, { team = false, exhausted = false, verify = false } = {}) {
  const section = { usage_exhausted: exhausted }
  const main = script('check_account', {
    apiSessionRead: () => ({ auth: { verification_required: verify } }),
    apiSessionHealthError: (e) => ({ status: e.message.split(':')[0] }),
    doubaoRequest: (_s, path) => {
      if (path.startsWith('/passport/')) return { user_id: 1 }
      if (path.includes('subscription'))
        return {
          member_info: { hasEnterpriseSubscription: team },
          enterprise_window_limit_section: section,
          window_limit_section: section,
        }
      assert.equal(path, '/samantha/video/query_video_gen_info')
      if (info instanceof Error) throw info
      return info
    },
  })
  return main({})
}
test('个人与团队账号均独立检查视频次数，解除过期的媒体限制', () => {
  for (const team of [true, false]) {
    const result = check({ remain_count: 10 }, { team, exhausted: true })
    assert.equal(result.status, 'available')
    assert.equal(result.quota_task_kind, 'media')
    assert.equal(result.quota_windows.at(-1).remaining_count, 10)
  }
})
test('仅采信明确的不限标记，不把零、未知或异常当成无限', () => {
  assert.equal(check({ is_unlimited: true }, { exhausted: true }).quota_task_kind, 'media')
  for (const v of [
    { remain_count: 0 },
    { remain_count: -1 },
    {},
    { unlimited: 'true' },
    new Error('timeout'),
  ]) {
    assert.equal(check(v).quota_task_kind, undefined)
    assert.equal(check(v, { exhausted: true }).status, 'daily_quota_exhausted')
  }
  assert.equal(check({ remain_count: 10 }, { verify: true }).status, 'verification_required')
  assert.equal(check(new Error('LOGIN_EXPIRED: 登录过期')).status, 'LOGIN_EXPIRED')
})
test('视频的单次功能限制不冻结全账号，明确的账号限额仍交给调度器处理', () => {
  let error = 'quota_exhausted: 豆包账号额度已耗尽，retry after 100 seconds'
  const main = script('generate_video', {
    doubaoSelectMediaModel: () => ({}),
    doubaoWorkGenerate() {
      throw new Error(error)
    },
  })
  const result = main({ prompt: '场景' })
  assert.equal(result.status, 'error')
  assert.match(result.message, /^insufficient_quota: model_quota_exhausted; .*; resets_at=/)
  const reset = Date.parse(result.message.split('resets_at=')[1])
  assert.ok(Math.abs(reset - Date.now() - 100000) < 2000)
  error = 'quota_exhausted: 豆包账号额度已耗尽'
  assert.doesNotMatch(main({ prompt: '场景' }).message, /resets_at=/)
  const manifest = JSON.parse(
    readFileSync(new URL('../../plugins/doubao-api/manifest.json', import.meta.url))
  )
  const rule = manifest.failure_strategy.find((r) =>
    r.contains_any?.some((k) => result.message.includes(k))
  )
  assert.equal(rule.category, 'insufficient_quota')
  assert.equal(rule.account_state, undefined)
  error = 'quota_exhausted: 豆包额度不足'
  assert.throws(() => main({ prompt: '场景' }), /quota_exhausted/)
})
