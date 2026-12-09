/* global window, document, localStorage, fetch */

import { computed, reactive } from 'vue'
import { mockApi } from './mock'

/**
 * 统一 API 层。
 *
 * USE_MOCK：默认**关闭**（走真实后端）。只有显式设 VITE_USE_MOCK=true 才进入 mock。
 *
 * 此前默认是 mock（`!== 'false'`），意味着只要漏设该变量，前端就会以
 * 「编造的数据 + mock 登录」上线——页面看起来完全正常，实际没有一个真实请求。
 * 默认值改为「真实」后，漏配只会导致连不上后端（立刻可见），而不是静默地骗人。
 * 纯 UI 开发用 mock：`VITE_USE_MOCK=true`。
 */
export const USE_MOCK = import.meta.env.VITE_USE_MOCK === 'true'
// 子路径部署（如挂在 /scienceing/）时由 vite 的 base 注入 BASE_URL，末尾自带斜杠：
//   base='/'          → '/api'
//   base='/scienceing/' → '/scienceing/api'
// 不要写成固定的 '/api'，否则子路径部署时请求会打到站点根路径、脱离应用前缀。
const API_BASE = `${import.meta.env.BASE_URL}api`

/**
 * 登录态。
 *
 * 会话凭证由后端 httpOnly cookie 承载，**不再写入 localStorage**。
 * 此前把 token 存进 localStorage 并作为 `Authorization: Bearer` 发送，等于绕开了
 * httpOnly 的意义——任何一次 XSS 都能把长期有效的会话凭证整体带走。
 *
 * 现在 token 只存在于内存中，且只有一个用途：交给浏览器扩展。
 * （扩展运行在 chrome-extension:// 源，无法携带看板的 cookie，见 ensureExtensionToken。）
 * 刷新页面后登录态凭 cookie 调 /auth/me 恢复，需要令牌时再按需取回。
 */
export const authState = reactive({
  token: '',
  user: safeParse(localStorage.getItem('scienceing_user')),
})

/** 登录态以「已解析出的用户」为准，而非内存里的 token——刷新后 token 为空但会话仍在。 */
export const isLoggedIn = computed(() => Boolean(authState.user))
export const isAdmin = computed(() => authState.user?.role === 'ADMIN')

/** 插件状态（§4.4）。mock 模式默认就绪；真实联调时经扩展握手（t9）检测。 */
export const pluginState = reactive({
  status: USE_MOCK ? 'ready' : 'detecting',
  version: USE_MOCK ? '1.4.0' : '',
  supportsAccountSelection: USE_MOCK,
  /** 1.6.0+ 才支持「打开科应」自动回填/自动登录；旧版本硬拦截，避免只开登录页却不登录。 */
  supportsAutoLogin: USE_MOCK,
  minimumVersion: '',
  latestVersion: '',
  /** 应答握手的扩展 id；duplicateExtensions > 1 说明浏览器里装了多个助手副本。 */
  extensionId: '',
  duplicateExtensions: USE_MOCK ? 1 : 0,
})

/** 握手监听只绑定一次；detectExtension / redetectExtension 只负责发 ping 与计时。 */
let extensionListenersBound = false
let detectionTimer = null
let pingTimer = null
let settleStopTimer = null
let detectionSettled = false
let lastRedetectAt = 0
/** 本轮检测里应答过的扩展 id 集合：用来发现「同一浏览器装了多个副本」。 */
let seenExtensionIds = new Set()

/**
 * MV3 Service Worker 冷启动 + /api/extension/config（扩展侧 2.5s 超时）很容易超过 3s，
 * 旧实现「3 秒一次性判定」会把已安装的扩展误判成未安装，故给 8s 窗口并周期重发 ping。
 */
const DETECTION_WINDOW_MS = 8000
const PING_INTERVAL_MS = 1200

function clearDetectionTimers() {
  if (detectionTimer !== null) { window.clearTimeout(detectionTimer); detectionTimer = null }
  if (pingTimer !== null) { window.clearInterval(pingTimer); pingTimer = null }
  if (settleStopTimer !== null) { window.clearTimeout(settleStopTimer); settleStopTimer = null }
}

