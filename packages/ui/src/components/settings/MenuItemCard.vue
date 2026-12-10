<script setup lang="ts">
/** 顶层菜单项卡片：名称（实时显示宽度 ≤10）、类型切换、按类型展开对应字段与排序删除 */
import { ChevronDown, ChevronUp, X } from 'lucide-vue-next'
import { computed, ref } from 'vue'
import {
  createSubMenuItem,
  MENU_NAME_MAX,
  MENU_TYPE_LABELS,
  MENU_TYPE_OPTIONS,
  type MenuDraftItem,
  type MenuItemErrors,
  type MenuItemType,
} from '../../lib/qqMenu.js'
import { displayWidth } from '../../lib/qqPanel.js'
import QBadge from '../ui/QBadge.vue'
import QField from '../ui/QField.vue'
import QInput from '../ui/QInput.vue'
import QSelect from '../ui/QSelect.vue'
import QSwitch from '../ui/QSwitch.vue'
import MenuSubItemList from './MenuSubItemList.vue'

const props = defineProps<{ item: MenuDraftItem; index: number; total: number; errors: MenuItemErrors }>()
const emit = defineEmits<{ 'update:item': [item: MenuDraftItem]; move: [to: number]; remove: [] }>()

const nameBlurred = ref(false)
const valueBlurred = ref(false)

function patch(next: Partial<MenuDraftItem>) {
  emit('update:item', { ...props.item, ...next })
}

function onTypeChange(type: string) {
  const nextType = type as MenuItemType
  valueBlurred.value = false
  patch({
    type: nextType,
    ...(nextType === 'menu' && !props.item.subItems.length ? { subItems: [createSubMenuItem()] } : {}),
  })
}

const width = computed(() => displayWidth(props.item.name))
const nameError = computed(() => (props.errors.name && (width.value > MENU_NAME_MAX || nameBlurred.value) ? props.errors.name : ''))
const valueError = computed(() => {
  if (!props.errors.value || props.item.type === 'menu') return ''
  // 正在输入 https:// 时先不闪红；输入了非 https:// 前缀或失焦后再提醒
  const badPrefix = props.item.type === 'link' && !!props.item.link.trim() && !'https://'.startsWith(props.item.link.trim())
  return badPrefix || valueBlurred.value ? props.errors.value : ''
})

const iconBtn =
  'flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-fg-muted transition-colors duration-(--qb-duration) disabled:pointer-events-none disabled:opacity-30 pointer-coarse:size-11'
</script>

<template>
  <div :data-item-id="item.id" class="rounded-md border border-border bg-surface p-3.5">
    <div class="-mt-1.5 -mr-1.5 mb-3 flex items-center gap-1">
      <div class="flex min-w-0 flex-1 items-center gap-2">
        <p class="min-w-0 truncate text-xs font-medium text-fg-muted">
          第 {{ index + 1 }} 项<span v-if="item.name.trim()" class="font-normal text-fg"> · {{ item.name.trim() }}</span>
        </p>
        <QBadge>{{ MENU_TYPE_LABELS[item.type] }}</QBadge>
      </div>
      <button type="button" data-move="up" :class="[iconBtn, 'hover:bg-surface-muted hover:text-fg']" :disabled="index === 0" :aria-label="`上移第 ${index + 1} 项`" @click="emit('move', index - 1)">
        <ChevronUp class="size-4" aria-hidden="true" />
      </button>
      <button
        type="button"
        data-move="down"
        :class="[iconBtn, 'hover:bg-surface-muted hover:text-fg']"
        :disabled="index === total - 1"
        :aria-label="`下移第 ${index + 1} 项`"
        @click="emit('move', index + 1)"
      >
        <ChevronDown class="size-4" aria-hidden="true" />
      </button>
      <button type="button" :class="[iconBtn, 'hover:bg-danger-bg hover:text-danger']" :aria-label="`删除第 ${index + 1} 项`" @click="emit('remove')">
        <X class="size-3.5" aria-hidden="true" />
      </button>
    </div>

    <div class="flex flex-col gap-3">
      <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div class="flex flex-col gap-1.5">
          <div class="flex items-center justify-between gap-2">
            <label :for="`${item.id}-name`" class="text-sm font-medium text-fg">名称<span class="text-danger" aria-hidden="true"> *</span></label>
            <span class="text-xs tabular-nums" :class="width > MENU_NAME_MAX ? 'text-danger' : 'text-fg-muted'">宽度 {{ width }}/{{ MENU_NAME_MAX }}</span>
          </div>
          <QInput
            :id="`${item.id}-name`"
            :model-value="item.name"
            placeholder="如 帮助（约 5 个汉字以内）"
            :invalid="!!nameError"
            :described-by="nameError ? `${item.id}-name-error` : undefined"
            @update:model-value="patch({ name: $event })"
            @blur="nameBlurred = true"
          />
          <p v-if="nameError" :id="`${item.id}-name-error`" class="text-xs text-danger" role="alert">{{ nameError }}</p>
        </div>

        <QField :id="`${item.id}-type`" label="类型">
          <QSelect :id="`${item.id}-type`" :model-value="item.type" :options="MENU_TYPE_OPTIONS" @update:model-value="onTypeChange" />
        </QField>
      </div>

      <QField v-if="item.type === 'send_message'" :id="`${item.id}-msg`" label="发送的消息" required hint="点击菜单后自动发给机器人的文字或命令" :error="valueError">
        <template #default="{ describedBy, invalid }">
          <QInput
            :id="`${item.id}-msg`"
            :model-value="item.sendMessage"
            placeholder="如 /help"
            :described-by="describedBy"
            :invalid="invalid"
            @update:model-value="patch({ sendMessage: $event })"
            @blur="valueBlurred = true"
          />
        </template>
      </QField>

      <QField v-else-if="item.type === 'link'" :id="`${item.id}-link`" label="跳转链接" required hint="必须是 https:// 开头的网址" :error="valueError">
        <template #default="{ describedBy, invalid }">
          <QInput
            :id="`${item.id}-link`"
            :model-value="item.link"
            mono
            placeholder="https://example.com"
            :described-by="describedBy"
            :invalid="invalid"
            @update:model-value="patch({ link: $event })"
            @blur="valueBlurred = true"
          />
        </template>
      </QField>

      <div v-else-if="item.type === 'switch'" class="flex flex-col gap-3">
        <QField :id="`${item.id}-sw`" label="开关标识（switch_id）" required hint="回调事件里靠它区分是哪一个开关" :error="valueError">
          <template #default="{ describedBy, invalid }">
            <QInput
              :id="`${item.id}-sw`"
              :model-value="item.switchId"
              mono
              placeholder="如 daily_push"
              :described-by="describedBy"
              :invalid="invalid"
              @update:model-value="patch({ switchId: $event })"
              @blur="valueBlurred = true"
            />
          </template>
        </QField>
        <div class="flex items-center justify-between gap-3 rounded-md bg-surface-muted/50 px-3 py-1">
          <div class="min-w-0">
            <p class="text-sm font-medium text-fg">默认开启</p>
            <p class="text-xs text-fg-muted">用户首次看到该按钮时的初始状态</p>
          </div>
          <QSwitch :model-value="item.switchDefault" label="默认开启" @update:model-value="patch({ switchDefault: $event })" />
        </div>
      </div>

      <MenuSubItemList
        v-else
        :items="item.subItems"
        :errors="errors.subItems"
        :parent-id="item.id"
        :list-error="errors.value"
        @update:items="patch({ subItems: $event })"
      />
    </div>
  </div>
</template>
