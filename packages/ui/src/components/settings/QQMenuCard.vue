<script setup lang="ts">
/**
 * 单聊自定义菜单：仅单聊场景、全局一份，PUT 整体覆盖（5 QPM）。
 * 可视化编辑 4 种顶层菜单项与子菜单；支持读取线上配置回填，特殊字段可展开直接编辑 JSON。
 */
import { ChevronRight, LayoutList, Plus, Trash2 } from 'lucide-vue-next'
import { computed, nextTick, ref } from 'vue'
import { api } from '../../api/client.js'
import { useConfirm } from '../../composables/useConfirm.js'
import { useToast } from '../../composables/useToast.js'
import { trackUnsaved } from '../../composables/useUnsavedGuard.js'
import { createMenuItem, extractRawMenu, MENU_ITEMS_MAX, menuBody, parseMenuResponse, validateMenu, validateMenuItem, type MenuDraftItem } from '../../lib/qqMenu.js'
import { explainPlatformError } from '../../lib/qqPanel.js'
import { moveItem, parseJsonDraft, removeAt } from '../../lib/schemaForm.js'
import QBadge from '../ui/QBadge.vue'
import QButton from '../ui/QButton.vue'
import QCard from '../ui/QCard.vue'
import QCollapse from '../ui/QCollapse.vue'
import QEmpty from '../ui/QEmpty.vue'
import QField from '../ui/QField.vue'
import QTextarea from '../ui/QTextarea.vue'
import MenuItemCard from './MenuItemCard.vue'

const { push } = useToast()
const confirm = useConfirm()

const items = ref<MenuDraftItem[]>([])
const savedBody = ref(JSON.stringify(menuBody([])))
const loadedFromQQ = ref(false)
const unsupportedFields = ref<string[]>([])
/** 线上响应带有可视化编辑器未覆盖的字段时，保留原始 { menu } JSON 供高级编辑区回填 */
const remoteRawMenu = ref('')

const RESULT_TONE = {
  success: 'bg-success-bg text-success',
  warning: 'bg-warning-bg text-warning',
  danger: 'bg-danger-bg text-danger',
} as const

const loading = ref(false)
const saving = ref(false)
const result = ref<{ tone: keyof typeof RESULT_TONE; text: string } | null>(null)
const listRoot = ref<HTMLElement | null>(null)

const itemErrors = computed(() => items.value.map(validateMenuItem))
const problem = computed(() => validateMenu(items.value))

const rawOpen = ref(false)
const rawBody = ref('')
const rawSnapshot = ref('')
let rawSeq = 0
const rawParsed = computed(() => parseJsonDraft(rawBody.value))
const rawError = computed(() => (!rawParsed.value.ok ? rawParsed.value.error : ''))

const visualDirty = computed(() => JSON.stringify(menuBody(items.value)) !== savedBody.value)
const dirty = computed(() => visualDirty.value || (rawOpen.value && rawBody.value !== rawSnapshot.value))
trackUnsaved(() => dirty.value)

const addItem = () => {
  if (items.value.length < MENU_ITEMS_MAX) items.value = [...items.value, createMenuItem()]
}
const setItem = (i: number, next: MenuDraftItem) => (items.value = items.value.map((cur, idx) => (idx === i ? next : cur)))
const removeItem = (i: number) => (items.value = removeAt(items.value, i))

async function moveMenuItem(from: number, to: number) {
  const id = items.value[from]?.id
  items.value = moveItem(items.value, from, to)
  await nextTick()
  const card = listRoot.value?.querySelector(`[data-item-id="${id}"]`)
  const dir = to < from ? 'up' : 'down'
  const btn = card?.querySelector<HTMLButtonElement>(`[data-move="${dir}"]:not(:disabled)`) ?? card?.querySelector<HTMLButtonElement>('[data-move]:not(:disabled)')
  btn?.focus()
}

function syncRaw() {
  rawSeq += 1
  rawBody.value = rawSnapshot.value =
    !visualDirty.value && unsupportedFields.value.length && remoteRawMenu.value
      ? remoteRawMenu.value
      : JSON.stringify(menuBody(items.value), null, 2)
}

