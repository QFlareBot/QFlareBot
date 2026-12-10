<script setup lang="ts">
/** 子菜单项列表（最多 5 项）：名称实时宽度提示、发送消息 / 跳转链接切换与排序 */
import { ChevronDown, ChevronUp, Plus, X } from 'lucide-vue-next'
import { nextTick, ref } from 'vue'
import { createSubMenuItem, SUB_ITEMS_MAX, SUB_MENU_TYPE_OPTIONS, SUB_NAME_MAX, type SubItemErrors, type SubMenuDraftItem, type SubMenuItemType } from '../../lib/qqMenu.js'
import { displayWidth } from '../../lib/qqPanel.js'
import { moveItem, removeAt } from '../../lib/schemaForm.js'
import QInput from '../ui/QInput.vue'
import QSelect from '../ui/QSelect.vue'

const props = defineProps<{ items: SubMenuDraftItem[]; errors: SubItemErrors[]; parentId: string; listError?: string }>()
const emit = defineEmits<{ 'update:items': [items: SubMenuDraftItem[]] }>()

const root = ref<HTMLElement | null>(null)
const blurred = ref(new Set<string>())
const markBlurred = (key: string) => (blurred.value = new Set(blurred.value).add(key))

const patch = (i: number, next: Partial<SubMenuDraftItem>) => emit('update:items', props.items.map((item, idx) => (idx === i ? { ...item, ...next } : item)))
function onTypeChange(i: number, sub: SubMenuDraftItem, type: string) {
  // 切换动作类型后清掉值字段失焦记录，免得刚露出的空输入框立刻闪红
  if (blurred.value.has(`${sub.id}:value`)) {
    const next = new Set(blurred.value)
    next.delete(`${sub.id}:value`)
    blurred.value = next
  }
  patch(i, { type: type as SubMenuItemType })
}
const add = () => props.items.length < SUB_ITEMS_MAX && emit('update:items', [...props.items, createSubMenuItem()])
const remove = (i: number) => emit('update:items', removeAt(props.items, i))

async function move(from: number, to: number) {
  const id = props.items[from]?.id
  emit('update:items', moveItem(props.items, from, to))
  await nextTick()
  const card = root.value?.querySelector(`[data-sub-id="${id}"]`)
  const dir = to < from ? 'up' : 'down'
  const btn = card?.querySelector<HTMLButtonElement>(`[data-move="${dir}"]:not(:disabled)`) ?? card?.querySelector<HTMLButtonElement>('[data-move]:not(:disabled)')
  btn?.focus()
}

function nameError(sub: SubMenuDraftItem, i: number): string {
  const err = props.errors[i]?.name ?? ''
  return err && (displayWidth(sub.name) > SUB_NAME_MAX || blurred.value.has(`${sub.id}:name`)) ? err : ''
}

function valueError(sub: SubMenuDraftItem, i: number): string {
  const err = props.errors[i]?.value ?? ''
  if (!err) return ''
  // 正在敲 https:// 时先不闪红，明显不是 https:// 或失焦后再提醒
  const badPrefix = sub.type === 'link' && !!sub.link.trim() && !'https://'.startsWith(sub.link.trim())
  return badPrefix || blurred.value.has(`${sub.id}:value`) ? err : ''
}

const iconBtn =
  'flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-fg-muted transition-colors duration-(--qb-duration) disabled:pointer-events-none disabled:opacity-30 pointer-coarse:size-11'
</script>