/**
 * 记录应答握手的扩展 id。
 *
 * 为什么需要：Chrome 允许同一台机器同时加载多个「已解压」副本（常见于升级时又加载了
 * 新目录却没移除旧目录）。每个副本都有自己的 Service Worker 和 tab 绑定，于是
 * 「打开科应」会开出多个登录页，且只有开窗的那个副本持有租约 —— 另一个副本的悬浮窗
 * 永远显示「未绑」、自动填充也会因未绑定被跳过。看板据此直接提示用户只保留一个。
 */
function recordExtensionId(detail) {
  const id = typeof detail?.extensionId === 'string' ? detail.extensionId.trim() : ''
  if (!id) return
  seenExtensionIds.add(id)
  pluginState.extensionId = [...seenExtensionIds][0]
  pluginState.duplicateExtensions = seenExtensionIds.size
}

/**
 * 首个应答后不要立刻停止 ping：再多听 1.8s，才数得清有几个副本在同一页面上应答。
 * 8s 窗口仍然保留，避免整个检测期一直发包。
 */
function scheduleStopPinging() {
  if (settleStopTimer !== null) return
  settleStopTimer = window.setTimeout(() => {
    settleStopTimer = null
    clearDetectionTimers()
  }, 1800)
}

function applyExtensionState(detail) {
  pluginState.version = detail?.version || ''
  pluginState.minimumVersion = detail?.minimumVersion || ''
  pluginState.latestVersion = detail?.latestVersion || ''
  pluginState.supportsAccountSelection = detail?.supportsAccountSelection === true
  pluginState.supportsAutoLogin = detail?.supportsAutoLogin === true
  const status = detail?.status
  pluginState.status = status === 'ready' || status === 'outdated' || status === 'error' ? status : 'missing'
}

/** 状态只允许变好：避免扩展一次配置请求失败，把已就绪状态打回「未检测到助手」。 */
const STATE_RANK = { missing: 0, error: 1, outdated: 2, ready: 3 }
function acceptExtensionState(detail) {
  const raw = detail?.status
  const normalized = raw === 'ready' || raw === 'outdated' || raw === 'error' ? raw : 'missing'
  if (pluginState.status !== 'detecting' && STATE_RANK[normalized] <= (STATE_RANK[pluginState.status] ?? 0)) return
  applyExtensionState({ ...detail, status: normalized })
}

function onExtensionMessage(e) {
  if (e.source !== window || e.data?.source !== 'scienceing-extension') return
  if (e.data?.type !== 'EXTENSION_READY') return
  detectionSettled = true
  recordExtensionId(e.data)
  acceptExtensionState(e.data)
  scheduleStopPinging()
}

function onExtensionReadyEvent(e) {
  detectionSettled = true
  recordExtensionId(e.detail)
  acceptExtensionState(e.detail)
  scheduleStopPinging()
}

function bindExtensionListeners() {
  if (extensionListenersBound) return
  extensionListenersBound = true
  window.addEventListener('message', onExtensionMessage)
  document.addEventListener('scienceing:extension-ready', onExtensionReadyEvent)
  // 装完扩展切回标签页 / 窗口重新聚焦时自动重探，无需硬刷新；
  // 已就绪但发现多个副本时也重探，便于用户卸载多余副本后状态自动恢复。
  const shouldRedetect = () => pluginState.status !== 'ready' || pluginState.duplicateExtensions > 1
  window.addEventListener('focus', () => {
    if (shouldRedetect()) redetectExtension(true)
  })
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && shouldRedetect()) redetectExtension(true)
  })
}

/**
 * 扩展握手检测（契约见 apps/extension/README.md / content/dashboard.js）：
 * 广播 EXTENSION_PING，扩展以 EXTENSION_READY 应答（含 version/status/minimumVersion/latestVersion）。
 * status：ready | outdated | error（后端不可达，禁领取，PRD §45）| missing。
 */
export function detectExtension() {
  if (USE_MOCK) return
  bindExtensionListeners()
  if (detectionTimer === null && pingTimer === null) redetectExtension()
}

