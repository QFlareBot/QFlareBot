<script setup lang="ts">
import { computed, resolveDynamicComponent, useAttrs } from 'vue'

defineOptions({ inheritAttrs: false })

/**
 * danger 是浅红底（列表里的删除），destructive 是实心红（对话框里的最终确认）。
 * 传 to / href 时直接渲染成链接，避免 <RouterLink><QButton> 嵌套两个可交互元素；
 * 用 resolveDynamicComponent('RouterLink') 不硬依赖 vue-router，bootstrap 向导可照常复用。
 */
const props = withDefaults(
  defineProps<{
    variant?: 'primary' | 'secondary' | 'ghost' | 'danger' | 'destructive'
    size?: 'sm' | 'md'
    type?: 'button' | 'submit'
    to?: string
    href?: string
    target?: string
    rel?: string
    disabled?: boolean
    loading?: boolean
  }>(),
  { variant: 'secondary', size: 'md', type: 'button' },
)

const attrs = useAttrs()
const CLICK_HANDLER_RE = /^onClick(?:Capture|Once|Passive)*$/
const TABINDEX_RE = /^tabindex$/i

const isLink = computed(() => Boolean(props.to || props.href))
const isDisabled = computed(() => Boolean(props.disabled || props.loading))
const safeRel = computed(() => props.rel ?? (props.target === '_blank' ? 'noopener noreferrer' : undefined))

const tag = computed(() => {
  if (isLink.value && isDisabled.value) return 'span'
  if (props.to) return resolveDynamicComponent('RouterLink')
  if (props.href) return 'a'
  return 'button'
})

// 禁用链接退化为 span 时原生不会拦截点击，必须过滤掉外层传进来的 onClick* 监听与 tabindex
const forwardedAttrs = computed(() => {
  const out: Record<string, unknown> = {}
  const blockClick = isLink.value && isDisabled.value
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') continue
    if (blockClick && (CLICK_HANDLER_RE.test(k) || TABINDEX_RE.test(k))) continue
    out[k] = v
  }
  return out
})

const componentAttrs = computed(() => {
  if (isLink.value) {
    if (isDisabled.value) return { role: 'link' as const, 'aria-disabled': 'true' as const }
    if (props.to) return { to: props.to, target: props.target, rel: safeRel.value }
    return { href: props.href, target: props.target, rel: safeRel.value }
  }
  return { type: props.type, disabled: isDisabled.value }
})

const mergedAttrs = computed(() => ({ ...forwardedAttrs.value, ...componentAttrs.value }))

const VARIANT_BASE = {
  primary: 'bg-primary border-transparent text-on-primary',
  secondary: 'bg-surface border-border-strong text-fg shadow-[0_1px_2px_rgb(0_0_0/0.04)]',
  ghost: 'bg-transparent border-transparent text-fg-muted',
  danger: 'bg-danger-bg border-transparent text-danger',
  destructive: 'bg-danger border-danger text-on-danger',
} as const

const VARIANT_HOVER = {
  primary: 'hover:bg-primary-hover',
  secondary: 'hover:bg-surface-muted',
  ghost: 'hover:bg-surface-muted hover:text-fg',
  danger: 'hover:bg-danger/15',
  destructive: 'hover:opacity-90',
} as const

const classes = computed(() => [
  'inline-flex items-center justify-center gap-1.5 rounded-full border font-medium whitespace-nowrap no-underline select-none',
  'transition-[background-color,border-color,color,opacity,transform] duration-(--qb-duration) ease-(--qb-ease)',
  props.size === 'sm' ? 'h-7 px-3 text-xs' : 'h-8 px-4 text-sm',
  VARIANT_BASE[props.variant],
  isDisabled.value
    ? 'opacity-50 cursor-not-allowed'
    : ['qb-touch cursor-pointer active:scale-[0.97]', VARIANT_HOVER[props.variant]],
])
</script>

<template>
  <component :is="tag" v-bind="mergedAttrs" :class="[classes, attrs.class]" :aria-busy="loading || undefined">
    <span v-if="loading" class="size-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden="true" />
    <slot />
  </component>
</template>
