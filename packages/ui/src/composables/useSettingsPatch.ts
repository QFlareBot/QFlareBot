import { ref, shallowRef } from 'vue'
import { api, ApiError, type SettingsPatch } from '../api/client.js'
import type { Snapshot } from '../api/types.js'
import { sameValue } from '../lib/schemaState.js'
import { useStatus } from './useStatus.js'
import { useToast } from './useToast.js'

/** 设置页各分区共用：只把改了的字段交给服务端合并 */
export function useSettingsPatch() {
  const { refresh } = useStatus()
  const { push } = useToast()
  const saving = ref(false)
  // 包括冲突时重读到的快照，撤销草稿时恢复最近一次已知的服务端值。
  const latest = shallowRef<Snapshot>()

  /** 提供了编辑前的快照时，若别处只改了无关字段，就用最新版本重试一次。 */
  async function patchSettings(patch: SettingsPatch, base?: Snapshot) {
    if (!base) return api.patchSettings(patch)
    try {
      return await api.patchSettings({ ...patch, expectedRevision: base.revision })
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 409) throw e
      const { snapshot } = await api.snapshot()
      if (snapshot.revision <= base.revision || (latest.value && snapshot.revision < latest.value.revision)) throw e
      latest.value = snapshot
      const fields = Object.keys(patch) as (keyof SettingsPatch)[]
      if (fields.some((key) => !sameValue(base[key], snapshot[key]))) {
        throw new Error('同一项设置已在别处修改。草稿已保留，复制后可点「撤销修改」核对最新值。')
      }
      return api.patchSettings({ ...patch, expectedRevision: snapshot.revision })
    }
  }

  async function save(patch: SettingsPatch, base?: Snapshot): Promise<Snapshot | null> {
    saving.value = true
    try {
      const { snapshot } = await patchSettings(patch, base)
      latest.value = snapshot
      await refresh()
      push('已保存', 'success')
      return snapshot
    } catch (e) {
      push(`保存失败：${(e as Error).message}`, 'error')
      return null
    } finally {
      saving.value = false
    }
  }

  return { saving, save, latest }
}
