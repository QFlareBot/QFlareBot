import { computed, onMounted, ref, type Ref } from 'vue'
import { fetchFrameworkRelease, hasFrameworkUpdate, type FrameworkRelease } from '../lib/frameworkRelease.js'

export function useFrameworkRelease(currentVersion: Ref<string | undefined>) {
  const release = ref<FrameworkRelease | null>(null)
  const checking = ref(false)
  const checkFailed = ref(false)
  const updateAvailable = computed(() =>
    currentVersion.value && release.value ? hasFrameworkUpdate(currentVersion.value, release.value.version) : null,
  )

  async function check() {
    if (checking.value) return
    checking.value = true
    checkFailed.value = false
    try {
      release.value = await fetchFrameworkRelease()
    } catch {
      checkFailed.value = true
    } finally {
      checking.value = false
    }
  }

  onMounted(check)
  return { release, checking, checkFailed, updateAvailable, check }
}
