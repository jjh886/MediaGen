import { formatDateTime } from '@/shared/utils/date-time'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  InfiniteScrollTrigger,
  KtTable,
  KtBadge,
  KtTabs,
  KtSelect,
  KtButton,
  KtConfirmDialog,
  KtAsyncState,
} from '@/shared/ui'
import type { Column } from '@/shared/ui'
import { fetchPlugins, type PluginInfo } from '@/shared/services/plugin-service'
import { fetchAllAccounts } from '@/shared/services/account-service'
import type { Account } from '@/shared/types/account'
import type { Task, TaskKind, TaskFilters, TaskStatus, TaskFilterOptions } from '../types/task'
import { statusVariant, statusLabel } from '../types/task'
import { useTaskStore } from '../hooks/useTaskStore'
import TaskDetail from './TaskDetail'
import { fetchTaskFilterOptions } from '../services/task-service'

const kindLabel: Record<TaskKind, string> = {
  text: '文本',
  audio_speech: '语音合成',
  audio_transcription: '音频转写',
  realtime: '实时对话',
  image: '图片',
  video: '视频',
}

function formatDuration(task: Task): string {
  if (!task.completed_at) return '-'
  const ms = new Date(task.completed_at).getTime() - new Date(task.created_at).getTime()
  const sec = Math.round(ms / 1000)
  return sec >= 60 ? `${Math.floor(sec / 60)}分${sec % 60}秒` : `${sec}秒`
}

function cancelErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message
  if (typeof error === 'string' && error.trim()) return error
  return '取消任务失败，请稍后重试'
}

