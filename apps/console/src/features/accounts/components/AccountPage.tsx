import { useEffect, useRef, useState } from 'react'
import { InfiniteScrollTrigger, KtTabs, KtButton, KtConfirmDialog, KtAsyncState } from '@/shared/ui'
import { fetchPlugins, type PluginInfo } from '@/shared/services/plugin-service'
import { fetchAllProxies, type ProxyItem } from '@/shared/services/proxy-service'
import { useAccountStore } from '../hooks/useAccountStore'
import {
  fetchAccountRuntime,
  refreshAccountQuota,
  startAccountRuntime,
  stopAccountRuntime,
  type AccountConfigUpdate,
  type AccountRuntimeStatus,
} from '../services/account-service'
import type { Account } from '../types/account'
import AccountTable from './AccountTable'
import AccountAddDialog from './AccountAddDialog'
import AccountConfigModal from './AccountConfigModal'
import BatchRegisterDialog from './BatchRegisterDialog'

function RuntimeScheduleBanner({
  supportsDailySchedule,
  runtimeMap,
  message,
}: {
  supportsDailySchedule: boolean
  runtimeMap: Record<string, AccountRuntimeStatus>
  message: string
}) {
  const schedule = Object.values(runtimeMap).find((item) => item.schedule)?.schedule
  const acquiring = Object.values(runtimeMap).find(
    (item) => item.acquiring || item.state === 'acquiring'
  )
  const scheduleText = supportsDailySchedule
    ? schedule?.enabled && schedule.valid
      ? `定时开关：每日 ${schedule.start} - ${schedule.stop}（${schedule.in_window ? '当前在时段内' : '当前在时段外'}，可在「设置」页调整）`
      : '定时开关：仅手动开启/关闭（可在「设置」页开启每日定时时段与自动抢占）'
    : ''
  const statusText = message || acquiring?.detail || ''
  if (!scheduleText && !statusText) return null
  return (
    <div
      style={{
        display: 'flex',
        justifyContent: 'space-between',
        gap: 12,
        fontSize: 12,
        color: 'var(--text-secondary)',
      }}
    >
      <span>{scheduleText}</span>
      {statusText && <span role="status">{statusText}</span>}
    </div>
  )
}

