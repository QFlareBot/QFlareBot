<script setup lang="ts">
/** 模态对话框：遮罩、Esc 与点遮罩关闭、焦点困在里面、关掉后焦点回到打开它的元素 */
import { nextTick, onBeforeUnmount, ref, toRef, watch } from 'vue'
import { useScrollLock } from '../../composables/useScrollLock.js'
import { focusFirst, trapTab } from '../../lib/focusTrap.js'

const props = withDefaults(
  defineProps<{
    open: boolean
    labelledby?: string
    describedby?: string
    role?: 'dialog' | 'alertdialog'
    size?: 'md' | 'lg'
    /** false 时禁止点遮罩与按 Esc 关闭（用于一次性明文密钥等不可恢复弹窗） */
    dismissible?: boolean
  }>(),
  { role: 'dialog', size: 'md', dismissible: true },
)
const emit = defineEmits<{ close: []; afterLeave: [] }>()

const panel = ref<HTMLElement | null>(null)
let opener: HTMLElement | null = null
let disposed = false

useScrollLock(toRef(props, 'open'))

function restoreFocus() {
  const target = opener
  opener = null
  if (target?.isConnected) target.focus({ preventScroll: true })
}

watch(
  () => props.open,
  async (open) => {
    if (open) {
      opener = document.activeElement as HTMLElement | null
      await nextTick()
      if (!disposed && props.open && panel.value) focusFirst(panel.value)
    } else {
      restoreFocus()
    }
  },
  { immediate: true },
)

onBeforeUnmount(() => {
  disposed = true
  restoreFocus()
})

function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape') {
    e.stopPropagation()
    if (props.dismissible) emit('close')
  } else if (panel.value) trapTab(e, panel.value)
}
</script>

<template>
  <Teleport to="body">
    <Transition name="dialog" :duration="{ enter: 480, leave: 200 }" @after-leave="emit('afterLeave')">
      <div
        v-if="open"
        class="fixed inset-0 z-50 grid place-items-center bg-overlay p-4 backdrop-blur-[6px]"
        @mousedown.self="dismissible && emit('close')"
        @keydown="onKeydown"
      >
        <div
          ref="panel"
          :role="role"
          aria-modal="true"
          :aria-labelledby="labelledby"
          :aria-describedby="describedby"
          tabindex="-1"
          class="qb-dialog max-h-[calc(100dvh-2rem)] w-full overflow-y-auto rounded-xl border border-card-border bg-surface p-5 shadow-overlay outline-none"
          :class="size === 'lg' ? 'max-w-xl' : 'max-w-md'"
        >
          <slot />
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
