<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import PublicLayout from '@/layouts/PublicLayout.vue'
import Countdown from '@/components/Countdown.vue'
import PasswordReveal from '@/components/PasswordReveal.vue'
import ProgressHairline from '@/components/ProgressHairline.vue'
import StatusDot from '@/components/StatusDot.vue'
import Badge from '@/components/ui/Badge.vue'
import Button from '@/components/ui/Button.vue'
import Card from '@/components/ui/Card.vue'
import Dialog from '@/components/ui/Dialog.vue'
import Skeleton from '@/components/ui/Skeleton.vue'
import { toast } from '@/components/ui/toast'
import { Check, Copy } from 'lucide-vue-next'
import {
  claimLease,
  clearLeaseToken,
  downloadExtensionZip,
  getCurrentLease,
  pluginState,
  readLeaseToken,
  releaseLease,
  saveLeaseToken,
} from '@/api'
import { toStatusKind } from '@/lib/status'

// 进度条满刻度 = 后端下发的无操作超时租期（lease.timeoutSeconds）。
// 兜底 24 小时仅在后端未返回该字段（旧版本/异常）时使用。
const FALLBACK_TIMEOUT_SECONDS = 24 * 60 * 60

const router = useRouter()

const loading = ref(true)
const error = ref('')
const lease = ref(null)
const account = ref(null)
const releasing = ref(false)
const confirmOpen = ref(false)
const releasePending = ref(false)
/** 「打开科应」进行中：等待补租约令牌 / 等扩展应答时防连点。 */
const opening = ref(false)
/** 归还后走的是哪条链路：PURGE=清本机登录（零改密），ROTATE=改密。决定结果文案。 */
const releaseMode = ref('PURGE')
const usernameCopied = ref(false)

let usernameCopyTimer
let returnTimer

const accountUsername = computed(() => account.value?.username || lease.value?.accountUsername || '')

/**
 * 「打开科应」硬门槛：自动登录依赖扩展 1.6.0+。
 * 服务端 extension_min_version 可能仍是 1.0.0（旧扩展 status=ready），
 * 光看 status 不够——否则用户会点开一个「只有登录页、没有自动登录」的标签页。
 */
const autoLoginReady = computed(
  () => pluginState.status === 'ready' && pluginState.supportsAutoLogin === true,
)

async function copyUsername() {
  if (!accountUsername.value) return
  try {
    await navigator.clipboard.writeText(accountUsername.value)
  } catch {
    // 非安全上下文 / 权限拒绝时静默失败
  }
  usernameCopied.value = true
  if (usernameCopyTimer !== undefined) window.clearTimeout(usernameCopyTimer)
  usernameCopyTimer = window.setTimeout(() => {
    usernameCopied.value = false
  }, 6000)
}

let pollTimer

async function load() {
  try {
    const res = await getCurrentLease()
    lease.value = res.lease
    account.value = res.account
    error.value = ''
  } catch (e) {
    error.value = e?.message || '服务不可用'
  } finally {
    loading.value = false
  }
}

onMounted(() => {
  load()
  pollTimer = window.setInterval(load, 10_000)
  window.addEventListener('message', onExtensionAck)
})

onBeforeUnmount(() => {
  window.clearInterval(pollTimer)
  window.clearTimeout(returnTimer)
  window.removeEventListener('message', onExtensionAck)
  if (usernameCopyTimer !== undefined) window.clearTimeout(usernameCopyTimer)
})

/** 令牌失效后自动续期并重试，只重试一次，避免后端异常时无限弹窗。 */
let bindRetried = false

