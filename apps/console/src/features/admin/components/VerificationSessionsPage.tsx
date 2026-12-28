import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import { RotateCw } from 'lucide-react'
import BrowserHistoryControls from '@/shared/browser/BrowserHistoryControls'
import RemoteBrowserPanel from '@/shared/browser/RemoteBrowserPanel'
import {
  browserSessionHistory,
  cancelBrowserSession,
  completeBrowserSession,
  fetchBrowserSession,
  showTaskVerification,
  verificationReady,
  type BrowserHistoryAction,
  type BrowserSession,
} from '@/shared/services/browser-session-service'
import {
  InfiniteScrollTrigger,
  KtAsyncState,
  KtButton,
  KtConfirmDialog,
  KtModal,
} from '@/shared/ui'
import { appendUnique, LIST_PAGE_SIZE } from '@/shared/services/list-pagination'
import { fetchBrowserSessions, type BrowserSessionItem } from '../services/admin-service'

const pageStyle: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 16 }
const cardStyle: CSSProperties = {
  background: 'var(--bg-card)',
  border: '1px solid var(--border-base)',
  borderRadius: 8,
  padding: 16,
}

function isTakeoverSession(item: BrowserSessionItem) {
  return ['human_verification', 'task_takeover'].includes(item.purpose) && item.status === 'active'
}