function toggleRaw() {
  rawOpen.value = !rawOpen.value
  if (rawOpen.value) syncRaw()
  else rawSeq += 1
}

function sendRaw() {
  if (rawBody.value.trim() && rawParsed.value.ok) void send(rawParsed.value.value, false, rawBody.value)
}

function applyParsed(data: unknown, rawJson = '') {
  const parsed = parseMenuResponse(data)
  items.value = parsed.items
  unsupportedFields.value = parsed.unsupportedFields
  savedBody.value = JSON.stringify(menuBody(parsed.items))
  loadedFromQQ.value = true
  remoteRawMenu.value = rawJson
  return parsed
}

async function clearAll() {
  if (!items.value.length) return
  if (!(await confirm({ title: '清空列表里的菜单项？', message: '这只会先清空这里的草稿，保存后才会清空 QQ 里的菜单。', confirmText: '清空', danger: true }))) return
  items.value = []
  unsupportedFields.value = []
}

async function loadMenu() {
  if (dirty.value && !(await confirm({ title: '重新读取线上菜单？', message: '当前还没保存的修改会被 QQ 里的配置覆盖。', confirmText: '重新读取', danger: true }))) return
  loading.value = true
  result.value = null
  try {
    const res = await api.qqMenu()
    if (!res.ok) return void (result.value = { tone: 'danger', text: explainPlatformError(res.status, res.data) })
    const menu = extractRawMenu(res.data)
    const rawJson = menu ? JSON.stringify({ menu }, null, 2) : ''
    const parsed = applyParsed(res.data, rawJson)
    if (rawOpen.value) syncRaw()
    result.value = parsed.items.length
      ? { tone: 'success', text: `已读取当前菜单（共 ${parsed.items.length} 项）` }
      : parsed.unsupportedFields.length
        ? { tone: 'warning', text: '已读取当前菜单，但包含可视化编辑器暂不支持的项，请展开下方 JSON 查看' }
        : { tone: 'success', text: '当前线上没有配置单聊菜单' }
  } catch (e) {
    result.value = { tone: 'danger', text: (e as Error).message }
  } finally {
    loading.value = false
  }
}

async function send(body: unknown, fromVisual: boolean, rawText = '') {
  const myRawSeq = rawSeq
  saving.value = true
  result.value = null
  try {
    const res = await api.saveQQMenu(body)
    if (!res.ok) {
      result.value = { tone: 'danger', text: explainPlatformError(res.status, res.data) }
      return void push('保存失败', 'error')
    }
    const isClear = fromVisual && !items.value.length
    result.value = { tone: 'success', text: isClear ? '已清空单聊菜单。手机 QQ 里重新进一次单聊就能看到变化' : '菜单已保存到 QQ。手机 QQ 里重新进一次单聊就能看到' }
    push(isClear ? '菜单已清空' : '菜单已保存', 'success')
    if (fromVisual) {
      savedBody.value = JSON.stringify(body)
      loadedFromQQ.value = true
      unsupportedFields.value = []
      remoteRawMenu.value = ''
      if (rawOpen.value) syncRaw()
    } else {
      if (myRawSeq === rawSeq) rawSnapshot.value = rawText
      applyParsed(body, rawText)
    }
  } catch (e) {
    result.value = { tone: 'danger', text: (e as Error).message }
  } finally {
    saving.value = false
  }
}

async function saveVisual() {
  if (problem.value) return
  if (!items.value.length && !(await confirm({ title: '清空单聊自定义菜单？', message: '会向 QQ 写入空菜单，单聊会话里的自定义菜单入口将被移除。', confirmText: '确认清空', danger: true }))) return
  await send(menuBody(items.value), true)
}
</script>

