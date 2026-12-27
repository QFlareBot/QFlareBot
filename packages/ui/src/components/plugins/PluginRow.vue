<script setup lang="ts">
/** 已装插件列表的一行：开关、名称与状态、检查 / 执行更新，点主体进详情 */
import { ChevronRight } from 'lucide-vue-next'
import { computed } from 'vue'
import type { PluginInfo } from '../../api/types.js'
import type { BuildState } from '../../composables/useBuildState.js'
import type { PluginUpdates } from '../../composables/usePluginUpdates.js'
import QBadge from '../ui/QBadge.vue'
import QButton from '../ui/QButton.vue'
import QSwitch from '../ui/QSwitch.vue'

const props = defineProps<{ plugin: PluginInfo; build: BuildState; updates: PluginUpdates }>()
const emit = defineEmits<{ toggle: [enabled: boolean] }>()

const p = computed(() => props.plugin)
const managed = computed(() => props.build.managedOf(p.value))
const update = computed(() => props.updates.available.value[p.value.name])
const diff = computed(() => {
  const changes = update.value?.diff
  return changes && Object.values(changes).some((items) => items.length) ? changes : undefined
})
const upgradeFailed = computed(() => !!managed.value?.buildError || managed.value?.lastRecord?.status === 'failed')

const summary = computed(() => {
  const x = p.value
  return [
    x.commands.length && `${x.commands.length} 个命令`,
    x.cards?.length && `${x.cards.length} 条卡片规则`,
    x.events.length && `${x.events.length} 个事件`,
    x.buttons.length && `${x.buttons.length} 个按键`,
    x.cron.length && `${x.cron.length} 个定时`,
    x.routes.length && `${x.routes.length} 个路由`,
  ]
    .filter(Boolean)
    .join(' · ')
})
</script>

<template>
  <li class="flex flex-wrap items-center gap-x-2 py-1 pr-3 pl-2 transition-colors duration-(--qb-duration) hover:bg-surface-muted/60">
    <!-- 有插件可更新时才留出勾选的位置，平时开关贴着左边 -->
    <span v-if="Object.keys(updates.available.value).length" class="flex w-6 shrink-0 justify-center">
      <input
        v-if="update"
        type="checkbox"
        :checked="updates.selected.value.has(p.name)"
        :disabled="updates.updatingBatch.value || !!updates.updating.value || updates.checkingBusy.value"
        :aria-label="`选中 ${p.displayName} 的更新`"
        @change="updates.toggleSelected(p.name, ($event.target as HTMLInputElement).checked)"
      />
    </span>
    <QSwitch :model-value="p.enabled" :label="`${p.enabled ? '禁用' : '启用'} ${p.displayName}`" :disabled="!!p.error" @update:model-value="emit('toggle', $event)" />
    <RouterLink :to="`/plugins/${p.name}`" class="flex min-w-0 flex-1 items-center gap-3 py-2.5">
      <div class="min-w-0 flex-1">
        <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span class="text-sm font-medium text-fg">{{ p.displayName }}</span>
          <span class="font-mono text-xs text-fg-muted">{{ p.name }}@{{ p.version }}</span>
          <QBadge v-if="p.error" tone="danger">加载失败</QBadge>
          <QBadge v-else-if="!p.enabled">已禁用</QBadge>
          <QBadge v-if="!p.installed">内置</QBadge>
          <QBadge v-if="p.ui" tone="accent">有页面</QBadge>
          <QBadge v-if="p.removing" tone="warning">卸载待生效</QBadge>
          <QBadge v-else-if="managed?.state === 'differs'" :tone="upgradeFailed ? 'danger' : 'warning'">
            {{ upgradeFailed ? '升级失败' : `待升级到 ${managed.version}` }}
          </QBadge>
          <QBadge v-if="update" tone="warning" class="qb-pop">可更新：{{ updates.updateLabel(p, update) }}</QBadge>
        </div>
        <p class="mt-0.5 truncate text-xs text-fg-muted">{{ p.error ?? p.description ?? summary }}</p>
        <p v-if="update?.newPermissions.length" class="text-xs text-warning">新版本新增权限：{{ update.newPermissions.join('、') }}</p>
        <p v-if="update?.newDurableObjects.length" class="text-xs text-warning">
          新版本新增 Durable Object 类（{{ update.newDurableObjects.join('、') }}）：会随主模块求值且无版本预览地址；默认模板自动声明，旧版 migrations 模板需同步维护迁移
        </p>
      </div>
      <span class="hidden shrink-0 text-xs text-fg-muted lg:block">{{ summary }}</span>
    </RouterLink>
    <QButton
      v-if="update"
      size="sm"
      variant="primary"
      :loading="updates.updating.value === p.name"
      :disabled="updates.updatingBatch.value || (!!updates.updating.value && updates.updating.value !== p.name) || updates.checkingBusy.value"
      @click="updates.updateOne(p)"
    >
      {{ build.changes.value.length ? '更新并构建' : '更新' }}
    </QButton>
    <QButton
      v-else-if="updates.canCheck(p)"
      size="sm"
      variant="ghost"
      :loading="updates.checking.value === p.name"
      :disabled="updates.updatingBatch.value || !!updates.updating.value || updates.checkingAll.value || (!!updates.checking.value && updates.checking.value !== p.name)"
      @click="updates.checkOne(p)"
    >
      {{ updates.checkedLatest.value[p.name] ? '已是最新' : '检查更新' }}
    </QButton>
    <ChevronRight class="size-4 shrink-0 text-fg-subtle" aria-hidden="true" />
    <details v-if="diff" :key="update?.sha" class="min-w-0 basis-full pb-2 pl-8 text-xs leading-5 break-all text-fg-muted sm:pl-21">
      <summary class="cursor-pointer hover:text-fg">
        更新预览
        <span v-if="diff.addedCommands.length"> · 新增 {{ diff.addedCommands.length }} 条指令</span>
        <span v-if="diff.removedCommands.length"> · 移除 {{ diff.removedCommands.length }} 条指令</span>
        <span v-if="diff.addedRequiredConfig.length" class="text-warning"> · 新增 {{ diff.addedRequiredConfig.length }} 项必填配置</span>
        <span v-if="diff.invalidatedAliases.length" class="text-warning"> · {{ diff.invalidatedAliases.length }} 个别名将失效</span>
      </summary>
      <div class="mt-1 border-l border-border pl-3">
        <p v-if="diff.addedCommands.length">新增指令　{{ diff.addedCommands.join('、') }}</p>
        <p v-if="diff.removedCommands.length">移除指令　{{ diff.removedCommands.join('、') }}</p>
        <p v-if="diff.addedRequiredConfig.length">新增必填配置　{{ diff.addedRequiredConfig.join('、') }}</p>
        <p v-for="rule in diff.invalidatedAliases" :key="rule.plugin + '/' + rule.alias">
          自定义别名「{{ rule.alias }} → {{ rule.command }}」将失效，可在
          <RouterLink :to="`/plugins/${rule.plugin}`" class="text-accent hover:underline">{{ rule.plugin }} 的运行规则</RouterLink>
          中调整。
        </p>
      </div>
    </details>
  </li>
</template>
