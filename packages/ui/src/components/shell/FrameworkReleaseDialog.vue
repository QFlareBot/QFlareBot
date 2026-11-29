<script setup lang="ts">
import { computed } from 'vue'
import { FRAMEWORK_RELEASES_URL, type FrameworkRelease } from '../../lib/frameworkRelease.js'
import MarkdownView from '../MarkdownView.vue'
import QButton from '../ui/QButton.vue'
import QDialog from '../ui/QDialog.vue'

const props = defineProps<{
  open: boolean
  currentVersion?: string
  release: FrameworkRelease | null
  checking: boolean
  checkFailed: boolean
  updateAvailable: boolean | null
}>()
const emit = defineEmits<{ close: [] }>()

const publishedDate = computed(() => props.release && new Date(props.release.publishedAt).toLocaleDateString('zh-CN'))
const statusText = computed(() => {
  if (props.updateAvailable === true) return '有新版本可用'
  if (props.updateAvailable === false) return '暂无更高的正式版'
  if (props.checking) return '正在检查更新…'
  return props.release ? '暂时无法比较版本' : '暂时无法检查更新'
})
</script>

<template>
  <QDialog :open="open" labelledby="framework-release-title" @close="emit('close')">
    <h2 id="framework-release-title" tabindex="-1" data-autofocus class="text-base font-semibold text-fg">框架版本</h2>
    <dl class="mt-4 grid grid-cols-2 gap-3 rounded-md bg-surface-muted px-3 py-2.5 text-sm">
      <div class="min-w-0">
        <dt class="text-xs text-fg-muted">当前运行版本</dt>
        <dd class="mt-0.5 font-mono break-words text-fg">{{ currentVersion ? `v${currentVersion}` : '—' }}</dd>
      </div>
      <div class="min-w-0">
        <dt class="text-xs text-fg-muted">上游最新正式版</dt>
        <dd class="mt-0.5 font-mono break-words text-fg">{{ release ? `v${release.version}` : '—' }}</dd>
      </div>
    </dl>
    <div class="mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs text-fg-muted">
      <p role="status">
        <span :class="updateAvailable && 'font-medium text-accent'">{{ statusText }}</span>
        <span v-if="checkFailed && release" class="block text-warning">刷新失败，显示上次检查结果</span>
      </p>
      <time v-if="release" :datetime="release.publishedAt">{{ publishedDate }} 发布</time>
    </div>
    <section v-if="release?.summary" class="mt-4 border-t border-border pt-4">
      <h3 class="mb-2 text-sm font-medium text-fg">更新摘要</h3>
      <MarkdownView :source="release.summary" class="text-sm text-fg" />
    </section>
    <div class="mt-5 flex flex-wrap items-center justify-between gap-3">
      <div class="flex flex-wrap gap-x-3 gap-y-1 text-xs font-medium text-accent">
        <a :href="release?.url ?? `${FRAMEWORK_RELEASES_URL}/latest`" target="_blank" rel="noopener" class="underline-offset-2 hover:underline">完整发布说明</a>
        <a href="https://qflarebot.github.io/maintenance" target="_blank" rel="noopener" class="underline-offset-2 hover:underline">如何升级</a>
      </div>
      <QButton size="sm" @click="emit('close')">关闭</QButton>
    </div>
  </QDialog>
</template>
