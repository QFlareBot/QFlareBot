<script setup lang="ts">
/**
 * 按仓库链接安装（支持单条或多行批量）：先交给后端 dryRun 预检（走 commits.atom 解析最新 commit），
 * 把权限、依赖、警告摆出来；确认后可立即只触发一次构建，也可先暂存到待构建清单稍后一并构建。
 *
 * 声明了 Durable Object 的插件**不需要**任何人工步骤：投影器在模板没有 migrations 历史时
 * 会自动产出声明式 `exports`（与生产部署的 metadata.exports 同一模型），
 * 装/升/卸全程自动。DO 的代价（会随主模块求值、且没有版本预览地址）作为提醒展示，不拦。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { api, describeBuild } from '../../api/client.js'
import type { InstallPreview } from '../../api/types.js'
import type { BuildState } from '../../composables/useBuildState.js'
import { useStatus } from '../../composables/useStatus.js'
import { useToast } from '../../composables/useToast.js'
import { writeBatch } from '../../lib/batchInstall.js'
import { planInstallOrder } from '../../lib/catalog.js'
import { eachLimit, parseSourceLines } from '../../lib/gitSource.js'
import QBadge from '../ui/QBadge.vue'
import QButton from '../ui/QButton.vue'
import QCard from '../ui/QCard.vue'
import QCollapse from '../ui/QCollapse.vue'
import QField from '../ui/QField.vue'
import QTextarea from '../ui/QTextarea.vue'
import PreviewDetails from './PreviewDetails.vue'

interface RepoPreviewRow {
  /** 去重后的原始输入行，作为唯一标识与报错时的展示文本 */
  input: string
  /** 后端解析后的固定来源（git:owner/repo@sha[#sub]） */
  source: string | null
  preview: InstallPreview | null
  /** 阻断性错误（预检失败、同批或刚刚已暂存的同名冲突）：存在时不可安装 */
  error: string | null
  /** 上一次写入清单失败的原因：在对应行内展示，但不阻断用户直接重试 */
  writeError: string | null
}

/** 从插件页「预检升级」跳过来时带着要装的来源，打开就预检 */
const props = defineProps<{ initialSource?: string; build?: BuildState }>()
const { refresh } = useStatus()
const { push } = useToast()
const router = useRouter()

const sourceInput = ref(props.initialSource ?? '')
const previewing = ref(false)
const submittingMode = ref<'build' | 'stage' | null>(null)
const installing = computed(() => submittingMode.value !== null)
const previewRows = ref<RepoPreviewRow[] | null>(null)
/** 本次预检会话中，部分暂存已写进 D1 的插件名与服务名：用于继续解锁剩余消费者，避免误报缺依赖 */
const stagedProvided = ref<Set<string>>(new Set())
/** 本次预检会话中，部分暂存已写进 D1 的插件名：防止残留的同名重复行被静默解锁 */
const stagedNames = ref<Set<string>>(new Set())
let previewSeq = 0

const parsedLines = computed(() => parseSourceLines(sourceInput.value))
const pendingCount = computed(() => props.build?.changes.value.length ?? 0)

/** 响应式检测同批重复插件名：移除前一项后，后一项自动恢复可安装；若同名插件已在本会话暂存则保持拦截 */
const duplicates = computed(() => {
  const seen = new Set<string>()
  const dupes = new Map<string, string>()
  for (const row of previewRows.value ?? []) {
    if (row.error || !row.preview) continue
    const name = row.preview.plugin.name
    if (stagedNames.value.has(name)) dupes.set(row.input, `同名插件 ${name} 刚刚已暂存，请移除或改名后再试`)
    else if (seen.has(name)) dupes.set(row.input, `同批里重复包含了插件 ${name}`)
    else seen.add(name)
  }
  return dupes
})

function rowError(row: RepoPreviewRow): string | null {
  return row.error ?? duplicates.value.get(row.input) ?? null
}

