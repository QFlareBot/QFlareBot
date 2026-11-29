<script setup lang="ts">
import QButton from '../ui/QButton.vue'

defineProps<{ version: string; updateAvailable: boolean }>()
</script>

<template>
  <QButton
    variant="ghost"
    size="sm"
    class="relative min-h-9 min-w-0 font-mono"
    :aria-label="`框架版本 v${version}${updateAvailable ? '，有新版本可用' : ''}`"
    aria-haspopup="dialog"
  >
    <span class="truncate">v{{ version }}</span>
    <span v-if="updateAvailable" class="absolute top-1 right-1 size-1.5 rounded-full bg-accent" aria-hidden="true" />
  </QButton>
</template>