<template>
  <div ref="root" class="flex flex-col gap-2">
    <div class="flex items-center justify-between gap-2">
      <p class="text-xs font-medium text-fg-muted">子菜单项</p>
      <span class="text-xs tabular-nums" :class="items.length > SUB_ITEMS_MAX ? 'text-danger' : 'text-fg-muted'">{{ items.length }}/{{ SUB_ITEMS_MAX }}</span>
    </div>

    <TransitionGroup name="list" tag="div" class="flex flex-col gap-2">
      <div v-for="(sub, i) in items" :key="sub.id" :data-sub-id="sub.id" class="rounded-md border border-border bg-surface-muted/40 p-2.5">
        <div class="-mt-1 -mr-1 mb-2 flex items-center gap-0.5">
          <p class="min-w-0 flex-1 truncate text-xs text-fg-muted">
            子项 {{ i + 1 }}<span v-if="sub.name.trim()" class="font-normal text-fg"> · {{ sub.name.trim() }}</span>
          </p>
          <button type="button" data-move="up" :class="[iconBtn, 'hover:bg-surface-muted hover:text-fg']" :disabled="i === 0" :aria-label="`上移第 ${i + 1} 个子项`" @click="move(i, i - 1)">
            <ChevronUp class="size-3.5" aria-hidden="true" />
          </button>
          <button type="button" data-move="down" :class="[iconBtn, 'hover:bg-surface-muted hover:text-fg']" :disabled="i === items.length - 1" :aria-label="`下移第 ${i + 1} 个子项`" @click="move(i, i + 1)">
            <ChevronDown class="size-3.5" aria-hidden="true" />
          </button>
          <button type="button" :class="[iconBtn, 'hover:bg-danger-bg hover:text-danger']" :aria-label="`删除第 ${i + 1} 个子项`" @click="remove(i)">
            <X class="size-3.5" aria-hidden="true" />
          </button>
        </div>

        <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <div>
            <div class="mb-1 flex items-center justify-between gap-2">
              <label :for="`${parentId}-sn-${sub.id}`" class="text-xs text-fg-muted">名称</label>
              <span class="text-xs tabular-nums" :class="displayWidth(sub.name) > SUB_NAME_MAX ? 'text-danger' : 'text-fg-muted'">{{ displayWidth(sub.name) }}/{{ SUB_NAME_MAX }}</span>
            </div>
            <QInput
              :id="`${parentId}-sn-${sub.id}`"
              :model-value="sub.name"
              placeholder="如 查状态"
              :invalid="!!nameError(sub, i)"
              :described-by="nameError(sub, i) ? `${parentId}-sne-${sub.id}` : undefined"
              @update:model-value="patch(i, { name: $event })"
              @blur="markBlurred(`${sub.id}:name`)"
            />
            <p v-if="nameError(sub, i)" :id="`${parentId}-sne-${sub.id}`" class="mt-1 text-xs text-danger" role="alert">{{ nameError(sub, i) }}</p>
          </div>
          <div>
            <label :for="`${parentId}-st-${sub.id}`" class="mb-1 block text-xs text-fg-muted">动作</label>
            <QSelect :id="`${parentId}-st-${sub.id}`" :model-value="sub.type" :options="SUB_MENU_TYPE_OPTIONS" @update:model-value="onTypeChange(i, sub, $event)" />
          </div>
        </div>

        <div class="mt-2.5">
          <label :for="`${parentId}-sv-${sub.id}`" class="mb-1 block text-xs text-fg-muted">{{ sub.type === 'send_message' ? '发送的消息' : '跳转链接' }}</label>
          <QInput
            :id="`${parentId}-sv-${sub.id}`"
            :model-value="sub.type === 'send_message' ? sub.sendMessage : sub.link"
            :mono="sub.type === 'link'"
            :placeholder="sub.type === 'send_message' ? '点击后发给机器人的内容，如 /status' : 'https://example.com'"
            :invalid="!!valueError(sub, i)"
            :described-by="valueError(sub, i) ? `${parentId}-sve-${sub.id}` : undefined"
            @update:model-value="patch(i, sub.type === 'send_message' ? { sendMessage: $event } : { link: $event })"
            @blur="markBlurred(`${sub.id}:value`)"
          />
          <p v-if="valueError(sub, i)" :id="`${parentId}-sve-${sub.id}`" class="mt-1 text-xs text-danger" role="alert">{{ valueError(sub, i) }}</p>
        </div>
      </div>
    </TransitionGroup>

    <p v-if="listError" class="text-xs text-danger" role="alert">{{ listError }}</p>
    <div>
      <button
        type="button"
        class="qb-touch inline-flex h-7 cursor-pointer items-center gap-1 rounded-full px-2.5 text-xs font-medium text-fg-muted transition-colors duration-(--qb-duration) hover:bg-surface-muted hover:text-fg disabled:cursor-not-allowed disabled:opacity-40"
        :disabled="items.length >= SUB_ITEMS_MAX"
        @click="add"
      >
        <Plus class="size-3.5" aria-hidden="true" />添加子菜单项
      </button>
    </div>
  </div>
</template>
