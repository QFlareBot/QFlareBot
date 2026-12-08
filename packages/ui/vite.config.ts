import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import vue from '@vitejs/plugin-vue'
import tailwindcss from '@tailwindcss/vite'
import { build, defineConfig, transformWithEsbuild, type Plugin } from 'vite'

/**
 * 独立构建 /bridge.js（单文件 ES 模块、零外部 import，供插件 iframe 按固定地址引用），
 * 并压缩构建目录里的 tokens.css（源码仍以 @qqbot/ui-bridge/src/tokens.css 为准）。
 */
function standaloneAssets(): Plugin {
  return {
    name: 'qqbot-standalone-assets',
    apply: 'build',
    async closeBundle() {
      await build({
        configFile: false,
        publicDir: false,
        logLevel: 'warn',
        build: {
          outDir: 'dist/app',
          emptyOutDir: false,
          rollupOptions: {
            input: 'src/bridge-client.ts',
            preserveEntrySignatures: 'exports-only',
            output: {
              format: 'es',
              entryFileNames: 'bridge.js',
              inlineDynamicImports: true,
            },
          },
        },
      })
      const tokensPath = path.resolve('dist/app/tokens.css')
      const raw = await readFile(tokensPath, 'utf8')
      const { code } = await transformWithEsbuild(raw, 'tokens.css', { loader: 'css', minify: true })
      await writeFile(tokensPath, code)
    },
  }
}

export default defineConfig({
  plugins: [vue(), tailwindcss(), standaloneAssets()],
  build: {
    outDir: 'dist/app',
    emptyOutDir: true,
    // 面板与 Worker 制品一起分发，产物尽量少文件
    assetsInlineLimit: 8192,
    rollupOptions: {
      output: {
        // 避免公共小组件与图标被拆成几十个几百字节的微 chunk
        experimentalMinChunkSize: 15_000,
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/admin': 'http://127.0.0.1:8787',
      '/p': 'http://127.0.0.1:8787',
      '/healthz': 'http://127.0.0.1:8787',
    },
  },
})
