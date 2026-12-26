import type { CronSpec, NormalizedCron } from '@qqbot/sdk'

// cron 表达式的解析与匹配在 SDK 里（@qqbot/sdk/cron）：`qqbot-plugin build` 要用同一套规则提前警告写错的表达式，
// 而构建工具不依赖运行时。这里原样重新导出，运行时各处照旧从 ./cron.js 取。
// 语义照标准 Vixie cron，时区固定 UTC，细节见 SDK 那边的注释
export { cronError, cronMatches } from '@qqbot/sdk/cron'

/** 旧清单的顺序可能不同。唯一名称按名查，重名则按相同表达式在该名称下的出现次序匹配。 */
export function cronImplementation(declared: CronSpec[], impls: NormalizedCron[], job: CronSpec): NormalizedCron | undefined {
  if (!declared.some((c) => c !== job && c.name === job.name)) return impls.find((c) => c.name === job.name)
  const matches = (c: CronSpec) => c.name === job.name && c.cron === job.cron
  return impls.filter(matches)[declared.filter(matches).indexOf(job)]
}
