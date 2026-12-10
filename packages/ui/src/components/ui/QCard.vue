<script setup lang="ts">
/** flush：内容区不留内边距（表格、列表直接贴边），与标题之间画一条分隔线；divider=false 去掉这条线（内容折叠起来时） */
withDefaults(defineProps<{ title?: string; description?: string; flush?: boolean; divider?: boolean }>(), { divider: true })
</script>

<template>
  <section class="rounded-lg border border-card-border bg-surface shadow-card">
    <header v-if="title || $slots.actions" class="flex min-h-12 flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 pt-3.5 pb-2.5">
      <div v-if="title || description" class="min-w-0 flex-1 basis-44">
        <h2 v-if="title" class="text-sm font-semibold text-fg">{{ title }}</h2>
        <p v-if="description" class="mt-0.5 text-xs text-pretty text-fg-muted">{{ description }}</p>
      </div>
      <div v-if="$slots.actions" class="flex max-w-full shrink-0 flex-wrap items-center gap-2" :class="!(title || description) && 'ml-auto'">
        <slot name="actions" />
      </div>
    </header>
    <div :class="flush ? divider && 'border-t border-border' : title || $slots.actions ? 'px-4 pt-1 pb-4' : 'p-4'"><slot /></div>
  </section>
</template>
