<script setup lang="ts">
/** 框架给每个插件的运行规则：优先级、生效的群、指令别名。 */
import { Plus, X } from 'lucide-vue-next'
import { computed, ref, watch } from 'vue'
import { api, ApiError } from '../../api/client.js'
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

const fields = ['priority', 'groups', 'commandAliases'] as const
const saved = computed(() => ({
  priority: props.plugin.priority ?? 0,
  groups: props.plugin.groups ?? null,
  commandAliases: props.plugin.commandAliases ?? [],
}))
const draft = computed(() => ({
  priority: priority.value ?? 0,
  groups: groups.value,
  commandAliases: aliases.value.map(({ alias, command, args }) => ({
    alias: alias.trim().replace(/\s+/g, ' '), command, ...(args?.trim() ? { args: args.trim() } : {}),
  })),
}))
const dirty = computed(() => !!priorityError.value || !sameValue(draft.value, saved.value))
trackUnsaved(() => dirty.value || saving.value)

/** 编辑中的字段保留原值作为提交基线，避免刷新后把别处的改动当成本地修改。 */
const base = { ...saved.value }
const edited = (key: typeof fields[number]) =>
  !sameValue(draft.value[key], base[key]) && !sameValue(draft.value[key], saved.value[key])

function load(previous?: PluginInfo) {
  const reset = previous?.name !== props.plugin.name
  if (reset) formKey.value++
  if (reset || (!edited('priority') && !priorityError.value)) {
    priority.value = base.priority = saved.value.priority
    priorityError.value = ''
  }
  if (reset || (!edited('groups') && !sameValue(base.groups, saved.value.groups))) {
    base.groups = saved.value.groups
    groupMode.value = base.groups?.mode ?? 'all'
    groupIds.value = [...(base.groups?.ids ?? [])]
    groupError.value = ''
  }
  if (reset || !edited('commandAliases')) {
    base.commandAliases = saved.value.commandAliases
    aliases.value = base.commandAliases.map((rule) => ({ ...rule }))
  }
}
watch(() => props.plugin, (_, previous) => load(previous), { immediate: true })

async function save() {
  if (saving.value || priorityError.value || !dirty.value) return
  const changed = fields.filter(edited)
  if (!changed.length || changed.some((k) => !sameValue(base[k], saved.value[k]))) {
    push('同一项规则已在别处修改。草稿已保留，复制后可点「撤销修改」核对最新值。', 'warning')
    return
  }
  if (changed.includes('groups') && groups.value?.mode === 'allow' && !groups.value.ids.length) {
    groupError.value = '至少填一个群 ID'
    return
  }
  saving.value = true
  try {
    const pick = (rules: typeof base) => Object.fromEntries(changed.map((k) => [k, rules[k]]))
    await api.patchPlugin(props.plugin.name, pick(draft.value), pick(base))
    await refresh()
    push('已保存，本节点立即生效，其他节点最多约 60 秒', 'success')
  } catch (e) {
    if (e instanceof ApiError && e.code === 'plugin_rules_changed') await refresh()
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
