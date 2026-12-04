import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import AccountPage from '../AccountPage'
import type { Account } from '../../types/account'

const runtimeMocks = vi.hoisted(() => ({
  fetchAccountRuntime: vi.fn(),
  startAccountRuntime: vi.fn(),
  stopAccountRuntime: vi.fn(),
  fetchPlugins: vi.fn(),
}))

const store = vi.hoisted(() => ({
  accounts: [] as Account[],
  activePlatform: '',
  loading: false,
  loadingMore: false,
  hasMore: false,
  error: '',
  checking: false,
  fetch: vi.fn(async () => undefined),
  loadMore: vi.fn(async () => undefined),
  syncLatest: vi.fn(async () => undefined),
  setActivePlatform: vi.fn(),
  remove: vi.fn(async () => undefined),
  toggle: vi.fn(async () => undefined),
  update: vi.fn(async () => undefined),
  checkLogin: vi.fn(async () => ({ checked: 0, expired: 0, limited: 0 })),
}))

vi.mock('@/shared/services/proxy-service', () => ({ fetchAllProxies: vi.fn(async () => []) }))

vi.mock('../../hooks/useAccountStore', () => ({ useAccountStore: () => store }))
vi.mock('../../services/account-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/account-service')>()
  return {
    ...actual,
    fetchAccountRuntime: runtimeMocks.fetchAccountRuntime,
    startAccountRuntime: runtimeMocks.startAccountRuntime,
    stopAccountRuntime: runtimeMocks.stopAccountRuntime,
  }
})
vi.mock('@/shared/services/plugin-service', () => ({
  fetchPlugins: runtimeMocks.fetchPlugins,
}))

describe('AccountPage', () => {
  beforeEach(() => {
    store.accounts = []
    store.activePlatform = ''
    store.setActivePlatform.mockClear()
    store.checkLogin.mockClear()
    runtimeMocks.fetchAccountRuntime.mockReset()
    runtimeMocks.startAccountRuntime.mockReset()
    runtimeMocks.stopAccountRuntime.mockReset()
    runtimeMocks.fetchPlugins.mockResolvedValue([
      {
        platform_id: 'codex',
        display_name: 'Codex',
        adapter_mode: 'browser',
        models: [],
        tiers: {},
        model_count: 0,
        supports_registration: false,
      },
    ])
  })

  it('打开页面只读取列表，不再触发真实账号检查', async () => {
    render(<AccountPage />)

    await waitFor(() => expect(store.setActivePlatform).toHaveBeenCalledWith('codex'))
    expect(store.checkLogin).not.toHaveBeenCalled()
  })

  it('支持运行环境控制时显示定时状态并可手动开启关闭', async () => {
    store.activePlatform = 'compute'
    store.accounts = [
      {
        id: 'acc-1',
        name: '算力账号',
        email: 'user@example.com',
        platform: 'compute',
        avatar_url: '',
        tier: 'pro',
        login_state: 'available',
        created_at: '',
        used_today: 0,
        daily_limit: 0,
        used_total: 0,
        total_limit: 0,
        concurrency_limit: 1,
        task_interval_seconds: 0,
      },
    ]
    runtimeMocks.fetchPlugins.mockResolvedValueOnce([
      {
        id: 'compute',
        platform_id: 'compute',
        display_name: 'Compute',
        model_count: 2,
        supports_registration: false,
        runtime_control: {
          supports_manual_toggle: true,
          supports_daily_schedule: true,
        },
      },
    ])
    runtimeMocks.fetchAccountRuntime.mockResolvedValueOnce({
      running: false,
      state: 'stopped',
      accelerator: 'G4',
      schedule: {
        enabled: true,
        start: '02:00',
        stop: '03:00',
        valid: true,
        in_window: false,
      },
    })
    runtimeMocks.startAccountRuntime.mockResolvedValueOnce({
      running: true,
      state: 'running',
      accelerator: 'G4',
      detail: '实例已开启',
    })

    render(<AccountPage />)

    await waitFor(() => expect(screen.getByText(/每日 02:00 - 03:00/)).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '开启实例' }))
    await waitFor(() => expect(runtimeMocks.startAccountRuntime).toHaveBeenCalledWith('acc-1'))
    expect(screen.getByText('实例已开启')).toBeInTheDocument()
  })
})
