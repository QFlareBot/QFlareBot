import type { CronSpec, NormalizedCron } from '@qqbot/sdk'

// cron 表达式的解析与匹配在 SDK 里（@qqbot/sdk/cron）：`qqbot-plugin build` 要用同一套规则提前警告写错的表达式，
// 而构建工具不依赖运行时。这里原样重新导出，运行时各处照旧从 ./cron.js 取。
// 语义照标准 Vixie cron，时区固定 UTC，细节见 SDK 那边的注释
export { cronError, cronMatches } from '@qqbot/sdk/cron'

/** 优先按名称和表达式匹配，重复项按出现次序取。旧清单里的唯一名称仍可按名兜底。 */
export function cronImplementation(declared: CronSpec[], impls: NormalizedCron[], job: CronSpec): NormalizedCron | undefined {
  const matches = (c: CronSpec) => c.name === job.name && c.cron === job.cron
  if (!declared.some((c) => c !== job && c.name === job.name)) {
    return impls.find(matches) ?? impls.find((c) => c.name === job.name)
  }
  return impls.filter(matches)[declared.filter(matches).indexOf(job)]
}
