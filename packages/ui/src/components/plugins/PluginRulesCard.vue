<script setup lang="ts">
/** 框架给每个插件的运行规则：优先级、生效的群、指令别名。 */
import { Plus, X } from 'lucide-vue-next'
import { computed, ref, watch } from 'vue'
import { api, type PluginPatch } from '../../api/client.js'
import type { CommandAlias, GroupScope, PluginInfo } from '../../api/types.js'
import { useStatus } from '../../composables/useStatus.js'
import { useToast } from '../../composables/useToast.js'
import { trackUnsaved } from '../../composables/useUnsavedGuard.js'
import { sameValue } from '../../lib/schemaState.js'
import QBadge from '../ui/QBadge.vue'
import QButton from '../ui/QButton.vue'
import QCard from '../ui/QCard.vue'
import QCollapse from '../ui/QCollapse.vue'
import QField from '../ui/QField.vue'
import QInput from '../ui/QInput.vue'
import QListInput from '../ui/QListInput.vue'
import QNumberInput from '../ui/QNumberInput.vue'
import QSelect from '../ui/QSelect.vue'

const props = defineProps<{ plugin: PluginInfo }>()
const { refresh } = useStatus()
const { push } = useToast()

const GROUP_MODES = [
  { value: 'all', label: '所有群' },
  { value: 'allow', label: '只在这些群' },
  { value: 'deny', label: '除了这些群' },
]
/** 空着等于 0 */
const priority = ref<number | undefined>(0)
/** 优先级框里还不合格的内容（不是整数）：有就不能保存 */
const priorityError = ref('')
/** 生效的群：all 即不设 groups */
const groupMode = ref('all')
const groupIds = ref<string[]>([])
const groupError = ref('')
const aliases = ref<CommandAlias[]>([])
const commands = computed(() => (props.plugin.commands ?? []).map(({ name }) => ({ value: name, label: name })))
const saving = ref(false)

function targets(command: string) {
  if (commands.value.some((c) => c.value === command)) return commands.value
  return [{ value: command, label: `已失效 · ${command}` }, ...commands.value]
}

/** 撤销时换 key 重建表单：优先级框里没填完的内容一并清掉 */
const formKey = ref(0)

/** 空白名单表示所有群都不生效。空黑名单等价于不限制群。 */
const groups = computed<GroupScope | null>(() => {
  if (groupMode.value === 'all') return null
  if (groupMode.value === 'deny' && !groupIds.value.length) return null
  return { mode: groupMode.value as GroupScope['mode'], ids: [...new Set(groupIds.value)] }
})
watch(groups, () => { groupError.value = '' })

/** 只保存改动的字段。尤其不能把未设置的优先级写成 0，覆盖插件自己的声明。 */
function changesFrom(base: PluginInfo): PluginPatch {
  const patch: PluginPatch = {}
  const rules = aliases.value.map(({ alias, command, args }) => ({
    alias: alias.trim().replace(/\s+/g, ' '), command, ...(args?.trim() ? { args: args.trim() } : {}),
  }))
  if ((priority.value ?? 0) !== base.priority) patch.priority = priority.value ?? 0
  if (!sameValue(groups.value, base.groups ?? null)) patch.groups = groups.value
  if (!sameValue(rules, base.commandAliases ?? [])) patch.commandAliases = rules
  return patch
}
const changes = computed(() => changesFrom(props.plugin))
const dirty = computed(() => !!priorityError.value || Object.keys(changes.value).length > 0)
trackUnsaved(() => dirty.value || saving.value)

/** 同一插件刷新时，对照上一次状态保留改过的字段。切换插件或撤销时才重置整张卡片。 */
function load(previous?: PluginInfo) {
  const { plugin } = props
  const edits = previous?.name === plugin.name ? changesFrom(previous) : null
  if (!edits) formKey.value++
  if (!edits || (edits.priority === undefined && !priorityError.value)) {
    priority.value = plugin.priority
    priorityError.value = ''
  }
  if (!edits || (edits.groups === undefined && !sameValue(previous?.groups, plugin.groups))) {
    groupMode.value = plugin.groups?.mode ?? 'all'
    groupIds.value = [...(plugin.groups?.ids ?? [])]
    groupError.value = ''
  }
  if (!edits?.commandAliases || sameValue(edits.commandAliases, plugin.commandAliases)) {
    aliases.value = (plugin.commandAliases ?? []).map((rule) => ({ ...rule }))
  }
}
watch(() => props.plugin, (_, previous) => load(previous), { immediate: true })

