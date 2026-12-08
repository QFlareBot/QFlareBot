<script setup lang="ts">
/** 最近事件：桌面是表格，手机是一条一张的卡片（表格在窄屏上要横向滚，看不全） */
import { computed } from 'vue'
import type { EventRecord, MatchRecord } from '../api/types.js'
import QBadge from './ui/QBadge.vue'
import StatusDot from './ui/StatusDot.vue'

const props = defineProps<{ events: EventRecord[]; showContent: boolean }>()

function parseMatched(raw: string): MatchRecord[] {
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as MatchRecord[]) : []
  } catch {
    return []
  }
}
function parseErrorCount(raw: string): number {
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.length : 0
  } catch {
    return 0
  }
}
function buildOutcome(e: EventRecord, errors: number): { tone: 'success' | 'danger' | 'neutral'; label: string } {
  if (errors) return { tone: 'danger', label: `${errors} 个错误` }
  if (e.failed) return { tone: 'danger', label: `发送失败 ${e.failed} 条` }
  if (e.outbox) return { tone: 'success', label: `回复 ${e.outbox} 条` }
  return { tone: 'neutral', label: '无回复' }
}
const fmtTime = (ts: number) => new Date(ts).toLocaleTimeString('zh-CN', { hour12: false })
const SCENE: Record<string, string> = { group: '群聊', c2c: '单聊', guild: '频道', guild_dm: '频道私信', unknown: '—' }

/** 桌面和手机两套视图同时在 DOM 里，预先解析一次避免每次渲染重复 JSON.parse */
const rows = computed(() =>
  props.events.map((e) => ({
    id: e.id,
    content: e.content,
    time: fmtTime(e.ts),
    name: e.event.replace(/^qq\./, ''),
    scene: SCENE[e.scene] ?? (e.scene || '—'),
    matched: parseMatched(e.matched),
    outcome: buildOutcome(e, parseErrorCount(e.errors)),
  })),
)
</script>

<template>
  <!-- 手机：卡片列表 -->
  <TransitionGroup tag="ul" name="row" class="divide-y divide-border md:hidden">
    <li v-for="row in rows" :key="row.id" class="flex flex-col gap-1.5 px-4 py-3">
      <div class="flex items-center justify-between gap-3">
        <span class="font-mono text-xs text-fg">{{ row.name }}</span>
        <span class="shrink-0 font-mono text-xs text-fg-subtle">{{ row.time }}</span>
      </div>
      <p v-if="showContent && row.content" class="truncate text-sm text-fg">{{ row.content }}</p>
      <div class="flex flex-wrap items-center gap-1.5 text-xs">
        <span class="text-fg-muted">{{ row.scene }}</span>
        <QBadge v-for="m in row.matched" :key="m.plugin + m.name">{{ m.plugin }}<span class="text-fg-subtle">/{{ m.name }}</span></QBadge>
        <StatusDot :tone="row.outcome.tone" :label="row.outcome.label" class="ml-auto text-xs" />
      </div>
    </li>
  </TransitionGroup>

  <!-- 桌面：表格 -->
  <div class="hidden overflow-x-auto md:block">
    <table class="qb-table">
      <thead>
        <tr><th>时间</th><th>事件</th><th>场景</th><th v-if="showContent">内容</th><th>命中</th><th>结果</th></tr>
      </thead>
      <!-- 轮询拉到的新事件淡入并短暂高亮；首屏不做（TransitionGroup 默认不对初次渲染动画） -->
      <TransitionGroup tag="tbody" name="row">
        <tr v-for="row in rows" :key="row.id">
          <td class="font-mono text-xs text-fg-muted">{{ row.time }}</td>
          <td class="font-mono text-xs">{{ row.name }}</td>
          <td class="text-fg-muted">{{ row.scene }}</td>
          <td v-if="showContent" class="max-w-64 truncate" :title="row.content">{{ row.content || '—' }}</td>
          <td>
            <span class="flex flex-wrap gap-1">
              <QBadge v-for="m in row.matched" :key="m.plugin + m.name">{{ m.plugin }}<span class="text-fg-subtle">/{{ m.name }}</span></QBadge>
              <span v-if="!row.matched.length" class="text-xs text-fg-subtle">无</span>
            </span>
          </td>
          <td><StatusDot :tone="row.outcome.tone" :label="row.outcome.label" /></td>
        </tr>
      </TransitionGroup>
    </table>
  </div>
</template>
