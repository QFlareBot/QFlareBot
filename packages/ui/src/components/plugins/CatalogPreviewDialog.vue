<script setup lang="ts">
/** 市场批量安装的预检结果：就地弹出，确认后按依赖顺序写进清单，可立即构建一次或先暂存 */
import { computed } from 'vue'
import type { PreviewRow } from '../../composables/useCatalogInstall.js'
import type { CatalogPlugin } from '../../lib/catalog.js'
import QBadge from '../ui/QBadge.vue'
import QButton from '../ui/QButton.vue'
import QDialog from '../ui/QDialog.vue'
import PreviewDetails from './PreviewDetails.vue'

const props = defineProps<{
  rows: PreviewRow[] | null
  suggestions: Array<{ plugin: CatalogPlugin; services: string[] }>
  adding: string
  installing: boolean
  submittingMode?: 'build' | 'stage' | null
  installableCount: number
  blocked: Map<string, string[]>
  pendingCount?: number
}>()
const emit = defineEmits<{ cancel: []; stage: []; confirm: []; add: [name: string]; remove: [row: PreviewRow] }>()
const busy = computed(() => props.installing || !!props.adding)
</script>

<template>
  <QDialog :open="!!rows" labelledby="catalog-preview-title" size="lg" @close="!installing && emit('cancel')">
    <h2 id="catalog-preview-title" class="text-base font-semibold text-fg">安装预检</h2>
    <p class="mt-1 text-sm text-fg-muted">确认后按依赖顺序写进插件清单，可只触发一次构建，或先暂存、稍后与其他改动一并构建。</p>
    <ul v-if="rows" class="mt-4 flex flex-col gap-3">
      <li v-for="row in rows" :key="row.plugin.name" class="rounded-lg border border-border p-3">
        <div class="mb-1.5 flex flex-wrap items-center gap-2 text-sm">
          <span class="font-medium text-fg">{{ row.preview?.manifest.displayName ?? row.plugin.displayName ?? row.plugin.name }}</span>
          <span class="font-mono text-xs text-fg-muted">{{ row.preview?.plugin.name ?? row.plugin.name }}@{{ row.preview?.plugin.version ?? row.plugin.version }}</span>
          <QBadge v-if="row.error || blocked.has(row.plugin.name)" tone="danger">暂不可安装</QBadge>
          <QBadge v-else-if="row.preview?.missingDependencies?.length">依赖本批插件</QBadge>
          <QBadge v-else-if="row.preview?.previous">升级自 {{ row.preview.previous.version }}</QBadge>
          <QButton v-if="row.providerFor" size="sm" variant="ghost" class="ml-auto" :disabled="busy" :aria-label="`移除 ${row.plugin.name}`" @click="emit('remove', row)">移除</QButton>
        </div>
        <p v-if="row.error" class="text-xs break-words whitespace-pre-wrap text-danger">{{ row.error }}</p>
        <p v-else-if="blocked.has(row.plugin.name)" class="text-xs break-words whitespace-pre-wrap text-danger">
          <template v-if="suggestions.length">缺少必需服务 {{ blocked.get(row.plugin.name)?.join('、') }}。</template>
          <template v-else-if="rows.length > 1">
            必需服务尚未就绪：{{ blocked.get(row.plugin.name)?.join('、') }}。请检查同批提供者是否可安装，以及插件间是否相互依赖。
          </template>
          <template v-else>
            必需服务尚未就绪：{{ blocked.get(row.plugin.name)?.join('、') }}。请先安装提供者，或将其勾选到同一批安装。
          </template>
        </p>
        <p v-else-if="row.preview?.missingDependencies?.length" class="text-xs text-fg-muted">
          同批插件将先提供 {{ row.preview.missingDependencies.join('、') }}。
        </p>
        <PreviewDetails v-if="row.preview" :preview="row.preview" />
      </li>
    </ul>
    <div v-if="suggestions.length" class="mt-4">
      <h3 class="text-sm font-medium text-fg">推荐的依赖插件</h3>
      <ul class="mt-1 divide-y divide-border">
        <li v-for="{ plugin, services } in suggestions" :key="plugin.name" class="flex items-center gap-3 py-2">
          <div class="min-w-0 flex-1 break-words">
            <p class="text-sm text-fg">{{ plugin.displayName ?? plugin.name }}</p>
            <p class="text-xs text-fg-muted">{{ plugin.repo }} · {{ services.join('、') }}</p>
          </div>
          <QButton size="sm" :loading="adding === plugin.name" :disabled="busy" :aria-label="`将 ${plugin.name} 加入预检`" @click="emit('add', plugin.name)">加入预检</QButton>
        </li>
      </ul>
    </div>
    <div class="mt-5 flex flex-wrap justify-end gap-2">
      <QButton :disabled="installing" @click="emit('cancel')">取消</QButton>
      <QButton :loading="submittingMode === 'stage'" :disabled="busy || !installableCount" @click="emit('stage')">暂存，稍后构建</QButton>
      <QButton variant="primary" data-autofocus :loading="submittingMode === 'build' || (installing && !submittingMode)" :disabled="busy || !installableCount" @click="emit('confirm')">
        {{ pendingCount ? `确认安装 ${installableCount} 个并一并构建` : `确认安装 ${installableCount} 个，构建一次` }}
      </QButton>
    </div>
  </QDialog>
</template>
