<script setup lang="ts">
/**
 * 细粒度 API 令牌管理：为开发 Agent、CLI 或自动化脚本签发按权限组隔离的令牌，
 * 明文仅在创建时展示一次，可随时吊销且不影响 ADMIN_TOKEN 与当前面板登录态。
 */
import { Check, Copy, Key, Plus, RotateCw, Trash2, TriangleAlert } from 'lucide-vue-next'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { api } from '../../api/client.js'
import type { ApiTokenScopeMeta, ApiTokenSummary } from '../../api/types.js'
import { useConfirm } from '../../composables/useConfirm.js'
import { useCopy } from '../../composables/useCopy.js'
import { useToast } from '../../composables/useToast.js'
import QBadge from '../ui/QBadge.vue'
import QButton from '../ui/QButton.vue'
import QCard from '../ui/QCard.vue'
import QDialog from '../ui/QDialog.vue'
import QEmpty from '../ui/QEmpty.vue'
import QField from '../ui/QField.vue'
import QInput from '../ui/QInput.vue'
import QSelect from '../ui/QSelect.vue'
import QSkeleton from '../ui/QSkeleton.vue'

const EXPIRY_OPTIONS = [
  { value: '7', label: '7 天' },
  { value: '30', label: '30 天' },
  { value: '90', label: '90 天' },
  { value: '365', label: '365 天' },
  { value: 'never', label: '永不过期' },
]

const confirm = useConfirm()
const { push } = useToast()
const { copied: tokenCopied, copy: copyToken } = useCopy()
const { copied: loginCopied, copy: copyLogin } = useCopy()
const { copied: envCopied, copy: copyEnv } = useCopy()

const loading = ref(true)
const loadError = ref('')
const available = ref(true)
const scopeMeta = ref<ApiTokenScopeMeta[]>([])
const tokens = ref<ApiTokenSummary[]>([])

const createOpen = ref(false)
const creating = ref(false)
const tokenName = ref('')
const selectedScopes = ref<string[]>([])
const expiryChoice = ref('30')

/** 刚创建的明文令牌（仅展示一次，关闭弹窗离场动画结束后清空内存） */
const revealOpen = ref(false)
const revealedToken = ref<{ token: string; name: string } | null>(null)
const revokingId = ref<string | null>(null)
let disposed = false

onBeforeUnmount(() => {
  disposed = true
  revealedToken.value = null
})

function closeCreate() {
  if (!creating.value) createOpen.value = false
}

function closeReveal() {
  revealOpen.value = false
}

function clearRevealed() {
  if (!revealOpen.value) revealedToken.value = null
}