/** 扩展 BIND_ACK 反馈（协议见 apps/extension/src/content/dashboard.js）。 */
async function onExtensionAck(event) {
  if (event.source !== window || event.data?.source !== 'scienceing-extension') return
  if (event.data?.type !== 'BIND_ACK') return
  if (event.data.ok) {
    bindRetried = false
    // 复用到的是「已经登录进去」的科应页面：只切换过去，不再走登录流程，避免用户以为要重新登录
    if (event.data.alreadySignedIn) {
      toast({ title: '已切到科应页面', description: '该窗口已登录，无需重复登录', variant: 'success' })
      return
    }
    toast({ title: '已打开科应登录页', description: '正在自动填充并完成登录', variant: 'success' })
    return
  }

  // 租约令牌失效：看板标签页开太久、或令牌被后一次领取轮换掉。
  // 扩展校验后拒绝开窗；这里补发新令牌并自动重试一次，避免用户卡在「点了没反应」。
  if (event.data.error === 'LEASE_TOKEN_INVALID' && !bindRetried && lease.value?.id) {
    bindRetried = true
    try {
      clearLeaseToken()
      const leaseToken = await ensureLeaseToken()
      if (leaseToken) {
        window.postMessage(
          {
            source: 'scienceing-dashboard',
            type: 'BIND_AND_OPEN',
            leaseId: lease.value.id,
            leaseToken,
            accountCode: account.value?.code || lease.value?.accountCode,
          },
          '*',
        )
        toast({ title: '租约凭据已刷新', description: '正在重新打开科应' })
        return
      }
    } catch (e) {
      bindRetried = false
      toast({ title: '刷新租约凭据失败', description: e?.message || '请刷新本页重试', variant: 'destructive' })
      return
    }
  }

  toast({ title: '打开科应失败', description: event.data?.error || '请确认已安装科应账号助手', variant: 'destructive' })
}

const progress = computed(() => {
  if (!lease.value) return 0
  const total = Math.max(1, lease.value.timeoutSeconds ?? FALLBACK_TIMEOUT_SECONDS)
  const remaining = Math.max(0, Math.min(total, lease.value.remainingSeconds ?? 0))
  // 租期已用比例 =（满刻度 - 剩余）/ 满刻度：领取后从 0% 起跑，归零时 100% 自动释放
  return Math.min(100, Math.round(((total - remaining) / total) * 100))
})

