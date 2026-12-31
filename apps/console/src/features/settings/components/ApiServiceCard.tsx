import type { ReactNode } from 'react'
import type { AppSettings } from '@/shared/services/settings-service'
import { cardStyle, titleStyle, Field, NumInput } from './settings-shared'

export function ApiServiceCard({
  settings: s,
  update,
}: {
  settings: AppSettings
  update: (key: 'video_task_concurrency', value: number) => void
}) {
  return (
    <div style={cardStyle}>
      <h2 style={titleStyle}>API 服务</h2>
      <Field label="服务端口" hint="仅监听一个端口，通过 MEDIAGEN_PORT 环境变量配置，重启后生效。">
        <ReadOnlyValue>{s.api_port}</ReadOnlyValue>
      </Field>
      <Field label="监听地址" hint="默认 0.0.0.0，通过 MEDIAGEN_HOST 环境变量配置，重启后生效。">
        <ReadOnlyValue>{s.api_address}</ReadOnlyValue>
      </Field>
      {s.video_account_pools?.map((pool) => (
        <Field
          key={pool.name}
          label={pool.name + ' · 视频并发'}
          hint="根据可用账号自动调整，受账号配置和队列容量限制。"
        >
          <ReadOnlyValue>
            {pool.capacity} 路（{pool.accounts} 个可用账号，每个最多 {pool.per_account} 路）
          </ReadOnlyValue>
        </Field>
      ))}
      <Field
        label={s.video_account_pools?.length ? '其他平台视频并发' : '视频总并发'}
        hint="未启用账号自动并发的平台共享此上限，保存后对新任务生效。"
      >
        <NumInput
          value={s.video_task_concurrency}
          onChange={(n) => update('video_task_concurrency', Math.max(1, n))}
        />
      </Field>
    </div>
  )
}

function ReadOnlyValue({ children }: { children: ReactNode }) {
  return (
    <div
      style={{
        minHeight: 36,
        display: 'flex',
        alignItems: 'center',
        border: '1px solid var(--border-light)',
        borderRadius: 8,
        background: 'var(--bg-elevated)',
        color: 'var(--text-secondary)',
        padding: '0 12px',
      }}
    >
      {children}
    </div>
  )
}