function quotePosix(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

const scopeLabelMap = computed(() => new Map(scopeMeta.value.map((s) => [s.scope, s])))
const loginSnippet = computed(() => {
  if (!revealedToken.value) return ''
  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://<你的域名>'
  return `npx qqbot-plugin login --url ${quotePosix(origin)} --token ${quotePosix(revealedToken.value.token)}`
})
const envSnippet = computed(() => {
  if (!revealedToken.value) return ''
  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://<你的域名>'
  return `export QFLAREBOT_URL=${quotePosix(origin)}\nexport QFLAREBOT_TOKEN=${quotePosix(revealedToken.value.token)}`
})

async function load() {
  loading.value = true
  loadError.value = ''
  try {
    const res = await api.tokens()
    if (disposed) return
    available.value = res.available
    scopeMeta.value = res.scopes
    tokens.value = res.tokens
  } catch (e) {
    if (disposed) return
    loadError.value = (e as Error).message
  } finally {
    if (!disposed) loading.value = false
  }
}

onMounted(() => void load())

function openCreate() {
  tokenName.value = ''
  expiryChoice.value = '30'
  selectedScopes.value = scopeMeta.value.filter((s) => s.defaultChecked).map((s) => s.scope)
  createOpen.value = true
}

function toggleScope(scope: string) {
  if (selectedScopes.value.includes(scope)) {
    selectedScopes.value = selectedScopes.value.filter((s) => s !== scope)
  } else {
    selectedScopes.value = [...selectedScopes.value, scope]
  }
}

async function submitCreate() {
  const name = tokenName.value.trim()
  if (!name || selectedScopes.value.length === 0 || creating.value) return
  creating.value = true
  try {
    const expiresInDays = expiryChoice.value === 'never' ? null : Number(expiryChoice.value)
    const res = await api.createToken({ name, scopes: selectedScopes.value, expiresInDays })
    if (disposed) return
    tokens.value = [res.record, ...tokens.value]
    createOpen.value = false
    revealedToken.value = { token: res.token, name: res.record.name }
    revealOpen.value = true
    push(`已创建令牌「${res.record.name}」`, 'success')
  } catch (e) {
    if (disposed) return
    push(`创建失败：${(e as Error).message}`, 'error')
  } finally {
    if (!disposed) creating.value = false
  }
}

async function revoke(t: ApiTokenSummary) {
  if (revokingId.value) return
  const ok = await confirm({
    title: `吊销令牌「${t.name}」？`,
    message: `前缀 ${t.prefix}… 将立即失效，正在使用它的 CLI 或 Agent 脚本会收到 401。此操作不可撤销。`,
    confirmText: '确认吊销',
    danger: true,
  })
  if (!ok || disposed) return
  revokingId.value = t.id
  try {
    await api.deleteToken(t.id)
    if (disposed) return
    tokens.value = tokens.value.filter((item) => item.id !== t.id)
    push(`已吊销令牌「${t.name}」`, 'success')
  } catch (e) {
    if (disposed) return
    push(`吊销失败：${(e as Error).message}`, 'error')
  } finally {
    if (!disposed) revokingId.value = null
  }
}

function isExpired(t: ApiTokenSummary): boolean {
  return t.expiresAt !== null && t.expiresAt <= Date.now()
}

function formatTime(ts: number | null): string {
  if (!ts) return '—'
  return new Date(ts).toLocaleString('zh-CN', { hour12: false, dateStyle: 'short', timeStyle: 'short' })
}
</script>

<template>
  <QCard
    title="API 令牌"
    description="为 Agent、CLI 或自动化脚本签发按权限隔离的令牌；不消耗登录限流，可随时单独吊销"
  >
    <template #actions>
      <QButton v-if="!loading && !loadError && available" size="sm" variant="primary" @click="openCreate">
        <Plus class="size-3.5" aria-hidden="true" />新建令牌
      </QButton>
    </template>

    <div v-if="loadError" class="flex flex-wrap items-center justify-between gap-2 rounded-md bg-danger-bg px-3 py-2 text-sm text-danger">
      <span>读取 API 令牌失败：{{ loadError }}。</span>
      <QButton size="sm" variant="secondary" @click="load"><RotateCw class="size-3.5" aria-hidden="true" />重试</QButton>
    </div>
    <QSkeleton v-else-if="loading" :rows="2" label="正在读取 API 令牌" />
    <p v-else-if="!available" class="text-sm text-fg-muted">
      当前部署未绑定 D1，无法管理细粒度 API 令牌。绑定 D1 后即可在此签发与吊销令牌。
    </p>
    <QEmpty
      v-else-if="tokens.length === 0"
      :icon="Key"
      title="还没有 API 令牌"
      description="给本地开发的 Agent 或 qqbot-plugin CLI 创建一把专用令牌，无需暴露主管理密钥。"
    >
      <QButton size="sm" variant="primary" @click="openCreate">
        <Plus class="size-3.5" aria-hidden="true" />新建令牌
      </QButton>
    </QEmpty>
    <ul v-else class="divide-y divide-border">
      <li v-for="t in tokens" :key="t.id" class="flex flex-col gap-2 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-start sm:justify-between">
        <div class="min-w-0 flex-1">
          <div class="flex flex-wrap items-center gap-2">
            <span class="font-medium text-fg">{{ t.name }}</span>
            <code class="rounded bg-surface-muted px-1.5 py-0.5 font-mono text-xs text-fg-muted">{{ t.prefix }}…</code>
            <QBadge v-if="isExpired(t)" tone="danger">已过期</QBadge>
          </div>
          <div class="mt-1.5 flex flex-wrap gap-1">
            <QBadge
              v-for="s in t.scopes"
              :key="s"
              :tone="scopeLabelMap.get(s)?.highRisk ? 'warning' : 'neutral'"
              :title="scopeLabelMap.get(s)?.description"
            >
              {{ scopeLabelMap.get(s)?.label ?? s }}
            </QBadge>
          </div>
          <p class="mt-1.5 text-xs text-fg-muted">
            创建于 {{ formatTime(t.createdAt) }}
            · {{ t.expiresAt ? `到期 ${formatTime(t.expiresAt)}` : '永不过期' }}
            · 最近使用 {{ t.lastUsedAt ? formatTime(t.lastUsedAt) : '尚未使用' }}
          </p>
        </div>
        <div class="shrink-0">
          <QButton
            size="sm"
            variant="danger"
            :loading="revokingId === t.id"
            :disabled="revokingId !== null"
            @click="revoke(t)"
          >
            <Trash2 class="size-3.5" aria-hidden="true" />吊销
          </QButton>
        </div>
      </li>
    </ul>
  </QCard>

  <QDialog
    :open="createOpen"
    :dismissible="!creating"
    size="lg"
    labelledby="create-token-title"
    @close="closeCreate"
  >
    <h2 id="create-token-title" class="text-base font-semibold text-fg">新建 API 令牌</h2>
    <p class="mt-1 text-xs text-fg-muted">
      细粒度令牌永远无权管理其他令牌、修改 QQ 机器人凭证或 Bot 超级管理员名单。
    </p>
    <form class="mt-4 flex flex-col gap-4" @submit.prevent="submitCreate">
      <div class="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_9rem]">
        <QField id="token-name" label="名称" hint="标明用途，例如「Agent 本地调试」（最多 80 字）">
          <template #default="{ describedBy }">
            <QInput id="token-name" v-model="tokenName" maxlength="80" placeholder="Agent 开发调试" :described-by="describedBy" />
          </template>
        </QField>
        <QField id="token-expiry" label="有效期">
          <QSelect id="token-expiry" v-model="expiryChoice" :options="EXPIRY_OPTIONS" />
        </QField>
      </div>

      <fieldset class="min-w-0">
        <legend class="mb-2 text-xs font-medium text-fg">权限范围（至少选一项）</legend>
        <div class="flex flex-col gap-2">
          <label
            v-for="item in scopeMeta"
            :key="item.scope"
            class="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border bg-surface-muted/40 px-3 py-2.5 transition-colors duration-(--qb-duration) hover:border-border-strong"
          >
            <input
              type="checkbox"
              class="mt-0.5 size-4 shrink-0"
              :class="item.highRisk && 'qb-checkbox--danger'"
              :checked="selectedScopes.includes(item.scope)"
              @change="toggleScope(item.scope)"
            />
            <span class="min-w-0 flex-1">
              <span class="flex flex-wrap items-center gap-1.5 text-sm font-medium text-fg">
                <span>{{ item.label }}</span>
                <code class="font-mono text-xs font-normal text-fg-muted">{{ item.scope }}</code>
                <QBadge v-if="item.highRisk" tone="warning">高危</QBadge>
              </span>
              <span class="mt-0.5 block text-xs text-fg-muted">{{ item.description }}</span>
            </span>
          </label>
        </div>
      </fieldset>

      <div class="flex flex-wrap justify-end gap-2 pt-1">
        <QButton variant="ghost" :disabled="creating" @click="closeCreate">取消</QButton>
        <QButton
          type="submit"
          variant="primary"
          :loading="creating"
          :disabled="!tokenName.trim() || selectedScopes.length === 0"
        >
          创建令牌
        </QButton>
      </div>
    </form>
  </QDialog>

  <QDialog
    :open="revealOpen"
    :dismissible="false"
    size="lg"
    labelledby="reveal-token-title"
    @close="closeReveal"
    @after-leave="clearRevealed"
  >
    <h2 id="reveal-token-title" class="text-base font-semibold text-fg">令牌已创建：{{ revealedToken?.name }}</h2>
    <p class="mt-2 flex items-start gap-2 rounded-lg bg-warning-bg px-3 py-2 text-xs text-warning">
      <TriangleAlert class="mt-px size-3.5 shrink-0" aria-hidden="true" />
      明文令牌仅此一次显示，关闭弹窗后无法再次查看，请立刻复制保存。
    </p>
    <div class="mt-3 flex items-center gap-2 rounded-lg border border-border bg-surface-muted px-3 py-2">
      <code class="min-w-0 flex-1 font-mono text-xs break-all text-fg">{{ revealedToken?.token }}</code>
      <QButton size="sm" variant="secondary" @click="revealedToken && copyToken(revealedToken.token)">
        <Check v-if="tokenCopied" class="size-3.5" aria-hidden="true" />
        <Copy v-else class="size-3.5" aria-hidden="true" />
        {{ tokenCopied ? '已复制' : '复制' }}
      </QButton>
    </div>
    <div class="mt-3 rounded-lg border border-border bg-surface-muted/40 p-3">
      <div class="mb-1.5 flex flex-wrap items-center justify-between gap-2">
        <span class="flex items-center gap-1.5 text-xs font-medium text-fg">
          一步持久化登录
          <QBadge tone="accent">推荐</QBadge>
        </span>
        <QButton size="sm" variant="secondary" @click="copyLogin(loginSnippet)">
          <Check v-if="loginCopied" class="size-3.5" aria-hidden="true" />
          <Copy v-else class="size-3.5" aria-hidden="true" />
          {{ loginCopied ? '已复制' : '复制登录命令' }}
        </QButton>
      </div>
      <pre class="overflow-x-auto rounded-md bg-surface-muted p-2.5 font-mono text-xs text-fg">{{ loginSnippet }}</pre>
      <p class="mt-1.5 text-xs text-fg-muted">
        执行一次后凭据以 <code class="font-mono">0600</code> 权限保存到
        <code class="font-mono">~/.config/qflarebot/credentials.json</code>，后续终端与 Agent 均免配直连。
      </p>
    </div>
    <div class="mt-3">
      <div class="mb-1 flex flex-wrap items-center justify-between gap-2">
        <span class="text-xs text-fg-muted">或仅当前终端临时导出</span>
        <QButton size="sm" variant="ghost" @click="copyEnv(envSnippet)">
          <Check v-if="envCopied" class="size-3.5" aria-hidden="true" />
          <Copy v-else class="size-3.5" aria-hidden="true" />
          {{ envCopied ? '已复制' : '复制命令' }}
        </QButton>
      </div>
      <pre class="overflow-x-auto rounded-lg bg-surface-muted p-3 font-mono text-xs text-fg">{{ envSnippet }}</pre>
    </div>
    <div class="mt-4 flex justify-end">
      <QButton variant="primary" @click="closeReveal">我已保存</QButton>
    </div>
  </QDialog>
</template>