export default function TaskList({
  onOpenVerification,
  onOpenTaskLogs,
}: {
  onOpenVerification?: (taskId: string) => void
  onOpenTaskLogs?: (taskId: string) => void
}) {
  const {
    tasks,
    filters,
    setFilters,
    selectedTaskId,
    activePlatform,
    loading,
    loadingMore,
    hasMore,
    error,
    fetch,
    loadMore,
    setActivePlatform,
    selectTask,
    cancel,
  } = useTaskStore()
  const selectedTask = tasks.find((t) => t.id === selectedTaskId) ?? null

  const [filterOptions, setFilterOptions] = useState<TaskFilterOptions>({
    account_ids: [],
    model_ids: [],
  })
  const [optionsVersion, setOptionsVersion] = useState(0)
  const [optionsError, setOptionsError] = useState('')
  const [plugins, setPlugins] = useState<PluginInfo[] | null>(null)
  const [accounts, setAccounts] = useState<Account[]>([])
  const [cancelTarget, setCancelTarget] = useState<Task | null>(null)
  const [cancelingTaskId, setCancelingTaskId] = useState<string | null>(null)
  const [cancelError, setCancelError] = useState('')
  const [pluginError, setPluginError] = useState('')
  const [pluginVersion, setPluginVersion] = useState(0)
  const scrollRef = useRef<HTMLDivElement>(null)

  const accountMap = useMemo(
    () => new Map(accounts.map((a) => [a.id, a.name || a.email])),
    [accounts]
  )

  useEffect(() => {
    let active = true
    setPluginError('')
    fetchPlugins()
      .then((list) => {
        if (!active) return
        setPlugins(list)
        if (list.length > 0 && !activePlatform) {
          setActivePlatform(list[0].platform_id)
        } else {
          void fetch().catch(() => undefined)
        }
      })
      .catch((error) => {
        if (active) setPluginError(error instanceof Error ? error.message : '平台加载失败。')
      })
    return () => {
      active = false
    }
  }, [pluginVersion])

  const loadFilterOptions = useCallback(async () => {
    const [accounts, options] = await Promise.all([
      fetchAllAccounts(activePlatform),
      fetchTaskFilterOptions(activePlatform),
    ])
    return { accounts, options }
  }, [activePlatform])

  const platformReady = Boolean(activePlatform) || plugins?.length === 0
  useEffect(() => {
    if (!platformReady) return
    let active = true
    setAccounts([])
    setFilterOptions({ account_ids: [], model_ids: [] })
    setOptionsError('')
    void loadFilterOptions()
      .then(({ accounts, options }) => {
        if (!active) return
        setAccounts(accounts)
        setFilterOptions(options)
      })
      .catch(() => {
        if (active) setOptionsError('筛选选项加载失败，请刷新重试')
      })
    return () => {
      active = false
    }
  }, [platformReady, loadFilterOptions, optionsVersion])

  const changeFilters = (updates: Partial<TaskFilters>) => {
    if (!platformReady) return
    scrollRef.current?.scrollTo({ top: 0 })
    setFilters({ ...filters, ...updates })
  }
  const accountOptions = [
    ...new Set([...accounts.map((account) => account.id), ...filterOptions.account_ids]),
  ].map((id) => ({ value: id, label: accountMap.get(id) || id }))
  const filterStyle = { height: 28, width: 100, fontSize: 12, padding: '0 6px', borderRadius: 6 }

  const platformTabs = (plugins ?? []).map((p) => ({ key: p.platform_id, label: p.display_name }))

  const refreshLatest = useCallback(() => {
    if (pluginError) {
      setPluginVersion((version) => version + 1)
      return
    }
    if (!platformReady) return
    scrollRef.current?.scrollTo({ top: 0 })
    setOptionsVersion((version) => version + 1)
    return fetch().catch(() => undefined)
  }, [fetch, platformReady, pluginError])

  const handlePlatformChange = useCallback(
    (platform: string) => {
      scrollRef.current?.scrollTo({ top: 0 })
      setActivePlatform(platform)
    },
    [setActivePlatform]
  )

  const confirmCancel = async () => {
    if (!cancelTarget || cancelingTaskId) return
    setCancelError('')
    setCancelingTaskId(cancelTarget.id)
    try {
      await cancel(cancelTarget.id)
      setCancelTarget(null)
    } catch (error) {
      setCancelError(cancelErrorMessage(error))
    } finally {
      setCancelingTaskId(null)
    }
  }

  const columns: Column<Task>[] = [
    {
      key: 'id',
      title: 'ID',
      width: 96,
      minWidth: 80,
      render: (r) => (
        <span style={{ fontFamily: 'monospace', fontSize: 12 }}>{r.id.slice(0, 8)}</span>
      ),
    },
    {
      key: 'task_kind',
      title: '类型',
      width: 90,
      minWidth: 72,
      render: (r) => <KtBadge variant="info">{kindLabel[r.task_kind]}</KtBadge>,
    },
    { key: 'model_id', title: '模型', width: 180, minWidth: 120, maxWidth: 320 },
    {
      key: 'prompt',
      title: '提示词',
      width: 420,
      minWidth: 220,
      maxWidth: 900,
      render: (r) => (
        <span
          style={{
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            display: 'block',
            width: '100%',
          }}
          title={r.prompt}
        >
          {r.prompt}
        </span>
      ),
    },
    {
      key: 'account_id',
      title: '账号',
      width: 160,
      minWidth: 120,
      maxWidth: 360,
      render: (r) => {
        if (!r.account_id) return <span style={{ color: 'var(--text-tertiary)' }}>-</span>
        const name = accountMap.get(r.account_id)
        return (
          <span
            style={{
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              display: 'block',
              width: '100%',
            }}
            title={name ?? r.account_id}
          >
            {name ?? r.account_id.slice(0, 8)}
          </span>
        )
      },
    },
    {
      key: 'status',
      title: '状态',
      width: 100,
      minWidth: 90,
      render: (r) => <KtBadge variant={statusVariant[r.status]}>{statusLabel[r.status]}</KtBadge>,
    },
    {
      key: 'duration',
      title: '耗时',
      width: 110,
      minWidth: 90,
      render: (r) => formatDuration(r),
    },
    {
      key: 'created_at',
      title: '时间',
      width: 140,
      minWidth: 120,
      render: (r) => formatDateTime(r.created_at, true),
    },
    {
      key: 'actions',
      title: '',
      width: 90,
      minWidth: 70,
      render: (r) =>
        r.status === 'pending' || r.status === 'queued' || r.status === 'processing' ? (
          <KtButton
            variant="default"
            size="sm"
            loading={cancelingTaskId === r.id}
            onClick={(e) => {
              e.stopPropagation()
              setCancelTarget(r)
            }}
          >
            取消
          </KtButton>
        ) : r.status === 'verification_required' ? (
          <KtButton
            variant="primary"
            size="sm"
            onClick={(e) => {
              e.stopPropagation()
              onOpenVerification?.(r.id)
            }}
          >
            去处理
          </KtButton>
        ) : null,
    },
  ]

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', gap: 16 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
        <div style={{ flex: 1, minWidth: 0, overflowX: 'auto' }}>
          <KtTabs items={platformTabs} activeKey={activePlatform} onChange={handlePlatformChange} />
        </div>
        <div
          role="group"
          aria-label="任务筛选"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            flexShrink: 0,
            maxWidth: '100%',
            overflowX: 'auto',
          }}
        >
          <KtSelect
            aria-label="任务类型"
            title="任务类型"
            style={filterStyle}
            value={filters.task_kind || ''}
            placeholder="全部类型"
            options={Object.entries(kindLabel).map(([value, label]) => ({ value, label }))}
            onChange={(value) => changeFilters({ task_kind: (value as TaskKind) || undefined })}
          />
          <KtSelect
            aria-label="账号"
            title="账号"
            style={{ ...filterStyle, width: 120 }}
            value={filters.account_id || ''}
            placeholder="全部账号"
            options={accountOptions}
            onChange={(value) => changeFilters({ account_id: value || undefined })}
          />
          <KtSelect
            aria-label="状态"
            title="状态"
            style={filterStyle}
            value={filters.status || ''}
            placeholder="全部状态"
            options={Object.entries(statusLabel).map(([value, label]) => ({ value, label }))}
            onChange={(value) => changeFilters({ status: (value as TaskStatus) || undefined })}
          />
          <KtSelect
            aria-label="模型"
            title={filters.model_id || '模型'}
            style={{ ...filterStyle, width: 140 }}
            value={filters.model_id || ''}
            placeholder="全部模型"
            options={filterOptions.model_ids.map((id) => ({ value: id, label: id }))}
            onChange={(value) => changeFilters({ model_id: value || undefined })}
          />
          {Object.values(filters).some(Boolean) && (
            <KtButton variant="text" size="sm" onClick={() => setFilters({})}>
              重置
            </KtButton>
          )}
          <KtButton variant="default" size="sm" onClick={() => void refreshLatest()}>
            刷新
          </KtButton>
        </div>
      </div>

      <div ref={scrollRef} style={{ flex: 1, overflow: 'auto' }}>
        {optionsError && (
          <div role="alert" style={{ color: 'var(--color-error)', fontSize: 13 }}>
            {optionsError}
          </div>
        )}
        {cancelError && (
          <div
            role="alert"
            style={{ color: 'var(--color-error)', paddingBottom: 12, fontSize: 13 }}
          >
            {cancelError}
          </div>
        )}
        <KtAsyncState
          loading={loading || (!platformReady && !pluginError)}
          error={pluginError || error}
          empty={platformReady && !loading && tasks.length === 0}
          emptyText={Object.values(filters).some(Boolean) ? '没有符合条件的任务' : '暂无任务记录'}
          onRetry={refreshLatest}
        />
        {!loading && !pluginError && !error && tasks.length > 0 && (
          <KtTable<Task>
            columns={columns}
            data={tasks}
            rowKey="id"
            selectedRowKey={selectedTaskId ?? undefined}
            onRowClick={(r) => selectTask(r.id === selectedTaskId ? null : r.id)}
          />
        )}
        {!loading && !pluginError && !error && tasks.length > 0 && (
          <InfiniteScrollTrigger
            hasMore={hasMore}
            loading={loadingMore}
            onLoadMore={() => void loadMore().catch(() => undefined)}
          />
        )}
      </div>

      {selectedTask && (
        <TaskDetail
          key={selectedTask.id}
          task={selectedTask}
          accountLabel={accountMap.get(selectedTask.account_id ?? '')}
          onCancel={setCancelTarget}
          onOpenVerification={onOpenVerification}
          onOpenTaskLogs={onOpenTaskLogs}
          onClose={() => selectTask(null)}
          cancelling={cancelingTaskId === selectedTask.id}
        />
      )}
      <KtConfirmDialog
        open={Boolean(cancelTarget)}
        title="取消任务"
        message={`确定取消任务 ${cancelTarget?.id.slice(0, 8) || ''} 吗？取消后任务状态会变成已取消。`}
        confirmText="取消任务"
        danger
        loading={Boolean(cancelingTaskId)}
        onCancel={() => {
          if (!cancelingTaskId) setCancelTarget(null)
        }}
        onConfirm={() => void confirmCancel()}
      />
    </div>
  )
}
