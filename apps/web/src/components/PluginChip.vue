<script setup>
/* global window */
import { computed } from 'vue'
import { Download, RotateCw } from 'lucide-vue-next'
import { cn } from '@/lib/utils'

/**
 * 插件状态条（§4.4）：就绪（绿）/ 未安装 / 版本过旧（琥珀警告）。
 * 未就绪时禁用领取并给出下载入口。
 *
 * 下载按钮的显隐规则（2026-12-11）：
 * - 未安装 / 版本过旧：下载是主行动，按钮常驻可见；
 * - 已就绪：按钮默认隐藏，鼠标滑入整条状态时淡入 —— 已安装的人同样需要能拿到最新包
 *   （扩展是「加载已解压」安装，无自动更新通道，覆盖升级只能靠这个入口）。
 *   悬停淡入用 opacity 而非 v-if，保持宽度恒定，避免鼠标进出时顶栏抖动。
 */
const props = defineProps({
  state: { type: String, default: 'missing' },
  version: { type: String, default: undefined },
  minVersion: { type: String, default: undefined },
  /** 服务端托管的最新包版本（仅用于下载按钮的提示文案，缺省不展示）。 */
  latestVersion: { type: String, default: undefined },
  /** 应答握手的扩展副本数：>1 表示同一浏览器装了多个助手，会重复开窗且只有一个能绑定租约。 */
  duplicates: { type: Number, default: 1 },
  class: { type: [String, Object, Array], default: undefined },
})

const emit = defineEmits(['download', 'retry'])

const hasDuplicates = computed(() => props.duplicates > 1)

/** 未安装 / 版本过旧：下载是主行动，常驻；其余状态改为悬停淡入。 */
const downloadPinned = computed(() => props.state === 'missing' || props.state === 'outdated')

const downloadHint = computed(() => {
  const latest = props.latestVersion ? `（v${props.latestVersion}）` : ''
  if (props.state === 'outdated') return `下载最新版助手${latest}：解压覆盖原文件夹后在扩展页点「↻」`
  if (props.state === 'ready') return `下载最新版助手${latest}：解压覆盖原文件夹后在扩展页点「↻」重新加载`
  return `下载助手${latest}（ZIP）`
})

/** 未就绪时 hover 给出可执行的排查线索：地址不对 / 站点权限没开是最常见原因。 */
const diagnosis = computed(() => {
  const origin = typeof window === 'undefined' ? '' : window.location.origin
  return `当前页面：${origin}。请在「安装了扩展的那个 Chrome 窗口」打开本页（不是 IDE 内置预览面板），`
    + '并在 chrome://extensions → 扩展详情 → 网站访问权限 设为「在所有网站上」；然后点这里重新检测。'
})

const duplicateHint = computed(() => `检测到 ${props.duplicates} 个「科应共享账号助手」同时在运行。`
  + '这会让「打开科应」重复开窗，且只有一个副本能绑定租约（另一个悬浮窗显示「未绑」、不会自动填充）。'
  + '请打开 chrome://extensions 只保留一个（通常移除旧目录加载的那个），然后点这里重新检测。')

const meta = computed(() => {
  switch (props.state) {
    case 'ready':
      if (hasDuplicates.value) {
        return { dot: '#d97706', bg: '#fffbeb', text: '#b45309', label: `检测到 ${props.duplicates} 个助手副本，请只保留一个` }
      }
      return { dot: '#16a34a', bg: '#f0fdf4', text: '#15803d', label: `助手已就绪 · ${props.version || '1.0.0'}` }
    case 'detecting':
      return { dot: '#94a3b8', bg: '#f8fafc', text: '#475569', label: '正在检测助手…' }
    case 'outdated':
      return { dot: '#d97706', bg: '#fffbeb', text: '#b45309', label: `版本过旧 ${props.version || '?'} → 最低 ${props.minVersion || '?'}` }
    case 'error':
      return { dot: '#d97706', bg: '#fffbeb', text: '#b45309', label: '服务连接异常' }
    case 'missing':
    default:
      return { dot: '#d97706', bg: '#fffbeb', text: '#b45309', label: '未检测到助手' }
  }
})

const titleText = computed(() => {
  if (hasDuplicates.value) return duplicateHint.value
  return props.state === 'ready' ? undefined : diagnosis.value
})

// const downloadLabel = computed(() => (props.state === 'outdated' ? '下载最新版' : '下载插件'))
</script>

<template>
  <div :class="cn('group flex items-center gap-1', props.class)" :title="titleText">
    <span class="size-2 shrink-0 rounded-full" :style="{ backgroundColor: meta.dot }" aria-hidden="true" />
    <span
      class="inline-flex items-center gap-1 rounded-2xl px-2 text-xs font-medium"
      :style="{ backgroundColor: meta.bg, color: meta.text }"
    >
      {{ meta.label }}
    </span>
    <button
      v-if="state !== 'detecting'"
      type="button"
      :class="cn(
        'chip-download inline-flex items-center gap-1 rounded-2xl px-2 py-0.5 text-xs font-medium text-mid-gray transition-all duration-150 hover:bg-surface-alt hover:text-ink',
        downloadPinned
          ? 'opacity-100'
          : 'pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100',
      )"
      :title="downloadHint"
      :aria-label="downloadHint"
      @click="emit('download')"
    >
      <Download class="size-3.5" />
    </button>
    <button
      v-if="(state !== 'ready' && state !== 'detecting') || hasDuplicates"
      type="button"
      class="inline-flex items-center gap-1 rounded-2xl px-2 py-0.5 text-xs font-medium text-mid-gray transition-colors hover:bg-surface-alt hover:text-ink"
      :title="hasDuplicates ? duplicateHint : diagnosis"
      aria-label="重新检测助手"
      @click="emit('retry')"
    >
      <RotateCw class="size-3.5" />
      重新检测
    </button>
  </div>
</template>

<style scoped>
/* 触屏设备没有 hover：已就绪状态下不能让下载入口永远摸不到，直接常驻显示。 */
@media (hover: none) {
  .chip-download {
    opacity: 1 !important;
    pointer-events: auto !important;
  }
}
</style>