async function save() {
  if (saving.value || priorityError.value || !dirty.value) return
  const patch = changes.value
  if (patch.groups?.mode === 'allow' && !patch.groups.ids.length) {
    groupError.value = '至少填一个群 ID'
    return
  }
  saving.value = true
  try {
    await api.patchPlugin(props.plugin.name, patch)
    await refresh()
    push('已保存，本节点立即生效，其他节点最多约 60 秒', 'success')
  } catch (e) {
    push(`保存失败：${(e as Error).message}`, 'error')
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <QCard title="运行规则" description="所有插件都有的设置，与插件自己的配置分开保存">
    <template v-if="dirty" #actions><QBadge tone="warning">未保存</QBadge></template>
    <form :key="formKey" class="flex flex-col gap-4" :inert="saving || undefined" novalidate @submit.prevent="save">
      <QField id="priority" label="优先级" hint="数值大的先执行；命令命中后默认不再交给后面的插件" :error="priorityError">
        <template #default="{ describedBy }">
          <QNumberInput
            id="priority"
            v-model="priority"
            integer
            :fallback="0"
            label="优先级"
            class="max-w-40"
            :described-by="describedBy"
            @problem="priorityError = $event"
          />
        </template>
      </QField>
      <!-- 群 ID 收起时不占位：和上面的字段放在同一个块里，间距放进折叠内容 -->
      <div>
        <QField id="group-mode" label="生效的群" hint="只管群里的消息和事件，单聊、频道、定时任务不受影响">
          <template #default="{ describedBy }">
            <QSelect id="group-mode" v-model="groupMode" :options="GROUP_MODES" class="max-w-48" :aria-describedby="describedBy" />
          </template>
        </QField>
        <QCollapse :open="groupMode !== 'all'">
          <div class="pt-4">
            <QField id="group-ids" label="群 ID" hint="在群里发 /sid 查看；可以一次粘贴多个" :error="groupError">
              <template #default="{ describedBy }">
                <QListInput id="group-ids" v-model="groupIds" mono separator="any" label="群 ID" add-label="添加一个群" :described-by="describedBy" />
              </template>
            </QField>
          </div>
        </QCollapse>
      </div>
      <div v-if="commands.length || aliases.length" class="flex flex-col gap-2">
        <div class="flex items-center justify-between gap-2">
          <span class="text-sm font-medium text-fg">指令别名</span>
          <QButton v-if="commands.length" size="sm" variant="ghost" :disabled="saving"
            @click="aliases.push({ alias: '', command: commands[0]!.value })">
            <Plus class="size-3.5" aria-hidden="true" />添加别名
          </QButton>
        </div>
        <div v-for="(rule, i) in aliases" :key="i" class="flex items-start gap-1.5">
          <div class="grid min-w-0 flex-1 grid-cols-2 gap-1.5 sm:grid-cols-3">
            <QInput v-model="rule.alias" :aria-label="`第 ${i + 1} 个别名`" placeholder="别名" :disabled="saving" />
            <QSelect v-model="rule.command" :options="targets(rule.command)" :aria-label="`别名 ${i + 1} 的原指令`" :disabled="saving" />
            <QInput :model-value="rule.args ?? ''" :aria-label="`别名 ${i + 1} 的预设参数`" placeholder="预设参数（选填）"
              class="col-span-2 sm:col-span-1" :disabled="saving" @update:model-value="rule.args = $event" />
          </div>
          <QButton size="sm" variant="ghost" :aria-label="`删除第 ${i + 1} 个别名`" :disabled="saving" @click="aliases.splice(i, 1)">
            <X class="size-4" aria-hidden="true" />
          </QButton>
        </div>
        <p v-if="aliases.length" class="text-xs text-fg-muted">别名不带前缀，预设参数在前，沿用原指令权限。</p>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <QButton type="submit" variant="primary" :loading="saving" :disabled="!dirty">保存规则</QButton>
        <QButton v-if="dirty" variant="ghost" :disabled="saving" @click="load()">撤销修改</QButton>
      </div>
    </form>
  </QCard>
</template>
