/** Cloudflare Quick Tunnel：把本地向导服务暴露成一个随机的 trycloudflare.com 地址 */

import { spawn } from 'node:child_process'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { CLOUDFLARED_VERSION, downloadCloudflared } from '../lib.mjs'
import { log } from './log.mjs'

const DEFAULT_TUNNEL_TIMEOUT_MS = 90 * 1000
const DEFAULT_STOP_GRACE_MS = 2000
const MAX_LINE_BUFFER = 8192
const URL_COMPLETE_LINE_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i
const URL_DELIMITED_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com(?=[\s|"'<>])/i

/** 强停子进程（先 SIGTERM，宽限期后 SIGKILL）并清理临时目录 */
async function stopChildAndCleanup(child, tmpDir, { skipKill = false, killGraceMs = DEFAULT_STOP_GRACE_MS } = {}) {
  if (!skipKill && child && child.exitCode === null && child.signalCode === null && typeof child.kill === 'function') {
    await new Promise((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(killTimer)
        child.off?.('exit', finish)
        child.off?.('close', finish)
        resolve()
      }
      child.once?.('exit', finish)
      child.once?.('close', finish)
      const killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL')
          } catch {}
        }
        finish()
      }, killGraceMs)
      killTimer.unref?.()
      try {
        if (child.kill('SIGTERM') === false) finish()
      } catch {
        finish()
      }
    })
  }
  if (tmpDir) {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * 监听已启动的 cloudflared 子进程直到输出 trycloudflare.com 地址。
 * - stdout / stderr 各自维护滚动行缓冲（修复 URL 跨 chunk 边界被拆断的问题）
 * - 挂 child.on('error')，避免启动失败抛未捕获异常
 * - 超时或提前退出时杀掉子进程并清理临时目录
 * - 返回 { url, stop }，供向导退出前清理子进程和临时目录
 */
export function waitForTunnel(
  child,
  { tmpDir = null, timeoutMs = DEFAULT_TUNNEL_TIMEOUT_MS, killGraceMs = DEFAULT_STOP_GRACE_MS } = {},
) {
  return new Promise((resolveTunnel, rejectTunnel) => {
    let settled = false
    let stopPromise = null
    const stop = (opts) => {
      stopPromise ??= stopChildAndCleanup(child, tmpDir, { killGraceMs, ...opts })
      return stopPromise
    }

    const makeStreamWatcher = () => {
      const decoder = new StringDecoder('utf8')
      let buffer = ''
      return (chunk) => {
        if (settled) return
        buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk)
        const lines = buffer.split(/\r?\n/)
        buffer = lines.pop() ?? ''
        if (buffer.length > MAX_LINE_BUFFER) buffer = buffer.slice(-MAX_LINE_BUFFER)
        for (const line of lines) {
          const match = URL_COMPLETE_LINE_RE.exec(line)
          if (match) {
            onFound(match[0])
            return
          }
        }
        const delimited = URL_DELIMITED_RE.exec(buffer)
        if (delimited) onFound(delimited[0])
      }
    }

    const onStdout = makeStreamWatcher()
    const onStderr = makeStreamWatcher()

    const detachStartup = () => {
      clearTimeout(timer)
      child.stdout?.off('data', onStdout)
      child.stderr?.off('data', onStderr)
      child.off('exit', onExit)
      child.off('error', onError)
    }

    const onFound = (url) => {
      if (settled) return
      settled = true
      detachStartup()
      child.on('error', (err) => log(`cloudflared 进程异常：${err.message}`))
      child.stdout?.resume()
      child.stderr?.resume()
      log('Quick Tunnel 就绪')
      resolveTunnel({ url, stop })
    }

    const fail = (err, stopOpts) => {
      if (settled) return
      settled = true
      detachStartup()
      stop(stopOpts).finally(() => rejectTunnel(err))
    }

    const onExit = (code, signal) => {
      fail(new Error(`cloudflared 提前退出（${code ?? signal}）`), { skipKill: true })
    }

    const onError = (err) => {
      fail(new Error(`启动 cloudflared 失败：${err.message}`), { skipKill: child.pid == null })
    }

    const timer = setTimeout(() => {
      fail(new Error(`等待 trycloudflare 地址超时（${Math.round(timeoutMs / 1000)}秒）`))
    }, timeoutMs)

    child.stdout?.on('data', onStdout)
    child.stderr?.on('data', onStderr)
    child.on('exit', onExit)
    child.on('error', onError)
  })
}

export async function startTunnel(port, { timeoutMs = DEFAULT_TUNNEL_TIMEOUT_MS } = {}) {
  if (process.platform !== 'linux') {
    log('非 Linux 环境（本地试跑）：跳过 Quick Tunnel，直接用本地地址')
    return { url: `http://127.0.0.1:${port}`, stop: async () => {} }
  }
  log(`下载 cloudflared ${CLOUDFLARED_VERSION}…`)
  // 钉死版本并核对 sha256，对不上就不写文件、不运行（见 lib/cloudflared.mjs）
  const buf = await downloadCloudflared()
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'qqbot-cloudflared-'))
  const binary = path.join(tmpDir, 'cloudflared')
  try {
    await writeFile(binary, buf, { mode: 0o700 })
    await chmod(binary, 0o700)
  } catch (err) {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
    throw err
  }

  const child = spawn(binary, ['tunnel', '--url', `http://127.0.0.1:${port}`, '--no-autoupdate'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return waitForTunnel(child, { tmpDir, timeoutMs })
}
