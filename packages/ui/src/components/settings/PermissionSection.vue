<script setup lang="ts">
/** 权限：Bot 管理员名单（逐条输入）与权限不足时的回复 */
import { computed, onMounted, ref, shallowRef } from 'vue'
import { api, type SettingsPatch } from '../../api/client.js'
import type { Snapshot } from '../../api/types.js'
import { useSettingsPatch } from '../../composables/useSettingsPatch.js'
import { trackUnsaved } from '../../composables/useUnsavedGuard.js'
import { sameList } from '../../lib/listInput.js'
import QBadge from '../ui/QBadge.vue'
import QButton from '../ui/QButton.vue'
import QCard from '../ui/QCard.vue'
import QField from '../ui/QField.vue'
import QInput from '../ui/QInput.vue'
import QListInput from '../ui/QListInput.vue'
import QSkeleton from '../ui/QSkeleton.vue'

const { saving, save, latest } = useSettingsPatch()
/** 草稿的比较基线。仍在编辑的字段可能基于更早的版本。 */
const draftBase = shallowRef<Snapshot>()
/** 读不到现有名单就不给保存：不然存进去的是空名单，把原来的管理员全清掉 */
const loadError = ref('')
const saved = computed(() => latest.value ?? draftBase.value)
const admins = ref<string[]>([])
const savedAdmins = computed(() => saved.value?.admins ?? [])
const denyReply = ref('')
const savedDenyReply = computed(() => saved.value?.permissionDeniedReply ?? '')
/** 撤销时换 key 重建列表输入框，顺带清掉未提交的空行 */
const formKey = ref(0)

onMounted(async () => {
  try {
    const { snapshot } = await api.snapshot()
    draftBase.value = snapshot
    admins.value = [...savedAdmins.value]
    denyReply.value = savedDenyReply.value
  } catch (e) {
    loadError.value = (e as Error).message
  }
})

// 提示和撤销按最近已知的服务端值判断。冲突后退回草稿原值时，仍需核对，但不回写旧值。
const adminsChanged = computed(() => !sameList(admins.value, savedAdmins.value))
const replyChanged = computed(() => denyReply.value !== savedDenyReply.value)
const dirty = computed(() => adminsChanged.value || replyChanged.value)
trackUnsaved(() => dirty.value || saving.value)

// 只在开始下一次编辑时采用已对齐的版本，避免把连续输入中的短暂相等当作确认。
function beginEdit() {
  if (!dirty.value && !saving.value) draftBase.value = saved.value
}

const changes = computed(() => {
  const base = draftBase.value
  if (!base) return null
  const patch: SettingsPatch = {}
  if (adminsChanged.value && !sameList(admins.value, base.admins ?? [])) patch.admins = [...admins.value]
  if (replyChanged.value && denyReply.value !== (base.permissionDeniedReply ?? '')) {
    patch.permissionDeniedReply = denyReply.value.trim() || null
  }
  return Object.keys(patch).length ? patch : null
})

function undo() {
  draftBase.value = saved.value
  admins.value = [...savedAdmins.value]
  denyReply.value = savedDenyReply.value
  formKey.value++
}

async function submit() {
  const base = draftBase.value
  const patch = changes.value
  if (!base || !patch || saving.value) return
  const nextAdmins = [...admins.value]
  const draftReply = denyReply.value
  const snapshot = await save(patch, base)
  if (!snapshot) return
  // 请求发出后才开始编辑的字段仍基于旧值，下次保存要能检测到这期间的异地修改。
  const editingAdmins = adminsChanged.value && !sameList(admins.value, nextAdmins)
  const editingReply = replyChanged.value && denyReply.value !== draftReply
  if (editingAdmins && !('admins' in patch) && !sameList(nextAdmins, snapshot.admins ?? [])) {
    draftBase.value = { ...snapshot, revision: base.revision, admins: base.admins }
  } else if (editingReply && !('permissionDeniedReply' in patch) && draftReply !== (snapshot.permissionDeniedReply ?? '')) {
    draftBase.value = { ...snapshot, revision: base.revision, permissionDeniedReply: base.permissionDeniedReply }
  } else {
    draftBase.value = snapshot
  }
  if (!editingAdmins) admins.value = [...savedAdmins.value]
  if (!editingReply) denyReply.value = savedDenyReply.value
}
</script>

<template>
  <QCard title="权限" description="命令可以声明 bot_admin / group_admin / member 三档，高的一档自动满足低的；按钮回调没有门槛，由插件自己判断">
    <template v-if="dirty" #actions><QBadge tone="warning">未保存</QBadge></template>
    <p v-if="loadError" class="rounded-md bg-danger-bg px-3 py-2 text-sm text-danger">读取权限设置失败：{{ loadError }}。刷新页面重试。</p>
    <QSkeleton v-else-if="!draftBase" :rows="2" label="正在读取权限设置" />
    <form v-else :key="formKey" class="flex flex-col gap-5" @focusin="beginEdit" @submit.prevent="submit">
      <QField id="admins" label="Bot 管理员（超级管理员）" hint="用户的 openid；在会话里发 /sid 可查到自己的。可以一次粘贴多个">
        <template #default="{ describedBy }">
          <QListInput id="admins" v-model="admins" mono separator="any" label="管理员 openid" add-label="添加管理员" :described-by="describedBy" />
        </template>
      </QField>
      <QField id="deny-reply" label="权限不足时回复" hint="留空就静默跳过；填了之后，权限不够且没有别的插件接手时回这句">
        <template #default="{ describedBy }"><QInput id="deny-reply" v-model="denyReply" :described-by="describedBy" /></template>
      </QField>
      <div class="flex flex-wrap items-center gap-2">
        <QButton type="submit" variant="primary" :loading="saving" :disabled="!changes">保存权限设置</QButton>
        <QButton v-if="dirty" variant="ghost" :disabled="saving" @click="undo">撤销修改</QButton>
      </div>
    </form>
  </QCard>
</template>
