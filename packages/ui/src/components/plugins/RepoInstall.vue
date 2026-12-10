<script setup lang="ts">
/**
 * 按仓库链接安装：先预检（解析最新 commit、dryRun），把权限、依赖、警告摆出来，确认后再装。
 *
 * 声明了 Durable Object 的插件**不需要**任何人工步骤：投影器在模板没有 migrations 历史时
 * 会自动产出声明式 `exports`（与生产部署的 metadata.exports 同一模型），
 * 装/升/卸全程自动。DO 的代价（会随主模块求值、且没有版本预览地址）作为提醒展示，不拦。
 */
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { api, describeBuild } from '../../api/client.js'
import type { InstallPreview } from '../../api/types.js'
import { useStatus } from '../../composables/useStatus.js'
import { useToast } from '../../composables/useToast.js'
import { resolveSource } from '../../lib/gitSource.js'
import QBadge from '../ui/QBadge.vue'
import QButton from '../ui/QButton.vue'
import QCard from '../ui/QCard.vue'
import QCollapse from '../ui/QCollapse.vue'
import QField from '../ui/QField.vue'
import QInput from '../ui/QInput.vue'
import PreviewDetails from './PreviewDetails.vue'

/** 从插件页「预检升级」跳过来时带着要装的来源，打开就预检 */
const props = defineProps<{ initialSource?: string }>()
const { refresh } = useStatus()
const { push } = useToast()
const router = useRouter()

const sourceInput = ref(props.initialSource ?? '')
const previewing = ref(false)
const installing = ref(false)
const preview = ref<InstallPreview | null>(null)
let previewSeq = 0

function clearPreview() {
  if (installing.value) return
  previewSeq++
  previewing.value = false
  preview.value = null
}

async function startPreview() {
  const raw = sourceInput.value.trim()
  if (!raw || installing.value) return
  const seq = ++previewSeq
  previewing.value = true
  preview.value = null
  try {
    const { source, notice } = await resolveSource(raw)
    if (seq !== previewSeq || installing.value) return
    const result = await api.previewInstall(source)
    if (seq !== previewSeq || installing.value) return
    preview.value = notice ? { ...result, warnings: [...result.warnings, notice] } : result
  } catch (e) {
    if (seq !== previewSeq || installing.value) return
    push((e as Error).message, 'error')
  } finally {
    if (seq === previewSeq) previewing.value = false
  }
}

async function confirmInstall() {
  const p = preview.value
  if (!p || installing.value) return
  previewSeq++
  previewing.value = false
  installing.value = true
  try {
    // 构建由安装端点就地触发，这里不再补发一次——补发只能覆盖面板这一条路径，curl / 脚本装完照样什么都不会发生
    // DO 插件不再需要人工补 migrations：投影器会自动以声明式 exports 声明。
    const result = await api.installPlugin(p.plugin.source)
    const label = `${result.plugin.name}@${result.plugin.version}`
    const { text, level } = describeBuild(`已${result.previous ? '升级' : '安装'} ${label}`, result.build)
    push('buildUuid' in result.build ? `${text}，上线后出现在列表里` : text, level)
    void refresh()
    await router.push('/plugins')
  } catch (e) {
    push((e as Error).message, 'error')
  } finally {
    installing.value = false
  }
}

onMounted(() => {
  if (props.initialSource) void startPreview()
})
onBeforeUnmount(() => {
  previewSeq++
})
</script>

<template>
  <QCard title="从仓库安装" description="源码在构建机上编译；声明清单与源码对不上会构建失败">
    <form class="flex flex-col gap-3" @submit.prevent="startPreview">
      <QField id="install-source" label="插件源码" hint="公开的 GitHub 仓库链接（自动取最新 commit）、owner/repo，或 git:owner/repo@commit；monorepo 用 /tree/<分支>/<子目录>">
        <template #default="{ describedBy }">
          <div class="flex flex-wrap gap-2">
            <QInput
              id="install-source"
              v-model="sourceInput"
              mono
              class="min-w-0 flex-1 basis-64"
              placeholder="https://github.com/owner/qflarebot-plugin-foo"
              :disabled="installing"
              :described-by="describedBy"
              @update:model-value="clearPreview"
            />
            <QButton type="submit" variant="primary" :loading="previewing" :disabled="installing || !sourceInput.trim()">预检</QButton>
          </div>
        </template>
      </QField>
    </form>

    <QCollapse :open="!!preview">
      <div v-if="preview" class="mt-4 rounded-lg border border-border p-4">
        <div class="mb-2 flex flex-wrap items-center gap-2 text-sm">
          <span class="font-medium text-fg">{{ preview.manifest.displayName ?? preview.plugin.name }}</span>
          <span class="font-mono text-xs text-fg-muted">{{ preview.plugin.name }}@{{ preview.plugin.version }}</span>
          <QBadge v-if="preview.previous">升级自 {{ preview.previous.version }}</QBadge>
        </div>
        <PreviewDetails :preview="preview" />
        <div class="mt-4 flex flex-wrap items-center gap-2">
          <QButton variant="primary" :loading="installing" @click="confirmInstall">
            {{ preview.previous ? '确认升级并构建' : '确认安装并构建' }}
          </QButton>
          <QButton variant="ghost" :disabled="installing" @click="clearPreview">取消</QButton>
        </div>
      </div>
    </QCollapse>
  </QCard>
</template>
