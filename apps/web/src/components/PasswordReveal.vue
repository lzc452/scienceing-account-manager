<script setup>
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { cn } from '@/lib/utils'

const MASK = '••••••••••••'
const REVEAL_TIMEOUT_MS = 30_000

/**
 * 密码只读展示（默认遮蔽、不可复制）。
 *
 * - 员工端：不传 canReveal → 永远显示掩码，无「显示」「复制」入口。
 *   密码本身也不再由看板接口下发，自动登录由浏览器扩展通过
 *   GET /api/leases/:id/credentials 取回后填充（见 COOKIE-PRD）。
 * - 管理端应急：调用方显式传 canReveal + initially-visible 时才短暂显示明文，
 *   30s 后自动重新遮蔽；页面切到后台立即遮蔽。**同样不提供复制能力**。
 *
 * 「显示」动作通过 reveal 事件上抛用于审计，事件不携带密码本体。
 */
const props = defineProps({
  password: { type: String, required: true },
  canReveal: { type: Boolean, default: false },
  initiallyVisible: { type: Boolean, default: false },
  class: { type: [String, Object, Array], default: undefined },
})

const emit = defineEmits(['reveal'])

const visible = ref(false)
let maskTimer

function scheduleMask() {
  clearMask()
  maskTimer = window.setTimeout(() => {
    visible.value = false
  }, REVEAL_TIMEOUT_MS)
}

function clearMask() {
  if (maskTimer !== undefined) {
    window.clearTimeout(maskTimer)
    maskTimer = undefined
  }
}

/** 仅由 onMounted 的 initiallyVisible 触发；组件内已无「显示/隐藏」按钮。 */
function toggle() {
  if (!props.canReveal) return
  visible.value = !visible.value
  if (visible.value) {
    emit('reveal')
    scheduleMask()
  } else {
    clearMask()
  }
}

watch(
  () => [props.password, props.canReveal],
  () => {
    visible.value = false
    clearMask()
  },
)

function maskWhenHidden() {
  if (document.hidden) {
    visible.value = false
    clearMask()
  }
}

onMounted(() => {
  if (props.canReveal && props.initiallyVisible) toggle()
  document.addEventListener('visibilitychange', maskWhenHidden)
})

onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', maskWhenHidden)
  clearMask()
})
</script>

<template>
  <div :class="cn('flex items-center gap-2', props.class)">
    <code
      class="min-w-0 flex-1 truncate rounded-2xl bg-canvas px-3 py-2 text-sm text-ink tabular-nums"
    >
      {{ canReveal && visible ? password : MASK }}
    </code>
  </div>
</template>
