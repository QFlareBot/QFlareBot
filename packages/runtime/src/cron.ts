import type { CronSpec, NormalizedCron } from '@qqbot/sdk'

// cron 表达式的解析与匹配在 SDK 里（@qqbot/sdk/cron）：`qqbot-plugin build` 要用同一套规则提前警告写错的表达式，
// 而构建工具不依赖运行时。这里原样重新导出，运行时各处照旧从 ./cron.js 取。
// 语义照标准 Vixie cron，时区固定 UTC，细节见 SDK 那边的注释
export { cronError, cronMatches } from '@qqbot/sdk/cron'

/** 清单从归一化数组按原序提取，按声明位置取实现才能区分名字和表达式都相同的任务。 */
export function cronImplementation(declared: CronSpec[], impls: NormalizedCron[], job: CronSpec): NormalizedCron | undefined {
  const impl = impls[declared.indexOf(job)]
  if (impl?.name === job.name && impl.cron === job.cron) return impl

  // 兼容顺序不同的旧清单：唯一名称仍按名查，重名则按表达式和同表达式中的出现次序对应。
  if (!declared.some((c) => c !== job && c.name === job.name)) return impls.find((c) => c.name === job.name)
  const matches = (c: CronSpec) => c.name === job.name && c.cron === job.cron
  return impls.filter(matches)[declared.filter(matches).indexOf(job)]
}