/** 重新握手：顶栏「重新检测」按钮或窗口重新聚焦时调用；throttled=true 用于自动触发节流。 */
export function redetectExtension(throttled = false) {
  if (USE_MOCK) return
  bindExtensionListeners()
  const now = Date.now()
  if (throttled === true && now - lastRedetectAt < 2000) return
  lastRedetectAt = now
  clearDetectionTimers()
  // 每轮重新计数：用户卸载多余副本后点「重新检测」应立刻回到 1
  seenExtensionIds = new Set()
  pluginState.extensionId = ''
  pluginState.duplicateExtensions = 0
  if (pluginState.status !== 'ready') pluginState.status = 'detecting'
  detectionSettled = false
  window.postMessage({ source: 'scienceing-dashboard', type: 'EXTENSION_PING' }, '*')
  pingTimer = window.setInterval(() => {
    window.postMessage({ source: 'scienceing-dashboard', type: 'EXTENSION_PING' }, '*')
  }, PING_INTERVAL_MS)
  detectionTimer = window.setTimeout(() => {
    clearDetectionTimers()
    if (!detectionSettled && pluginState.status !== 'ready') applyExtensionState({ status: 'missing' })
  }, DETECTION_WINDOW_MS)
}

/**
 * 扩展下载包（由 deploy-lan 在部署时生成并放到前端静态目录，由网关托管）。
 *
 * 固定文件名保证前端无需知道版本号即可给出稳定入口；
 * 真实版本/更新时间由后端 GET /extension/config 的 package 字段补充（见 loadExtensionPackage）。
 */
export const EXTENSION_DOWNLOAD_PATH = `${import.meta.env.BASE_URL}downloads/scienceing-extension.zip`

export const extensionPackage = reactive({
  available: false,
  version: '',
  size: 0,
  updatedAt: '',
  downloadPath: EXTENSION_DOWNLOAD_PATH,
})

let packageLoading = null

/** 读取扩展包元信息（幂等，失败静默：下载入口仍指向固定路径，只是没有版本/时间可展示）。 */
export function loadExtensionPackage() {
  if (USE_MOCK) {
    // mock 演示态：给出一个可用的展示值（真实部署时由后端 /extension/config 提供）
    extensionPackage.available = true
    extensionPackage.version = '1.4.0'
    extensionPackage.updatedAt = new Date().toISOString()
    return Promise.resolve(extensionPackage)
  }
  if (packageLoading) return packageLoading
  packageLoading = http('GET', '/extension/config')
    .then((cfg) => {
      const pkg = cfg?.package
      extensionPackage.available = Boolean(pkg?.available)
      extensionPackage.version = pkg?.version || ''
      extensionPackage.size = Number(pkg?.size || 0)
      extensionPackage.updatedAt = pkg?.updatedAt || ''
      extensionPackage.downloadPath = pkg?.downloadPath || EXTENSION_DOWNLOAD_PATH
      return extensionPackage
    })
    .catch(() => {
      extensionPackage.available = false
      return extensionPackage
    })
    .finally(() => {
      packageLoading = null
    })
  return packageLoading
}

/** 触发浏览器下载扩展 zip（同源静态文件，直接走 <a download>）。 */
export function downloadExtensionZip() {
  const a = document.createElement('a')
  a.href = extensionPackage.downloadPath || EXTENSION_DOWNLOAD_PATH
  a.download = ''
  a.rel = 'noopener'
  document.body.appendChild(a)
  a.click()
  a.remove()
}