<template>
  <QCard title="单聊自定义菜单" description="单聊会话里的快捷入口，全局一份，保存即整体覆盖。最多 10 项，名称不超过 10 宽（约 5 个汉字）">
    <template #actions>
      <QBadge v-if="dirty" tone="warning">未保存</QBadge>
      <QButton size="sm" variant="ghost" :loading="loading" :disabled="saving" @click="loadMenu">读取当前菜单</QButton>
    </template>

    <div class="flex flex-col gap-4">
      <p v-if="unsupportedFields.length" class="rounded-md bg-warning-bg px-3 py-2 text-xs text-warning" role="status">
        线上菜单包含可视化编辑器暂不支持的字段（{{ unsupportedFields.join('、') }}）。直接点下方保存会忽略它们，如需保留请展开底部的 JSON 编辑区保存。
      </p>

      <QEmpty
        v-if="!items.length"
        :icon="LayoutList"
        title="还没有菜单项"
        description="点下方按钮开始配置，或先点右上角读取线上已有菜单。保存空列表会清空 QQ 里的单聊菜单。"
        class="rounded-lg border border-dashed border-border py-8"
      >
        <QButton size="sm" @click="addItem"><Plus class="size-3.5" aria-hidden="true" />添加菜单项</QButton>
      </QEmpty>

      <template v-else>
        <div ref="listRoot">
          <TransitionGroup name="list" tag="div" class="flex flex-col gap-3">
            <MenuItemCard
              v-for="(item, i) in items"
              :key="item.id"
              :item="item"
              :index="i"
              :total="items.length"
              :errors="itemErrors[i]!"
              @update:item="setItem(i, $event)"
              @move="moveMenuItem(i, $event)"
              @remove="removeItem(i)"
            />
          </TransitionGroup>
        </div>

        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex items-center gap-2.5">
            <QButton size="sm" :disabled="items.length >= MENU_ITEMS_MAX" @click="addItem"><Plus class="size-3.5" aria-hidden="true" />添加菜单项</QButton>
            <span class="text-xs text-fg-muted tabular-nums">{{ items.length }}/{{ MENU_ITEMS_MAX }} 项</span>
          </div>
          <QButton size="sm" variant="ghost" :disabled="saving || loading" @click="clearAll"><Trash2 class="size-3.5" aria-hidden="true" />清空全部</QButton>
        </div>
      </template>

      <p class="text-xs text-fg-muted">名称宽度按汉字算 2、英文算 1（顶层 ≤10，子菜单 ≤14）。保存会整体覆盖线上配置，每分钟最多 5 次。</p>

      <div class="flex flex-wrap items-center gap-2">
        <QButton :variant="items.length ? 'primary' : loadedFromQQ || dirty ? 'danger' : 'secondary'" :loading="saving" :disabled="!!problem || loading" @click="saveVisual">
          {{ items.length ? '保存到 QQ' : '清空 QQ 菜单' }}
        </QButton>
        <span v-if="problem" class="text-xs text-danger">{{ problem }}</span>
      </div>

      <p v-if="result" class="rounded-md px-3 py-2 text-sm" :class="RESULT_TONE[result.tone]" role="status">{{ result.text }}</p>

      <div class="text-sm">
        <button
          type="button"
          class="inline-flex cursor-pointer items-center gap-1 text-left text-xs text-fg-muted transition-colors duration-(--qb-duration) hover:text-fg pointer-coarse:min-h-11"
          :aria-expanded="rawOpen"
          aria-controls="menu-raw-box"
          @click="toggleRaw"
        >
          <ChevronRight class="size-3.5 shrink-0 transition-transform duration-(--qb-duration)" :class="rawOpen && 'rotate-90'" aria-hidden="true" />
          高级：直接编辑请求体（JSON）
        </button>
        <QCollapse id="menu-raw-box" :open="rawOpen">
          <div class="flex flex-col gap-2 pt-3">
            <QField id="menu-raw" label="请求体 JSON" :error="rawError">
              <template #default="{ describedBy, invalid }">
                <QTextarea id="menu-raw" v-model="rawBody" mono :rows="10" :described-by="describedBy" :invalid="invalid" placeholder='{ "menu": { "items": [ { "type": "send_message", "name": "帮助", "send_message": "/help" } ] } }' />
              </template>
            </QField>
            <div>
              <QButton :loading="saving" :disabled="loading || !rawBody.trim() || !!rawError" @click="sendRaw">按这份请求体保存</QButton>
            </div>
          </div>
        </QCollapse>
      </div>
    </div>
  </QCard>
</template>