export default function VerificationSessionsPage({
  targetTaskId,
}: {
  targetTaskId?: string | null
}) {
  const [items, setItems] = useState<BrowserSessionItem[]>([])
  const [activeSession, setActiveSession] = useState<BrowserSession | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [hasMore, setHasMore] = useState(true)
  const [nextOffset, setNextOffset] = useState(0)
  const [errorText, setErrorText] = useState('')
  const [cancelConfirmOpen, setCancelConfirmOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [syncMessage, setSyncMessage] = useState('')
  const openedTask = useRef<string | null>(null)
  const syncAttempt = useRef<string | null>(null)
  const pageRef = useRef<HTMLDivElement>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setErrorText('')
    try {
      const sessions = await fetchBrowserSessions(LIST_PAGE_SIZE, 0, targetTaskId ?? '')
      setItems(sortSessions(sessions.filter(isTakeoverSession), targetTaskId))
      setHasMore(sessions.length === LIST_PAGE_SIZE)
      setNextOffset(sessions.length)
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : '会话加载失败。')
    } finally {
      setLoading(false)
    }
  }, [targetTaskId])

  const loadMore = useCallback(async () => {
    if (!hasMore || loadingMore) return
    setLoadingMore(true)
    try {
      const sessions = await fetchBrowserSessions(LIST_PAGE_SIZE, nextOffset, targetTaskId ?? '')
      setItems((current) =>
        appendUnique(current, sessions.filter(isTakeoverSession), (session) => session.id)
      )
      setHasMore(sessions.length === LIST_PAGE_SIZE)
      setNextOffset((current) => current + sessions.length)
    } catch (error) {
      setErrorText(error instanceof Error ? error.message : '会话加载失败。')
    } finally {
      setLoadingMore(false)
    }
  }, [hasMore, loadingMore, nextOffset, targetTaskId])

  const refresh = useCallback(async () => {
    pageRef.current?.closest('.app-shell__main')?.scrollTo({ top: 0 })
    await load()
  }, [load])

  useEffect(() => void load(), [load])

  useEffect(() => {
    if (!targetTaskId || activeSession || openedTask.current === targetTaskId) return
    const target = items.find((item) => item.task_id === targetTaskId)
    if (target) {
      openedTask.current = targetTaskId
      void openSession(target)
    }
  }, [activeSession, items, targetTaskId])

  const openSession = async (item: BrowserSessionItem) => {
    try {
      syncAttempt.current = null
      setSyncMessage('')
      setNotice('')
      setActiveSession(await fetchBrowserSession(item.id))
    } catch {
      setErrorText('接管窗口已断开，请刷新后重试')
    }
  }

  const showVerification = async (taskId: string) => {
    if (busy) return
    setBusy(true)
    setErrorText('')
    setSyncMessage('')
    setNotice('')
    try {
      const result = await showTaskVerification(taskId)
      syncAttempt.current = null
      openedTask.current = taskId
      setActiveSession(result.session)
      setNotice(result.notice)
    } catch (error) {
      const message = error instanceof Error ? error.message : '打开验证窗口失败'
      if (activeSession) setNotice(message)
      else setErrorText(message)
    } finally {
      setBusy(false)
    }
  }

  const closeSessionWindow = () => {
    if (busy) return
    setActiveSession(null)
    void load()
  }

  const completeSession = useCallback(async () => {
    if (!activeSession || busy) return
    setBusy(true)
    try {
      await completeBrowserSession(activeSession.id)
      setActiveSession(null)
      if (activeSession.purpose === 'human_verification')
        setSyncMessage('验证状态已同步，请返回原应用查看任务状态。')
      await load()
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '验证尚未完成，请重试')
    } finally {
      setBusy(false)
    }
  }, [activeSession, busy, load])

  useEffect(() => {
    if (
      activeSession?.purpose !== 'human_verification' ||
      !activeSession.task_id ||
      busy ||
      cancelConfirmOpen
    )
      return
    let closed = false
    let timer: number
    const check = async () => {
      try {
        const status = await verificationReady(activeSession.id)
        if (closed || !status.supported) return
        if (status.ready && syncAttempt.current !== activeSession.id) {
          syncAttempt.current = activeSession.id
          await completeSession()
          return
        }
        if (status.ready) return
      } catch {
        // 浏览器重连期间保留手动确认入口。
      }
      if (!closed) timer = window.setTimeout(check, 4000)
    }
    timer = window.setTimeout(check, 2000)
    return () => {
      closed = true
      window.clearTimeout(timer)
    }
  }, [activeSession, busy, cancelConfirmOpen, completeSession])

  const cancelSession = async () => {
    if (!activeSession) return
    await cancelBrowserSession(activeSession.id).catch(() => undefined)
    setCancelConfirmOpen(false)
    closeSessionWindow()
  }

  const sendHistory = async (action: BrowserHistoryAction) => {
    if (!activeSession) return
    await browserSessionHistory(activeSession.id, action).catch(() => undefined)
  }

  return (
    <div ref={pageRef} style={pageStyle}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <h1 style={{ font: 'var(--font-h1)', color: 'var(--text-bright)' }}>人机接管</h1>
        <KtButton onClick={refresh}>
          <RotateCw size={16} /> 刷新
        </KtButton>
      </div>
      <div style={cardStyle}>
        {syncMessage && <div role="status">{syncMessage}</div>}
        <KtAsyncState
          loading={loading}
          error={errorText}
          empty={!syncMessage && !loading && items.length === 0}
          emptyText={emptyText(targetTaskId)}
          onRetry={load}
        />
        {!syncMessage && !loading && items.length === 0 && targetTaskId && (
          <KtButton disabled={busy} onClick={() => showVerification(targetTaskId)}>
            {busy ? '正在恢复验证窗口…' : '恢复验证窗口'}
          </KtButton>
        )}
        {!loading &&
          !errorText &&
          items.map((item) => (
            <div key={item.id} style={sessionRowStyle}>
              <span>{item.platform}</span>
              <span>{purposeText(item.purpose)}</span>
              <span>{item.task_id || item.account_id || '-'}</span>
              <KtButton onClick={() => openSession(item)}>打开接管</KtButton>
            </div>
          ))}
        <InfiniteScrollTrigger
          hasMore={!loading && !errorText && hasMore}
          loading={loadingMore}
          onLoadMore={() => void loadMore()}
        />
      </div>

      <KtModal
        open={!!activeSession}
        onClose={closeSessionWindow}
        title="人机接管"
        titleExtra={activeSession ? <BrowserHistoryControls onAction={sendHistory} /> : null}
        width="min(1180px, calc(100vw - 32px))"
        height="min(860px, calc(100vh - 32px))"
        bodyStyle={{ padding: 0, overflow: 'hidden' }}
        resizable
        closeOnOverlayClick={false}
        footer={
          <>
            {activeSession?.task_id && activeSession.purpose === 'human_verification' && (
              <KtButton disabled={busy} onClick={() => showVerification(activeSession.task_id!)}>
                显示验证
              </KtButton>
            )}
            <KtButton disabled={busy} variant="default" onClick={closeSessionWindow}>
              仅关闭窗口
            </KtButton>
            <KtButton disabled={busy} variant="danger" onClick={() => setCancelConfirmOpen(true)}>
              取消会话
            </KtButton>
            <KtButton disabled={busy} variant="primary" onClick={completeSession}>
              验证已处理
            </KtButton>
          </>
        }
      >
        <div style={{ height: '100%', minHeight: 0, display: 'flex', flexDirection: 'column' }}>
          {(notice || busy || activeSession?.purpose === 'human_verification') && (
            <div role="status" style={{ padding: '8px 16px', fontSize: 13 }}>
              {busy
                ? '正在检查验证状态…'
                : notice || '若只看到平台首页或历史会话，请点击下方的“显示验证”。'}
            </div>
          )}
          <div style={{ flex: 1, minHeight: 0 }}>
            {activeSession ? <RemoteBrowserPanel session={activeSession} mode="login" /> : null}
          </div>
        </div>
      </KtModal>
      <KtConfirmDialog
        open={cancelConfirmOpen}
        title="取消接管会话"
        message="确定取消当前浏览器接管会话吗？取消后对应任务可能需要重新触发。"
        confirmText="取消会话"
        danger
        onCancel={() => setCancelConfirmOpen(false)}
        onConfirm={cancelSession}
      />
    </div>
  )
}

function emptyText(targetTaskId?: string | null) {
  return targetTaskId
    ? '当前没有打开的接管窗口。待验证的任务可在这里恢复窗口，无需重新生成。'
    : '暂无需要接管的浏览器会话'
}

function sortSessions(items: BrowserSessionItem[], targetTaskId?: string | null) {
  if (!targetTaskId) return items
  return [...items].sort(
    (a, b) => Number(b.task_id === targetTaskId) - Number(a.task_id === targetTaskId)
  )
}

function purposeText(purpose: string) {
  if (purpose === 'task_takeover') return '任务接管'
  if (purpose === 'human_verification') return '人机验证'
  return purpose
}

const sessionRowStyle: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: '1fr 1fr 1.5fr auto',
  gap: 12,
  alignItems: 'center',
  padding: '10px 0',
  borderBottom: '1px solid var(--border-light)',
}