/** 仍在等本批其他插件提供的依赖（已在本会话暂存的提供者不再显示为缺失） */
function pendingDependencies(row: RepoPreviewRow): string[] {
  return (row.preview?.missingDependencies ?? []).filter((d) => !stagedProvided.value.has(d))
}

const plan = computed(() => {
  const items = (previewRows.value ?? []).flatMap((row) => {
    if (rowError(row) || !row.source || !row.preview) return []
    const { plugin, manifest, missingDependencies } = row.preview
    return [{ row, name: plugin.name, depends: missingDependencies ?? [], provides: [plugin.name, ...manifest.services] }]
  })
  return planInstallOrder(items, stagedProvided.value)
})

const installableRows = computed(() => plan.value.ordered.map((entry) => entry.row))

const orderedRows = computed(() => {
  if (!previewRows.value) return null
  const ready = new Set(installableRows.value)
  return [...ready, ...previewRows.value.filter((row) => !ready.has(row))]
})

const blocked = computed(
  () =>
    new Map(
      plan.value.blocked.map(({ row, depends }) => [row.input, depends.filter((d) => !plan.value.provided.has(d))]),
    ),
)

const confirmLabel = computed(() => {
  const total = orderedRows.value?.length ?? 0
  const n = installableRows.value.length
  if (total <= 1 && n <= 1) {
    const isUpgrade = n === 1 && !!installableRows.value[0]?.preview?.previous
    const verb = isUpgrade ? '升级' : '安装'
    return pendingCount.value ? `确认${verb}并一并构建` : `确认${verb}并构建`
  }
  return pendingCount.value ? `确认安装 ${n} 个并一并构建` : `确认安装 ${n} 个并构建`
})

function resetStagedSession() {
  stagedProvided.value = new Set()
  stagedNames.value = new Set()
}

function clearPreview() {
  if (installing.value) return
  previewSeq++
  previewing.value = false
  previewRows.value = null
  resetStagedSession()
}

function removeRow(input: string) {
  if (installing.value || !previewRows.value) return
  const next = previewRows.value.filter((row) => row.input !== input)
  previewRows.value = next.length ? next : null
  if (next.length) sourceInput.value = next.map((row) => row.input).join('\n')
  else resetStagedSession()
}

async function startPreview() {
  const lines = parsedLines.value
  if (!lines.length || installing.value) return
  const seq = ++previewSeq
  previewing.value = true
  previewRows.value = null
  resetStagedSession()
  const out: RepoPreviewRow[] = lines.map((input) => ({
    input,
    source: null,
    preview: null,
    error: null,
    writeError: null,
  }))
  try {
    await eachLimit(out, 4, async (row) => {
      if (seq !== previewSeq || installing.value) return
      try {
        const result = await api.previewInstall(row.input, { batchPreview: true })
        if (seq !== previewSeq || installing.value) return
        row.preview = result
        row.source = result.plugin.source
      } catch (e) {
        if (seq !== previewSeq || installing.value) return
        row.error = (e as Error).message
      }
    })
    if (seq !== previewSeq || installing.value) return
    previewRows.value = out
  } finally {
    if (seq === previewSeq) previewing.value = false
  }
}

