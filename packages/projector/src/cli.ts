#!/usr/bin/env node
import path from 'node:path'
import process from 'node:process'
import { parseArgs } from 'node:util'
import { buildProject } from './build.js'

const USAGE = `用法：
  qqbot-project build --manifest <manifest.json> --wrangler <wrangler.jsonc> --out <dir>

选项：
  --manifest   部署清单（DeployManifest JSON），source 支持 file:（相对清单文件）与 npm:/github:/url:
  --wrangler   基础 wrangler.jsonc；bindings 从 kv_namespaces[0]/d1_databases[0]/r2_buckets[0]/vars/images/browser/ai/send_email/ratelimits 推导
  --out        投影输出目录（写入 index.js、runtime.js、plugins/*.js、projection.json）
`

async function main(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      manifest: { type: 'string' },
      wrangler: { type: 'string' },
      out: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  const command = positionals[0]
  if (values.help || !command) {
    console.log(USAGE)
    process.exitCode = command ? 0 : 1
    return
  }
  if (command !== 'build') throw new Error(`未知命令：${command}\n${USAGE}`)
  const missing = (['manifest', 'wrangler', 'out'] as const).filter((k) => !values[k])
  if (missing.length) throw new Error(`缺少参数：${missing.map((m) => `--${m}`).join(' ')}\n${USAGE}`)

  const outDir = path.resolve(values.out as string)
  const { manifest, projection, wranglerOut, warnings } = await buildProject({
    manifest: values.manifest as string,
    wranglerPath: values.wrangler as string,
    outDir,
  })
  const doCount = Object.values(projection.metadata.exports ?? {}).filter((spec) => spec.state !== 'deleted').length
  console.log(`投影完成
  core        ${manifest.core.version}
  插件        ${manifest.plugins.length} 个${doCount ? `（Durable Object 类 ${doCount} 个）` : ''}
  hash        ${projection.hash}
  输出        ${outDir}
  wrangler    ${wranglerOut}`)
  for (const w of warnings) console.log(`  提醒        ${w}`)
}

main(process.argv.slice(2)).catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exitCode = 1
})