function relativeTime(iso) {
  if (!iso) return '—'
  const seconds = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000))
  if (seconds < 60) return '刚刚'
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`
  return `${Math.floor(seconds / 3600)} 小时前`
}

/**
 * 取当前租约的 leaseToken。
 *
 * 后端只存哈希，令牌只能由领取响应拿到，所以换浏览器标签页 / 重启浏览器后就没了。
 * 缺失时按 R2 语义「重复领取返回同一账号并轮换令牌」补发一次：不新增租约、不改密码、
 * 不会动其他人的登录态；拿到后写入本机缓存，再继续打开科应。
 */
async function ensureLeaseToken() {
  const cached = readLeaseToken()
  if (cached) return cached
  const res = await claimLease()
  const token = res?.leaseToken || ''
  if (token) saveLeaseToken(token)
  return token
}

async function onOpenScienceing() {
  if (opening.value) return
  if (!autoLoginReady.value) {
    toast({
      title: '无法自动登录',
      description: '请把「科应账号助手」升级到 v1.6.0 或更高版本后刷新本页',
      variant: 'destructive',
    })
    return
  }
  const leaseId = lease.value?.id
  const accountCode = account.value?.code || lease.value?.accountCode
  if (!leaseId) {
    toast({ title: '无法打开科应', description: '还没有领取账号，请先领取', variant: 'destructive' })
    return
  }
  opening.value = true
  try {
    const leaseToken = await ensureLeaseToken()
    if (!leaseToken) {
      toast({ title: '无法打开科应', description: '租约令牌获取失败，请刷新本页或重新领取', variant: 'destructive' })
      return
    }
    // 协议见 apps/extension/src/content/dashboard.js：看板 → 扩展 postMessage BIND_AND_OPEN
    window.postMessage(
      { source: 'scienceing-dashboard', type: 'BIND_AND_OPEN', leaseId, leaseToken, accountCode },
      '*',
    )
    toast({
      title: '正在打开科应',
      description: accountCode ? `${accountCode} 正在打开，已有科应窗口会直接切过去` : '正在打开科应窗口',
    })
  } catch (e) {
    toast({ title: '无法打开科应', description: e?.message || '租约令牌获取失败', variant: 'destructive' })
  } finally {
    opening.value = false
  }
}

async function onRelease() {
  if (!lease.value || releasing.value) return
  releasing.value = true
  try {
    const res = await releaseLease(lease.value.id)
    clearLeaseToken()
    bindRetried = false
    // 后端按客户端能力分流：PURGE 会先清本机登录（账号短暂进入「清理中」），
    // ROTATE 则直接改密。文案必须跟着实际链路走，否则会承诺一件不会发生的事。
    releaseMode.value = res?.recycleMode === 'ROTATE' ? 'ROTATE' : 'PURGE'
    releasePending.value = true
    confirmOpen.value = false
    lease.value = null
    account.value = null
    toast(
      releaseMode.value === 'PURGE'
        ? { title: '已归还账号', description: '正在退出这台机器上的科应登录，账号已回到可用池。' }
        : { title: '已归还账号', description: '账号正在回收，改密完成后即可重新领取。' },
    )
    // 停顿 3 秒再回首页：归还后确实有一段清理动作，立刻跳走会让人以为「点了没反应」。
    window.clearTimeout(returnTimer)
    returnTimer = window.setTimeout(() => {
      if (releasePending.value) router.push('/')
    }, 3000)
  } catch (e) {
    toast({ title: e?.message || '归还失败', variant: 'destructive' })
  } finally {
    releasing.value = false
  }
}
</script>

<template>
  <!--
    contentWidth="narrow"：本页只有一张卡片，属于典型「内容稀少」页面。
    收窄到 768px 并水平居中，配合 .app-main 的垂直居中，
    避免大屏上单张卡片被拉满 1280px 造成的失衡留白。
  -->
  <PublicLayout content-width="narrow">
    <div class="flex flex-col gap-6">
      <!-- 加载态 -->
      <Card v-if="loading">
        <div class="flex flex-col gap-3 p-4 sm:p-5">
          <Skeleton class="h-3 w-32" />
          <Skeleton class="h-9 w-24" />
          <Skeleton class="h-9 w-full" />
          <Skeleton class="h-9 w-full" />
        </div>
      </Card>

      <!-- 错误态 -->
      <Card v-else-if="error">
        <div class="flex flex-col items-start gap-3 p-4 sm:p-5">
          <p class="text-sm text-mid-gray">{{ error }}，当前租约信息暂不可用。</p>
          <Button variant="outline" size="sm" @click="load">重试</Button>
        </div>
      </Card>

      <!-- 有租约 -->
      <Card v-else-if="lease">
        <div class="p-4 sm:p-5">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <h2 class="text-sm font-medium text-mid-gray">已分配科应账号</h2>
            <StatusDot :status="toStatusKind(lease.status)" />
          </div>

          <div class="mt-3 flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
            <!-- 账号主数值：28 → 32 → 36px 递进，小屏不被撑破 -->
            <div
              class="text-[28px] font-semibold leading-none tracking-[-0.025em] text-ink tabular-nums sm:text-[32px] lg:text-[36px]"
            >
              {{ account?.code || lease.accountCode }}
            </div>
            <Badge v-if="autoLoginReady" tone="available">
              助手已就绪 · {{ pluginState.version }}
            </Badge>
          </div>

          <div class="mt-6">
            <div class="mb-1.5 text-xs font-medium text-mid-gray">科应账号</div>
            <div class="flex items-center gap-2">
              <code class="min-w-0 flex-1 truncate rounded-2xl bg-canvas px-3 py-2 text-sm text-ink tabular-nums">
                {{ accountUsername || '—' }}
              </code>
              <button
                type="button"
                class="inline-flex h-8 shrink-0 items-center gap-1 rounded-2xl border border-hairline bg-transparent px-2.5 text-xs font-medium text-ink transition-colors hover:bg-surface-alt"
                :aria-label="usernameCopied ? '已复制' : '复制科应账号'"
                @click="copyUsername"
              >
                <Check v-if="usernameCopied" class="size-4" />
                <Copy v-else class="size-4" />
                {{ usernameCopied ? '已复制' : '复制' }}
              </button>
            </div>
          </div>

          <div class="mt-6">
            <div class="mb-1.5 text-xs font-medium text-mid-gray">密码</div>
            <!-- 后端 claim/current 已不再下发密码；这里只是占位，真正填充由扩展完成 -->
            <PasswordReveal password="" />
            <p class="mt-1.5 text-xs text-mid-gray">
              密码由助手自动填充到科应登录页，全程不可见、不可复制。
            </p>
          </div>

          <!-- 助手未就绪 / 版本过旧：给获取入口并硬拦截，避免只打开登录页却不自动登录 -->
          <p v-if="!autoLoginReady" class="mt-4 text-xs text-mid-gray">
            {{
              pluginState.status !== 'ready' ? '未检测到助手，' : '当前助手版本过旧，'
            }}「打开科应」的自动登录不可用，需要 v1.6.0 或更高版本。
            <button
              type="button"
              class="font-medium text-ink underline decoration-hairline underline-offset-2 transition-colors hover:text-mid-gray"
              @click="downloadExtensionZip"
            >
              下载助手 ZIP
            </button>
            ，解压后在 Chrome 扩展页开启「开发者模式」→「加载已解压的扩展程序」，然后刷新本页。
          </p>

          <!-- 窄屏两个主操作纵向堆叠，避免按钮被压成两行文字 -->
          <div class="mt-6 flex flex-col gap-3 sm:flex-row">
            <Button class="flex-1" :disabled="!autoLoginReady || opening" @click="onOpenScienceing">
              {{ opening ? '正在打开…' : '打开科应' }}
            </Button>
            <Button variant="outline" class="flex-1" @click="confirmOpen = true">
              立即归还
            </Button>
          </div>

          <dl class="mt-6 space-y-2 border-t border-hairline pt-5">
            <div class="flex justify-between gap-4 text-sm">
              <dt class="text-mid-gray">最后操作</dt>
              <dd class="text-ink">{{ relativeTime(lease.lastActivityAt) }}</dd>
            </div>
            <div class="flex justify-between gap-4 text-sm">
              <dt class="text-mid-gray">预计自动释放</dt>
              <dd class="tabular-nums text-ink">
                <Countdown :seconds="lease.remainingSeconds ?? 0" />
              </dd>
            </div>
          </dl>

          <ProgressHairline :value="progress" class="mt-4" />
        </div>
      </Card>

      <!-- 归还后信息条（本地瞬时态）：按实际链路给不同结论 -->
      <Card v-else-if="releasePending">
        <div class="p-4 sm:p-5">
          <Badge :tone="releaseMode === 'PURGE' ? 'dirty' : 'recycling'">
            {{ releaseMode === 'PURGE' ? '正在退出科应登录' : '账号正在回收' }}
          </Badge>
          <p class="mt-3 text-sm text-mid-gray">
            {{
              releaseMode === 'PURGE'
                ? '助手正在清理这台机器上的科应登录状态，完成后账号即可被别人领取。若科应页面没有自动退出，直接关闭该标签页即可。'
                : '密码重置完成后即可重新领取。'
            }}
          </p>
          <Button variant="outline" class="mt-4" @click="router.push('/')">返回首页</Button>
        </div>
      </Card>

      <!-- 无租约空态 -->
      <Card v-else>
        <div class="flex flex-col items-start gap-4 p-4 sm:p-5">
          <h2 class="text-base font-semibold text-ink">当前没有使用中的科应账号</h2>
          <p class="text-sm text-mid-gray">领取后即可在此查看账号，密码由助手自动填充。</p>
          <Button @click="router.push('/')">我要使用科应</Button>
        </div>
      </Card>
    </div>

    <Dialog
      v-model:open="confirmOpen"
      title="立即归还"
      description="归还后该账号会立即回到可用池，你在这台机器上的科应登录将被清理。"
      destructive
    >
      <template #footer="{ close }">
        <Button variant="outline" @click="close">取消</Button>
        <Button variant="destructive" :disabled="releasing" @click="onRelease">
          {{ releasing ? '正在归还…' : '确认归还' }}
        </Button>
      </template>
    </Dialog>
  </PublicLayout>
</template>
