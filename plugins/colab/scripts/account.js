function colabStripXssi(raw) {
  const text = String(raw || '').replace(/^\s*\)\]\}'\s*\n?/, '')
  if (!text.trim()) return null
  return JSON.parse(text)
}

function colabNormalizeCcu(raw) {
  if (Array.isArray(raw) && typeof raw[0] === 'number' && Number.isFinite(raw[0])) {
    return {
      currentBalance: raw[0],
      consumptionRateHourly: Number(raw[1] || 0),
      assignmentsCount: Number(raw[2] || 0),
      eligibleGpus: Array.isArray(raw[3]) ? raw[3] : [],
      eligibleTpus: Array.isArray(raw[6]) ? raw[6] : [],
      userTier: '',
    }
  }
  if (
    raw &&
    typeof raw === 'object' &&
    typeof raw.currentBalance === 'number' &&
    Number.isFinite(raw.currentBalance)
  ) {
    return {
      currentBalance: raw.currentBalance,
      consumptionRateHourly: Number(raw.consumptionRateHourly || 0),
      assignmentsCount: Number(raw.assignmentsCount || 0),
      eligibleGpus: Array.isArray(raw.eligibleGpus) ? raw.eligibleGpus : [],
      eligibleTpus: Array.isArray(raw.eligibleTpus) ? raw.eligibleTpus : [],
      userTier: String(raw.userTier || raw.tier || ''),
    }
  }
  return null
}

function colabTierFromCcu(ccu) {
  const normalized = colabNormalizeCcu(ccu)
  const tier = String(normalized?.userTier || '').toUpperCase()
  const gpus = Array.isArray(normalized?.eligibleGpus) ? normalized.eligibleGpus : []
  if (
    tier.includes('PRO_PLUS') ||
    tier.includes('PLUS') ||
    gpus.includes('H100') ||
    gpus.includes('G4')
  ) {
    return 'pro_plus'
  }
  if (tier.includes('PRO') || gpus.includes('A100') || gpus.includes('L4')) {
    return 'pro'
  }
  return 'free'
}

function colabQuotaWindows(ccu) {
  const normalized = colabNormalizeCcu(ccu)
  if (!normalized) return []
  const balance = Math.max(0, Math.round(normalized.currentBalance * 100) / 100)
  const windows = [
    {
      name: '算力余额',
      remaining_count: balance,
      unit: '点',
    },
  ]
  if (normalized.consumptionRateHourly > 0) {
    windows.push({
      name: '消耗速率',
      remaining_count: Math.round(normalized.consumptionRateHourly * 100) / 100,
      unit: '点/时',
    })
  }
  return windows
}

function colabDomIdentity() {
  const result = {
    email:
      typeof window !== 'undefined' && typeof window.colabUserEmail === 'string'
        ? window.colabUserEmail.trim()
        : '',
    username: '',
    avatar_url: '',
  }
  if (typeof document === 'undefined') return result
  const anchors = Array.from(document.querySelectorAll('a[aria-label], button[aria-label]'))
  for (const el of anchors) {
    const label = String(el.getAttribute('aria-label') || '')
    const emailMatch = label.match(/[^\s()<>@,:;]+@[^\s()<>@,:;]+\.[^\s()<>@,:;]+/)
    if (emailMatch) {
      if (!result.email) result.email = emailMatch[0]
      const namePart = label
        .replace(/^.*?(?:Google\s*Account|Google\s*账号)[：:\s]*/i, '')
        .replace(emailMatch[0], '')
        .replace(/[()]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
      if (namePart && !result.username) result.username = namePart
    }
  }
  const img = document.querySelector('img[src*="googleusercontent.com"]')
  const src = img?.getAttribute('src') || ''
  if (/^https:\/\/lh\d+\.googleusercontent\.com\//.test(src)) {
    result.avatar_url = src
  }
  return result
}

async function colabBrowserAccount() {
  if (typeof location !== 'undefined' && /accounts\.google\.com/.test(location.hostname)) {
    return { logged_in: false, reason: '请先在页面内完成 Google 账号登录' }
  }
  const authuser = Number(location.pathname.match(/^\/u\/(\d+)\//)?.[1] || 0)
  const res = await fetch('/tun/m/ccu-info?authuser=' + authuser, {
    credentials: 'include',
    headers: { 'x-colab-client-agent': 'vscode' },
  })
  if (res.status === 401 || res.status === 403) {
    return { logged_in: false, reason: 'Colab 尚未完成 Google 登录' }
  }
  const text = await res.text()
  let ccu = null
  try {
    ccu = colabNormalizeCcu(colabStripXssi(text))
  } catch (_) {
    return { logged_in: false, reason: 'Colab 登录态响应尚未就绪' }
  }
  if (!ccu) {
    return { logged_in: false, reason: '未获取到 Colab 算力信息，请确认已完成登录' }
  }
  const dom = colabDomIdentity()
  const email = dom.email || 'colab-u' + authuser + '@google.local'
  const username = dom.username || dom.email || 'Colab 账号 ' + (authuser + 1)
  return {
    logged_in: true,
    user_id: email,
    email,
    username,
    avatar_url: dom.avatar_url,
    tier: colabTierFromCcu(ccu),
    quota_windows: colabQuotaWindows(ccu),
  }
}
