<script setup lang="ts">
/** 运行：安全模式、日志里记录正文、命令前缀、公开地址 */
import { computed, onMounted, ref } from 'vue'
import { api } from '../../api/client.js'
import { useSettingsPatch } from '../../composables/useSettingsPatch.js'
import { useStatus } from '../../composables/useStatus.js'
import { trackUnsaved } from '../../composables/useUnsavedGuard.js'
import { normalizePublicUrl } from '../../lib/publicUrl.js'
import QButton from '../ui/QButton.vue'
import QCard from '../ui/QCard.vue'
import QInput from '../ui/QInput.vue'
import QSettingRow from '../ui/QSettingRow.vue'
import QSkeleton from '../ui/QSkeleton.vue'
import QSwitch from '../ui/QSwitch.vue'

const { status } = useStatus()
const { saving, save } = useSettingsPatch()
const loaded = ref(false)
/** 读不到现有快照就不开放提交：不然会把原有的命令前缀或公开地址覆盖成默认/空值 */
const loadError = ref('')
const prefixes = ref('')
const savedPrefixes = ref('')
const publicUrl = ref('')
const savedPublicUrl = ref('')
const publicUrlTouched = ref(false)

onMounted(async () => {
  try {
    const { snapshot } = await api.snapshot()
    prefixes.value = savedPrefixes.value = (snapshot.commandPrefixes ?? ['/']).join(' ')
    publicUrl.value = savedPublicUrl.value = snapshot.publicUrl ?? ''
    loaded.value = true
  } catch (e) {
    loadError.value = (e as Error).message
  }
})

const prefixesDirty = computed(() => loaded.value && prefixes.value !== savedPrefixes.value)
const publicUrlDirty = computed(() => loaded.value && publicUrl.value !== savedPublicUrl.value)
trackUnsaved(() => prefixesDirty.value || publicUrlDirty.value)

/** 空着就是清掉，回到「用请求进来的域名」 */
const normalized = computed(() => normalizePublicUrl(publicUrl.value))
const publicUrlError = computed(() => (publicUrlTouched.value && normalized.value === null ? '要 https:// 开头的域名，不带路径，如 https://bot.example.com' : ''))

async function savePrefixes() {
  if (!loaded.value) return
  const draft = prefixes.value
  const list = draft.split(/\s+/).filter(Boolean)
  const next = list.join(' ')
  if (await save({ commandPrefixes: list })) {
    savedPrefixes.value = next
    if (prefixes.value === draft) prefixes.value = next
  }
}

async function savePublicUrl() {
  if (!loaded.value) return
  publicUrlTouched.value = true
  const draft = publicUrl.value
  const next = normalized.value
  if (next === null) return
  if (await save({ publicUrl: next || null })) {
    savedPublicUrl.value = next
    if (publicUrl.value === draft) publicUrl.value = next
    publicUrlTouched.value = false
  }
}
</script>

<template>
  <QCard>
    <div class="divide-y divide-border">
      <QSettingRow title="安全模式" description="跳过全部插件，只保留验签与回调确认。排查问题时用。">
        <QSwitch
          :model-value="status?.snapshot.safeMode ?? false"
          label="安全模式"
          :disabled="saving || status?.snapshot.safeMode === undefined"
          @update:model-value="save({ safeMode: $event })"
        />
      </QSettingRow>
      <QSettingRow title="日志里记录消息正文" description="事件摘要日志带上前 200 字正文，不开实时调试也能看到。日志保留 3～7 天、删不掉，能进这个 Cloudflare 账户的人都看得到。">
        <QSwitch
          :model-value="status?.snapshot.logContent ?? false"
          label="日志里记录消息正文"
          :disabled="saving || status?.snapshot.logContent === undefined"
          @update:model-value="save({ logContent: $event })"
        />
      </QSettingRow>
      <div v-if="loadError" class="pt-4">
        <p class="rounded-md bg-danger-bg px-3 py-2 text-sm text-danger">读取运行设置失败：{{ loadError }}。刷新页面重试。</p>
      </div>
      <div v-else-if="!loaded" class="pt-2">
        <QSkeleton :rows="2" label="正在读取运行设置" />
      </div>
      <template v-else>
        <QSettingRow title="命令前缀" for="prefixes" description="空格分隔，如「/ ! 。」；消息以任一前缀开头才会当命令解析">
          <form class="flex items-center gap-2" @submit.prevent="savePrefixes">
            <QInput id="prefixes" v-model="prefixes" mono class="w-32" />
            <QButton type="submit" size="sm" :variant="prefixesDirty ? 'primary' : 'secondary'" :disabled="!prefixesDirty" :loading="saving">保存</QButton>
          </form>
        </QSettingRow>
        <QSettingRow
          title="机器人公开地址"
          for="public-url"
          description="插件让 QQ 来拉图片时用这个地址。一般不用填：不填时用 QQ 推送消息用的那个域名。想让图片走别的域名，或者定时推送里也要发图，才需要填。"
        >
          <template #extra>
            <p v-if="publicUrlError" id="public-url-error" class="mt-1 text-xs text-danger" role="alert">{{ publicUrlError }}</p>
          </template>
          <form class="flex w-full items-center gap-2 sm:w-auto" @submit.prevent="savePublicUrl">
            <QInput
              id="public-url"
              v-model="publicUrl"
              mono
              class="min-w-0 flex-1 sm:w-64 sm:flex-none"
              placeholder="https://bot.example.com"
              :invalid="!!publicUrlError"
              :described-by="publicUrlError ? 'public-url-error' : undefined"
            />
            <QButton type="submit" size="sm" :variant="publicUrlDirty ? 'primary' : 'secondary'" :disabled="!publicUrlDirty" :loading="saving">保存</QButton>
          </form>
        </QSettingRow>
      </template>
    </div>
  </QCard>
</template>