export default function AccountPage() {
  const {
    accounts,
    activePlatform,
    loading,
    loadingMore,
    hasMore,
    error,
    checking,
    fetch,
    loadMore,
    syncLatest,
    setActivePlatform,
    remove,
    toggle,
    update,
    checkLogin,
  } = useAccountStore()

  const [proxies, setProxies] = useState<ProxyItem[]>([])
  const [plugins, setPlugins] = useState<PluginInfo[]>([])
  const [loginOpen, setLoginOpen] = useState(false)
  const [reloginId, setReloginId] = useState<string | null>(null)
  const [configAccount, setConfigAccount] = useState<Account | null>(null)
  const [batchOpen, setBatchOpen] = useState(false)
  const [deleteAccount, setDeleteAccount] = useState<Account | null>(null)
  const [pluginError, setPluginError] = useState('')
  const [quotaBusy, setQuotaBusy] = useState<string | null>(null)
  const [quotaMessage, setQuotaMessage] = useState('')
  const [runtimeMap, setRuntimeMap] = useState<Record<string, AccountRuntimeStatus>>({})
  const [runtimeBusy, setRuntimeBusy] = useState<string | null>(null)
  const [runtimeMessage, setRuntimeMessage] = useState('')
  const scrollRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    fetchPlugins()
      .then((list) => {
        setPlugins(list)
        if (list.length > 0) {
          const first = list[0].platform_id
          if (!activePlatform) {
            setActivePlatform(first)
          } else {
            void fetch().catch(() => undefined)
          }
        }
      })
      .catch((error) => setPluginError(error instanceof Error ? error.message : '平台加载失败。'))
  }, [])

  useEffect(() => {
    if (!activePlatform) return
    const timer = window.setInterval(() => void syncLatest(), 5000)
    return () => window.clearInterval(timer)
  }, [activePlatform, syncLatest])

  useEffect(() => {
    if (!configAccount) return
    const updated = accounts.find((account) => account.id === configAccount.id)
    if (updated && updated !== configAccount) setConfigAccount(updated)
  }, [accounts, configAccount])

  useEffect(() => {
    let active = true
    void fetchAllProxies()
      .then((items) => {
        if (active) setProxies(items)
      })
      .catch(() => {
        if (active) setProxies([])
      })
    return () => {
      active = false
    }
  }, [activePlatform, configAccount?.id])

  const platformTabs = plugins.map((p) => ({ key: p.platform_id, label: p.display_name }))
  const activePlugin = plugins.find((p) => p.platform_id === activePlatform)
  const supportsRuntime = Boolean(activePlugin?.runtime_control?.supports_manual_toggle)
  const supportsSchedule = Boolean(activePlugin?.runtime_control?.supports_daily_schedule)

  useEffect(() => {
    if (!supportsRuntime || accounts.length === 0) {
      setRuntimeMap({})
      return
    }
    let active = true
    void Promise.allSettled(
      accounts.map(async (item) => [item.id, await fetchAccountRuntime(item.id)] as const)
    ).then((results) => {
      if (!active) return
      const next: Record<string, AccountRuntimeStatus> = {}
      for (const result of results) {
        if (result.status === 'fulfilled') next[result.value[0]] = result.value[1]
      }
      setRuntimeMap(next)
    })
    return () => {
      active = false
    }
  }, [supportsRuntime, accounts])

  const hasActiveRuntime =
    supportsRuntime &&
    Object.values(runtimeMap).some(
      (item) => item?.acquiring || item?.state === 'acquiring' || item?.running
    )

  useEffect(() => {
    if (!hasActiveRuntime || accounts.length === 0) return
    let active = true
    const timer = window.setInterval(() => {
      void Promise.allSettled(
        accounts.map(async (item) => [item.id, await fetchAccountRuntime(item.id)] as const)
      ).then((results) => {
        if (!active) return
        setRuntimeMap((prev) => {
          const next = { ...prev }
          for (const result of results) {
            if (result.status === 'fulfilled') next[result.value[0]] = result.value[1]
          }
          return next
        })
      })
    }, 8000)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [hasActiveRuntime, accounts])

  const confirmDelete = async () => {
    if (!deleteAccount) return
    await remove(deleteAccount.id)
    setDeleteAccount(null)
  }

  const handleToggle = async (account: Account) => {
    await toggle(account.id, account.login_state !== 'disabled')
  }

  const handlePlatformChange = (platform: string) => {
    scrollRef.current?.scrollTo({ top: 0 })
    setActivePlatform(platform)
  }

  const handleCheckLogin = async () => {
    scrollRef.current?.scrollTo({ top: 0 })
    await checkLogin()
  }

  const refreshLatest = () => {
    scrollRef.current?.scrollTo({ top: 0 })
    return fetch()
  }

  const handleConfigure = (account: Account) => {
    setConfigAccount(account)
    void checkLogin().catch(() => undefined)
  }

  const handleRefreshQuota = async (account?: Account) => {
    if (quotaBusy) return
    setQuotaBusy(account?.id || 'all')
    setQuotaMessage('')
    let failed = 0
    const targets = account ? [account] : accounts.filter((item) => item.login_state !== 'disabled')
    try {
      for (const target of targets) {
        try {
          await refreshAccountQuota(target.id)
        } catch (error) {
          failed++
          setQuotaMessage(error instanceof Error ? error.message : '额度刷新失败')
        }
      }
      await syncLatest()
      if (!failed) setQuotaMessage(`已刷新 ${targets.length} 个账号的额度与登录状态`)
    } catch (error) {
      setQuotaMessage(error instanceof Error ? error.message : '账号列表刷新失败')
    } finally {
      setQuotaBusy(null)
    }
  }

  const handleRelogin = (account: Account) => {
    setReloginId(account.id)
    setLoginOpen(true)
  }

  const handleAddAccount = () => {
    setReloginId(null)
    setLoginOpen(true)
  }

  const handleLoginClose = () => {
    setLoginOpen(false)
    setReloginId(null)
  }

  const handleSaveConfig = async (id: string, updates: AccountConfigUpdate) => {
    await update(id, updates)
  }

  const handleToggleRuntime = async (account: Account, start: boolean) => {
    if (runtimeBusy) return
    setRuntimeBusy(account.id)
    setRuntimeMessage('')
    try {
      const status = start
        ? await startAccountRuntime(account.id)
        : await stopAccountRuntime(account.id)
      setRuntimeMap((prev) => ({ ...prev, [account.id]: status }))
      setRuntimeMessage(status.detail || (start ? '运行环境已开启' : '运行环境已关闭'))
    } catch (err) {
      setRuntimeMessage(err instanceof Error ? err.message : '运行环境操作失败')
    } finally {
      setRuntimeBusy(null)
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', gap: 16 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <KtTabs items={platformTabs} activeKey={activePlatform} onChange={handlePlatformChange} />
        <div style={{ display: 'flex', gap: 8 }}>
          <KtButton variant="default" size="sm" onClick={handleCheckLogin} disabled={checking}>
            {checking ? '检查中...' : '检查登录态'}
          </KtButton>
          {activePlugin?.supports_registration && (
            <KtButton variant="default" size="sm" onClick={() => setBatchOpen(true)}>
              批量注册
            </KtButton>
          )}
          <KtButton
            variant="primary"
            size="sm"
            onClick={handleAddAccount}
            disabled={!activePlatform}
          >
            添加账号
          </KtButton>
        </div>
      </div>

      {quotaMessage && <div role="status">{quotaMessage}</div>}
      {supportsRuntime && (
        <RuntimeScheduleBanner
          supportsDailySchedule={supportsSchedule}
          runtimeMap={runtimeMap}
          message={runtimeMessage}
        />
      )}
      <div ref={scrollRef} style={{ flex: 1, overflow: 'auto' }}>
        <KtAsyncState
          loading={loading}
          error={pluginError || error}
          empty={!loading && accounts.length === 0}
          emptyText="还没有账号。先选择平台并点击添加账号完成登录。"
          onRetry={() => fetch()}
        />
        {!loading && !pluginError && !error && accounts.length > 0 && (
          <>
            <AccountTable
              accounts={accounts}
              proxies={proxies}
              showRuntimeControl={supportsRuntime}
              runtimeMap={runtimeMap}
              runtimeBusy={runtimeBusy}
              onStartRuntime={(item) => void handleToggleRuntime(item, true)}
              onStopRuntime={(item) => void handleToggleRuntime(item, false)}
              onRefreshQuota={(account) => void handleRefreshQuota(account)}
              onRefreshAllQuota={() => void handleRefreshQuota()}
              quotaBusy={quotaBusy}
              onConfigure={handleConfigure}
              onRelogin={handleRelogin}
              onToggle={handleToggle}
              onDelete={setDeleteAccount}
            />
            <InfiniteScrollTrigger
              hasMore={hasMore}
              loading={loadingMore}
              onLoadMore={() => void loadMore().catch(() => undefined)}
            />
          </>
        )}
      </div>

      <AccountAddDialog
        open={loginOpen}
        onClose={handleLoginClose}
        platform={activePlatform}
        reloginAccountId={reloginId}
        onSuccess={() => void refreshLatest()}
      />

      <AccountConfigModal
        open={configAccount !== null}
        onClose={() => setConfigAccount(null)}
        account={configAccount}
        onRefreshQuota={configAccount ? () => void handleRefreshQuota(configAccount) : undefined}
        quotaRefreshing={!!quotaBusy}
        onSave={handleSaveConfig}
      />

      <BatchRegisterDialog
        open={batchOpen}
        onClose={() => setBatchOpen(false)}
        platform={activePlatform}
        onSuccess={() => void refreshLatest()}
      />
      <KtConfirmDialog
        open={Boolean(deleteAccount)}
        title="删除账号"
        message={`确定删除「${deleteAccount?.name || deleteAccount?.email || '这个账号'}」吗？删除后正在使用这个账号的任务可能会失败。`}
        confirmText="删除"
        danger
        onCancel={() => setDeleteAccount(null)}
        onConfirm={confirmDelete}
      />
    </div>
  )
}