function safeParse(value) {
  if (!value) return null
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

/**
 * 只持久化非敏感展示字段（用户名 / 角色），用于首屏渲染。
 * 凭证一律不落盘：token 留在内存，会话本身由 httpOnly cookie 维持。
 */
function persist() {
  if (authState.user) localStorage.setItem('scienceing_user', JSON.stringify(authState.user))
  else localStorage.removeItem('scienceing_user')
  // 清掉旧版本可能残留的凭证，避免升级后仍留在磁盘上。
  localStorage.removeItem('scienceing_token')
}

/**
 * 统一的「清除登录态」出口：主动登出、会话失效（401）、强制改密会话异常都走这里。
 * 过去只有 fetchMe 的 401 分支清本地缓存，而它从未在启动时调用，导致 cookie
 * 过期后 localStorage 里的旧 user 一直让界面误以为已登录——账号池接口返回 401
 * 后页面卡在「不可用」，刷新也无法恢复。现在任何请求 401 都会清掉这里的展示态。
 */
function clearSession() {
  authState.token = ''
  authState.user = null
  clearLeaseToken()
  persist()
}

class ApiError extends Error {
  constructor(message, status, code = null) {
    super(message)
    this.status = status
    this.code = code
  }
}

/**
 * 统一请求。认证完全依赖 httpOnly cookie（`credentials: 'include'`）——
 * 不再附带 Bearer 头，避免把长期凭证暴露给页面脚本。
 */
export async function http(method, path, body) {
  const headers = { 'Content-Type': 'application/json' }
  let res
  try {
    res = await fetch(API_BASE + path, {
      method,
      headers,
      credentials: 'include',
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch {
    throw new ApiError('服务不可用，请稍后重试', 0)
  }
  const text = await res.text()
  const data = text ? safeParse(text) : null
  if (!res.ok) {
    // 会话失效（cookie 过期 / 被撤销）的统一兜底：任何接口返回 401 都清掉本地
    // 缓存的登录态，让界面回到游客态（右上角只剩「登录」、首页显示公开账号池）。
    // 例外：登录接口本身的 401 只是账号/密码错误，不应误伤（此时本就未登录，
    // 但保留语义清晰，避免将来登录失败时带动其它副作用）。
    if (res.status === 401 && path !== '/auth/login') clearSession()
    const message = Array.isArray(data?.message)
      ? data.message.join('，')
      : data?.message || `请求失败（${res.status}）`
    throw new ApiError(message, res.status, data?.code)
  }
  return data
}

export async function login(username, password) {
  if (USE_MOCK) {
    const data = await mockApi.login(username, password)
    authState.token = data.token
    authState.user = data.user
    persist()
    return data
  }
  const data = await http('POST', '/auth/login', { username, password })
  authState.token = data.token
  authState.user = data.user
  persist()
  return data
}

export async function logout() {
  if (USE_MOCK) {
    await mockApi.logout()
  } else {
    try {
      await http('POST', '/auth/logout')
    } catch {
      // 网络异常时仍清空本地登录态
    }
  }
  clearSession()
}

/**
 * 用户本人修改登录密码（t14）：
 * POST /auth/change-password { currentPassword, newPassword }
 * 返回最新 user（首次登录强制改密场景下 mustChangePassword 已为 false）。
 * 成功即更新本地登录态，无需重新登录。
 */
export async function changePassword(currentPassword, newPassword) {
  const data = USE_MOCK
    ? await mockApi.changePassword(currentPassword, newPassword)
    : await http('POST', '/auth/change-password', { currentPassword, newPassword })
  authState.user = data
  persist()
  return data
}

export async function fetchMe() {
  if (USE_MOCK) {
    return mockApi.me()
  }
  // http() 已在 401 时统一清除登录态（见 clearSession），这里只负责写回最新用户信息。
  const user = await http('GET', '/auth/me')
  authState.user = user
  persist()
  return user
}

/**
 * 启动时校验 localStorage 里缓存的会话是否仍然有效（整个 SPA 生命周期只跑一次）。
 *
 * 背景：会话凭证是 httpOnly cookie，localStorage 里的 user 只是「首屏展示态」。
 * 过去没有任何地方在启动时校验它，导致 cookie 过期后旧 user 一直留在界面上。
 * 由路由守卫在首次导航前 await，保证首屏渲染时登录态是准确的：
 *   - 会话有效 → 写回最新的 user（含 role / mustChangePassword 变更）
 *   - 会话失效 → http() 的 401 处理已清掉 user，守卫据此走游客分支
 *   - 网络错误等非 401 失败 → 保留现有展示态，交给后续业务接口的 401 兜底清除
 */
let sessionChecked = false
export async function ensureSessionChecked() {
  if (sessionChecked) return
  if (!authState.user) {
    sessionChecked = true
    return
  }
  try {
    await fetchMe()
    sessionChecked = true
  } catch {
    // 非 401 错误（网络抖动 / 5xx）：不标记完成，下次导航再试；旧展示态暂时保留。
  }
}

export function getAvailability() {
  return USE_MOCK ? Promise.resolve(mockApi.availability()) : http('GET', '/accounts/availability')
}

export function getPool() {
  // 公开池列表（GET /api/accounts/pool，游客可访问）：[{ code, status, estimatedReleaseAt }]
  return USE_MOCK ? Promise.resolve(mockApi.pool()) : http('GET', '/accounts/pool')
}

/**
 * 取回当前会话令牌，专供交给浏览器扩展使用。
 *
 * 扩展运行在 chrome-extension:// 源，拿不到看板的 httpOnly cookie，因此领取流程
 * 必须由看板把 Bearer 令牌递过去。令牌只缓存在内存：刷新后这里会凭 cookie
 * 重新取回（后端 /auth/extension-token 返回的正是当前会话令牌，不新增凭证类型）。
 */
async function ensureExtensionToken() {
  if (authState.token) return authState.token
  const data = await http('POST', '/auth/extension-token')
  authState.token = data?.token || ''
  return authState.token
}

/**
 * 租约令牌（leaseToken）本机缓存。
 *
 * 后端只存它的哈希、无法从 `current` 还原，所以「打开科应」必须由前端暂存。
 * 旧实现只写 sessionStorage：刷新同一标签页没问题，但**新开标签页 / 重启浏览器就丢**，
 * 表现为「明明已领取账号，却提示缺少租约绑定信息、打不开科应」。
 * 现在同时写 sessionStorage 与 localStorage（同一浏览器内跨标签、跨重启可用），
 * 归还时两处一起清。令牌生命周期等同登录态，暴露面不变（页面 JS 本来就能读 sessionStorage）。
 */
const LEASE_TOKEN_KEY = 'scienceing_lease_token'

export function saveLeaseToken(token) {
  if (!token) return
  try { window.sessionStorage.setItem(LEASE_TOKEN_KEY, token) } catch { /* 隐私模式可能禁用 */ }
  try { window.localStorage.setItem(LEASE_TOKEN_KEY, token) } catch { /* 同上 */ }
}

export function readLeaseToken() {
  try {
    const fromSession = window.sessionStorage.getItem(LEASE_TOKEN_KEY)
    if (fromSession) return fromSession
  } catch { /* 忽略 */ }
  try {
    return window.localStorage.getItem(LEASE_TOKEN_KEY) || ''
  } catch {
    return ''
  }
}

export function clearLeaseToken() {
  try { window.sessionStorage.removeItem(LEASE_TOKEN_KEY) } catch { /* 忽略 */ }
  try { window.localStorage.removeItem(LEASE_TOKEN_KEY) } catch { /* 忽略 */ }
}

export async function claimLease(accountId) {
  if (accountId !== undefined && !pluginState.supportsAccountSelection) {
    throw new ApiError('指定账号领取需要科应账号助手 1.4.0 及以上，请升级扩展', 409, 'EXTENSION_OUTDATED')
  }
  if (USE_MOCK) return mockApi.claim(accountId)

  const authToken = await ensureExtensionToken()
  if (!authToken) throw new ApiError('未登录', 401)

  return new Promise((resolve, reject) => {
    const requestId = window.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`
    const timer = window.setTimeout(() => finish(new ApiError('科应账号助手响应超时，请刷新页面后重试', 0)), 12_000)

    function finish(error, data) {
      window.clearTimeout(timer)
      window.removeEventListener('message', onMessage)
      if (error) reject(error)
      else resolve(data)
    }

    function onMessage(event) {
      const data = event.data
      if (
        event.source !== window ||
        data?.source !== 'scienceing-extension' ||
        data?.type !== 'CLAIM_LEASE_RESULT' ||
        data?.requestId !== requestId
      ) return
      if (data.ok) finish(null, data.data)
      else finish(new ApiError(data.error || '领取账号失败', Number(data.status || 0), data.code))
    }

    window.addEventListener('message', onMessage)
    window.postMessage(
      { source: 'scienceing-dashboard', type: 'CLAIM_LEASE', requestId, authToken, accountId },
      window.location.origin,
    )
  })
}

export function getCurrentLease() {
  return USE_MOCK ? mockApi.current() : http('GET', '/leases/current')
}

export function getMyAccounts() {
  return USE_MOCK ? mockApi.mine() : http('GET', '/accounts/mine')
}

export function releaseLease(leaseId) {
  return USE_MOCK ? mockApi.release(leaseId) : http('POST', `/leases/${leaseId}/release`)
}

/**
 * 使用手册（游客可读）：GET /api/manual
 * 后端无记录时返回内置默认内容（isDefault=true）。
 */
export function getManual() {
  return USE_MOCK ? mockApi.manual() : http('GET', '/manual')
}

/** 不足 1 小时显示 mm:ss，否则显示 HH:mm:ss（tabular-nums）。 */
export function formatDuration(totalSeconds) {
  const s = Math.max(0, Math.floor(totalSeconds ?? 0))
  const hours = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  const short = `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
  return hours > 0 ? `${String(hours).padStart(2, '0')}:${short}` : short
}

export { ApiError }
