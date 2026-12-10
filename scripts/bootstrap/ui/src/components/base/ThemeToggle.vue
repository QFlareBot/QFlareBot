<script setup lang="ts">
/** 外观三态切换：默认跟随系统，按 跟随系统 → 相反色 → 另一显式色 → 跟随系统 循环（与面板同一个设置） */
import { themeToggleLabel, useTheme } from '@panel/composables/useTheme.js'
import { Monitor, Moon, Sun } from 'lucide-vue-next'
import { computed } from 'vue'

const { mode, theme, nextMode, toggle } = useTheme()
const label = computed(() => themeToggleLabel(mode.value, theme.value, nextMode.value))
</script>

<template>
  <button
    type="button"
    class="flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-md text-fg-muted transition-[background-color,color,transform] duration-(--qb-duration) hover:bg-(--qb-nav-hover) hover:text-fg active:scale-90 pointer-coarse:size-11"
    :aria-label="label"
    :title="label"
    @click="toggle"
  >
    <Transition name="swap" type="transition" mode="out-in">
      <Monitor v-if="mode === 'system'" key="system" class="size-4" aria-hidden="true" />
      <Sun v-else-if="mode === 'light'" key="light" class="size-4" aria-hidden="true" />
      <Moon v-else key="dark" class="size-4" aria-hidden="true" />
    </Transition>
  </button>
</template>