async function confirmInstall(deferBuild = false) {
  const list = installableRows.value
  if (!list.length || installing.value) return
  previewSeq++
  previewing.value = false
  submittingMode.value = deferBuild ? 'stage' : 'build'
  for (const row of list) row.writeError = null
  try {
    if (!deferBuild && list.length === 1) {
      const row = list[0]!
      // 单条立即安装由安装端点就地触发构建，返回值直接带 buildUuid / skipped
      let result
      try {
        result = await api.installPlugin(row.source!)
      } catch (e) {
        row.writeError = (e as Error).message
        throw e
      }
      const label = `${result.plugin.name}@${result.plugin.version}`
      const { text, level } = describeBuild(`已${result.previous ? '升级' : '安装'} ${label}`, result.build)
      push('buildUuid' in result.build ? `${text}，上线后出现在列表里` : text, level)
      if (result.warnings?.length) push(`提醒：${result.warnings.join('；')}`, 'warning')
      void refresh()
      void props.build?.refreshManaged()
      previewRows.value = null
      resetStagedSession()
      await router.push('/plugins')
      return
    }

    const { done, failed, failedByName, warnings, build } = await writeBatch(
      list.map((row) => ({ name: row.preview!.plugin.name, source: row.source! })),
      api,
      { build: !deferBuild },
    )
    for (const row of list) {
      const name = row.preview!.plugin.name
      if (Object.hasOwn(failedByName, name)) row.writeError = failedByName[name]!
    }

    if (deferBuild) {
      if (done.length) push(`已暂存 ${done.join('、')} 到待构建清单，可继续添加、更新或卸载其他插件后一并构建`, 'success')
    } else if (build?.ok) {
      push(`已安装 ${done.join('、')}，只触发了一次构建，上线后出现在插件列表里`, 'success')
    } else if (build) {
      push(`${done.length} 个插件已写进清单，但触发构建失败：${build.error}——可在插件页「未上线的改动」里重新构建`, 'warning')
    }
    if (failed.length) push(`有 ${failed.length} 个没${deferBuild ? '暂存' : '装上'}：${failed.join('；')}`, 'error')
    if (warnings.length) push(`提醒：${warnings.join('；')}`, 'warning')

    if (done.length) {
      void refresh()
      void props.build?.refreshManaged()
      if (deferBuild) {
        const doneSet = new Set(done)
        const succeededRows = list.filter((row) => doneSet.has(row.preview!.plugin.name))
        const succeededInputs = new Set(succeededRows.map((row) => row.input))
        const remaining = (previewRows.value ?? []).filter((row) => !succeededInputs.has(row.input))
        if (remaining.length) {
          const nextProvided = new Set(stagedProvided.value)
          const nextNames = new Set(stagedNames.value)
          for (const row of succeededRows) {
            const name = row.preview!.plugin.name
            nextNames.add(name)
            nextProvided.add(name)
            for (const svc of row.preview!.manifest.services) nextProvided.add(svc)
          }
          stagedProvided.value = nextProvided
          stagedNames.value = nextNames
          for (const row of remaining) {
            const name = row.preview?.plugin.name
            if (name && doneSet.has(name) && !row.error) {
              row.error = `同名插件 ${name} 刚刚已暂存，请移除或改名后再试`
            }
          }
          previewRows.value = remaining
          sourceInput.value = remaining.map((row) => row.input).join('\n')
        } else {
          previewRows.value = null
          sourceInput.value = ''
          resetStagedSession()
        }
      } else {
        previewRows.value = null
        resetStagedSession()
        await router.push('/plugins')
      }
    }
  } catch (e) {
    push((e as Error).message, 'error')
  } finally {
    submittingMode.value = null
  }
}

onMounted(() => {
  if (props.initialSource) void startPreview()
})
// 在 <KeepAlive> 下通过深链接再次携带新 source 跳回来时同步填充并预检
watch(
  () => props.initialSource,
  (next) => {
    if (!next || installing.value) return
    sourceInput.value = next
    void startPreview()
  },
)
onBeforeUnmount(() => {
  previewSeq++
})
</script>

<template>
  <QCard title="从仓库安装" description="源码在构建机上编译；声明清单与源码对不上会构建失败">
    <form class="flex flex-col gap-3" @submit.prevent="startPreview">
      <QField
        id="install-source"
        label="插件源码"
        hint="支持单条或每行一条（# 开头为注释）：公开 GitHub 链接、owner/repo 或 git:owner/repo@commit；monorepo 用 /tree/<分支>/<子目录>；Ctrl/⌘+Enter 预检"
      >
        <template #default="{ describedBy }">
          <QTextarea
            id="install-source"
            v-model="sourceInput"
            mono
            :rows="3"
            placeholder="https://github.com/owner/qflarebot-plugin-foo&#10;owner/qflarebot-plugin-bar"
            :disabled="installing"
            :described-by="describedBy"
            @update:model-value="clearPreview"
            @keydown.ctrl.enter.prevent="startPreview"
            @keydown.meta.enter.prevent="startPreview"
          />
        </template>
      </QField>
      <div class="flex items-center gap-2">
        <QButton type="submit" variant="primary" :loading="previewing" :disabled="installing || !parsedLines.length">
          {{ parsedLines.length > 1 ? `预检（${parsedLines.length}）` : '预检' }}
        </QButton>
      </div>
    </form>

    <QCollapse :open="!!orderedRows?.length">
      <div v-if="orderedRows?.length" class="mt-4 rounded-lg border border-border p-4">
        <ul class="flex flex-col gap-3">
          <li
            v-for="row in orderedRows"
            :key="row.input"
            :class="orderedRows.length > 1 ? 'rounded-lg border border-border p-3' : ''"
          >
            <div class="mb-2 flex flex-wrap items-center gap-2 text-sm">
              <template v-if="row.preview">
                <span class="font-medium text-fg">{{ row.preview.manifest.displayName ?? row.preview.plugin.name }}</span>
                <span class="font-mono text-xs text-fg-muted">{{ row.preview.plugin.name }}@{{ row.preview.plugin.version }}</span>
              </template>
              <span v-else class="font-mono text-xs break-all text-fg">{{ row.input }}</span>

              <QBadge v-if="rowError(row) || blocked.has(row.input)" tone="danger">暂不可安装</QBadge>
              <QBadge v-else-if="row.writeError" tone="danger">写入失败</QBadge>
              <QBadge v-else-if="pendingDependencies(row).length">依赖本批插件</QBadge>
              <QBadge v-else-if="row.preview?.previous">升级自 {{ row.preview.previous.version }}</QBadge>

              <QButton
                v-if="orderedRows.length > 1"
                size="sm"
                variant="ghost"
                class="ml-auto"
                :disabled="installing"
                @click="removeRow(row.input)"
              >
                移除
              </QButton>
            </div>

            <p v-if="rowError(row)" class="text-xs break-words whitespace-pre-wrap text-danger">{{ rowError(row) }}</p>
            <p v-else-if="blocked.has(row.input)" class="text-xs break-words whitespace-pre-wrap text-danger">
              <template v-if="orderedRows.length > 1">
                必需服务尚未就绪：{{ blocked.get(row.input)?.join('、') }}。请检查同批提供者是否可安装，以及插件间是否相互依赖。
              </template>
              <template v-else>
                必需服务尚未就绪：{{ blocked.get(row.input)?.join('、') }}。请先安装提供者，或将其写到同一批一起安装。
              </template>
            </p>
            <p v-else-if="row.writeError" class="mb-1.5 text-xs break-words whitespace-pre-wrap text-danger">
              上次写入失败：{{ row.writeError }}
            </p>
            <p v-else-if="pendingDependencies(row).length" class="mb-1.5 text-xs text-fg-muted">
              同批插件将先提供 {{ pendingDependencies(row).join('、') }}。
            </p>

            <PreviewDetails v-if="row.preview" :preview="row.preview" />
          </li>
        </ul>

        <div class="mt-4 flex flex-wrap items-center gap-2">
          <QButton
            variant="primary"
            :loading="submittingMode === 'build'"
            :disabled="installing || !installableRows.length"
            @click="confirmInstall(false)"
          >
            {{ confirmLabel }}
          </QButton>
          <QButton
            :loading="submittingMode === 'stage'"
            :disabled="installing || !installableRows.length"
            @click="confirmInstall(true)"
          >
            暂存，稍后构建
          </QButton>
          <QButton variant="ghost" :disabled="installing" @click="clearPreview">取消</QButton>
        </div>
      </div>
    </QCollapse>
  </QCard>
</template>
