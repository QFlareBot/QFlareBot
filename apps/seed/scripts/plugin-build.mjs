/**
 * 构建机上的单个插件：装依赖、在子进程里打包。build-deploy.mjs 的 prepare 逐个调用。
 *
 * 插件的源码解包在机器人仓库**外面**（系统临时目录）：打包时只解析得到插件自己声明、自己装的依赖，
 * 不会再碰巧用上机器人仓库里装着的包——那样换一台机器人就构建不过，版本也不是作者锁定的那一份。
 * 判断逻辑在 deploy-policy.mjs（可单测），这里只管副作用。
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  TransientBuildError,
  explainBuildError,
  findDisallowedPmFiles,
  isPathWithin,
  isTransientInstallFailure,
  planDependencyInstall,
  pluginCodeEnv,
  scrubbedEnv,
  tailLines,
} from './deploy-policy.mjs'

const CHILD_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'build-plugin.mjs')
/** 装依赖的上限：Workers Builds 会缓存 npm / pnpm 的下载，正常远用不了这么久 */
const INSTALL_TIMEOUT_MS = 5 * 60 * 1000
const BUILD_TIMEOUT_MS = 3 * 60 * 1000
/**
 * 装依赖遇到网络问题时一共试几次。超时被杀的那种不再重试：已经等了 INSTALL_TIMEOUT_MS，
 * 再来两轮就逼近 Workers Builds 的总时限了。
 */
const INSTALL_ATTEMPTS = 3
/** 子进程 stdout/stderr 尾部捕获上限，防止日志过多爆内存，同时保留足够完整的尾部错误上下文 */
const MAX_CAPTURE_BYTES = 2 * 1024 * 1024
/** 超时发送 SIGTERM 后若子进程仍未退出的兜底 SIGKILL 宽限 */
const FORCE_KILL_GRACE_MS = 5_000
/** 超时主进程已退出但管道仍被孙进程占用时的收尾宽限 */
const TIMEOUT_CLOSE_GRACE_MS = 250

/** 解包插件源码目录的命名前缀：按次通过 mkdtemp 创建在系统临时目录（机器人仓库之外） */
export const PLUGIN_WORK_DIR_PREFIX = 'qqbot-build-plugins-'
/** 兼容旧调用方的默认目录路径；prepare 每次构建使用 createPluginWorkDir() 创建独立临时目录 */
export const PLUGIN_WORK_DIR = path.join(os.tmpdir(), 'qqbot-build-plugins')

/** 为单次构建创建独立的插件解包临时目录（在机器人仓库之外），调用方应在 finally 中清理 */
export function createPluginWorkDir() {
  return mkdtemp(path.join(os.tmpdir(), PLUGIN_WORK_DIR_PREFIX))
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function appendBounded(buf, chunk) {
  const next = buf + chunk
  return next.length > MAX_CAPTURE_BYTES ? next.slice(-MAX_CAPTURE_BYTES) : next
}

/**
 * 异步执行子进程（忽略 stdin，管道捕获 stdout/stderr，超时先 SIGTERM 再兜底 SIGKILL）。
 * 在 POSIX 上以独立进程组（detached）拉起并按进程组发信号，避免孙进程继承 stdout/stderr 管道导致超时永久挂起。
 * 绝不阻塞事件循环，避免并发构建 git 插件时饿死其他 worker 的下载与超时计时器。
 */
function runSubprocess(command, args, { cwd, env, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const useProcessGroup = process.platform !== 'win32'
    const child = spawn(command, args, {
      ...(cwd ? { cwd } : {}),
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(useProcessGroup ? { detached: true } : {}),
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    let exitSignal = null
    let killTimer
    let forceKillTimer
    let closeGraceTimer

    const clearTimers = () => {
      if (killTimer) clearTimeout(killTimer)
      if (forceKillTimer) clearTimeout(forceKillTimer)
      if (closeGraceTimer) clearTimeout(closeGraceTimer)
    }

    const killTree = (signal) => {
      if (useProcessGroup && typeof child.pid === 'number' && child.pid > 0) {
        try {
          process.kill(-child.pid, signal)
          return
        } catch {
          // 进程组已不存在或不支持时回退到直接杀子进程
        }
      }
      try {
        if (child.exitCode === null && child.signalCode === null) child.kill(signal)
      } catch {
        // 忽略已退出进程的竞态错误
      }
    }

    const makeExitError = (code, signal) => {
      const err = new Error(
        timedOut
          ? `${command} timed out after ${timeoutMs}ms`
          : `${command} exited with ${code !== null ? `code ${code}` : `signal ${signal}`}`,
      )
      err.code = timedOut ? 'ETIMEDOUT' : code
      err.signal = signal
      err.stdout = stdout
      err.stderr = stderr
      err.timedOut = timedOut
      return err
    }

    const forceSettleTimeout = (signal = exitSignal ?? 'SIGKILL') => {
      if (settled) return
      settled = true
      clearTimers()
      child.stdout?.destroy()
      child.stderr?.destroy()
      reject(makeExitError(null, signal))
    }

    const scheduleCloseGrace = (signal) => {
      if (closeGraceTimer || settled) return
      closeGraceTimer = setTimeout(() => {
        killTree('SIGKILL')
        forceSettleTimeout(signal ?? exitSignal ?? 'SIGTERM')
      }, TIMEOUT_CLOSE_GRACE_MS)
      closeGraceTimer.unref()
    }

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout = appendBounded(stdout, chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderr = appendBounded(stderr, chunk)
    })

    if (timeoutMs > 0) {
      killTimer = setTimeout(() => {
        timedOut = true
        killTree('SIGTERM')
        if (child.exitCode !== null || child.signalCode !== null) {
          scheduleCloseGrace(exitSignal ?? child.signalCode)
        }
        forceKillTimer = setTimeout(() => {
          killTree('SIGKILL')
          forceSettleTimeout('SIGKILL')
        }, FORCE_KILL_GRACE_MS)
        forceKillTimer.unref()
      }, timeoutMs)
    }

    child.once('exit', (_code, signal) => {
      exitSignal = signal
      if (timedOut && !settled) scheduleCloseGrace(signal)
    })

    child.once('error', (err) => {
      if (settled) return
      settled = true
      clearTimers()
      child.stdout?.destroy()
      child.stderr?.destroy()
      err.stdout = stdout
      err.stderr = stderr
      err.timedOut = timedOut
      reject(err)
    })

    child.once('close', (code, signal) => {
      if (settled) return
      settled = true
      clearTimers()
      if (code === 0 && !timedOut) {
        resolve({ stdout, stderr })
        return
      }
      reject(makeExitError(code, signal))
    })
  })
}

/**
 * 清理插件目录所有祖先目录（止于解包根目录）里的包管理器配置与钩子文件。
 *
 * 场景：插件位于 monorepo 子目录（`git:owner/repo@sha#plugins/foo`）时，仓库根目录往往有
 * `pnpm-workspace.yaml` 或 `.npmrc`，也可能夹带 `.pnpmfile.cjs`；插件目录本身不允许出现这些文件
 * （由 planDependencyInstall 拒绝），而祖先目录里的在临时解包目录内直接删掉，既不伤及合法 monorepo
 * 子目录插件，又防止 npm / pnpm 向上读取到不可信配置或钩子。
 */
export async function stripAncestorPmFiles(pluginDir, extractRoot) {
  if (!extractRoot) return
  const rootReal = await realpath(extractRoot)
  const pluginReal = await realpath(pluginDir)
  if (!isPathWithin(rootReal, pluginReal)) return

  let dir = path.dirname(pluginReal)
  while (isPathWithin(rootReal, dir)) {
    const entries = await readdir(dir)
    for (const name of findDisallowedPmFiles(entries)) {
      await rm(path.join(dir, name), { recursive: true, force: true })
    }
    if (dir === rootReal) break
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
}

async function resolveExtractRoot(pluginDir, extractRoot) {
  if (extractRoot) return extractRoot
  try {
    const pluginReal = await realpath(pluginDir)
    const tmpReal = await realpath(os.tmpdir())
    if (!isPathWithin(tmpReal, pluginReal) || pluginReal === tmpReal) return null
    const [workSeg, extractSeg] = path.relative(tmpReal, pluginReal).split(path.sep)
    if (!workSeg || !extractSeg) return null
    if (workSeg !== 'qqbot-build-plugins' && !workSeg.startsWith(PLUGIN_WORK_DIR_PREFIX)) return null
    return path.join(tmpReal, workSeg, extractSeg)
  } catch {
    return null
  }
}

/**
 * 按插件自己的 lockfile 装依赖，返回装了哪些包（没有第三方依赖就不装，返回空数组）。
 * 只装 dependencies、不跑安装脚本；环境变量去掉凭证。失败时把包管理器输出的最后几行放进错误。
 *
 * 网络类失败（连不上源、源站 5xx、超时）重试几次，仍然不行就抛 TransientBuildError：那是构建环境的问题，
 * 不该记到插件头上（见 deploy-policy.mjs 的 TransientBuildError）。
 */
export async function installPluginDependencies(pluginDir, options = {}) {
  let pkg = null
  try {
    pkg = JSON.parse(await readFile(path.join(pluginDir, 'package.json'), 'utf8'))
  } catch {
    // 没有或读不了 package.json：交给 buildPlugin 去报它自己的错
    return []
  }
  const plan = planDependencyInstall(pkg, new Set(await readdir(pluginDir)))
  if (plan.action === 'skip') return []
  if (plan.action === 'error') throw new Error(plan.message)

  // 插件位于子目录时，清掉解包目录内祖先目录里的 .npmrc / .pnpmfile.* / pnpm-workspace.yaml
  const extractRoot = await resolveExtractRoot(pluginDir, options.extractRoot)
  await stripAncestorPmFiles(pluginDir, extractRoot)

  const timeoutMs = options.timeoutMs ?? INSTALL_TIMEOUT_MS
  const retryDelayMs = options.retryDelayMs ?? 3000

  console.log(`  安装依赖（${plan.command} ${plan.args.join(' ')}）：${plan.packages.join('、')}…`)
  for (let attempt = 1; ; attempt++) {
    try {
      await runSubprocess(plan.command, plan.args, {
        cwd: pluginDir,
        env: scrubbedEnv(),
        timeoutMs,
      })
      return plan.packages
    } catch (err) {
      const output = tailLines(`${err.stdout ?? ''}\n${err.stderr ?? ''}`)
      const timedOut = err.timedOut === true || err.code === 'ETIMEDOUT'
      const message = `安装依赖失败（${plan.manager}）：${output || err.message}`
      if (!isTransientInstallFailure(output, { timedOut })) throw new Error(message)
      if (timedOut || attempt >= INSTALL_ATTEMPTS) {
        throw new TransientBuildError(
          timedOut ? `安装依赖超时（${plan.manager}，${timeoutMs / 60000} 分钟）：${output || err.message}` : `${message}（已试 ${attempt} 次）`,
          { cause: err },
        )
      }
      console.warn(`  安装依赖遇到网络问题，${Math.round((attempt * retryDelayMs) / 1000)} 秒后重试（${attempt}/${INSTALL_ATTEMPTS}）…`)
      await sleep(attempt * retryDelayMs)
    }
  }
}

/**
 * 在异步子进程里打包并抽清单（见 build-plugin.mjs），不阻塞事件循环以便并发构建多个 git: 插件。
 * 返回 buildPlugin 的结果：{ manifest, outFile, size, thirdPartyPackages }。
 */
export async function buildPluginIsolated(pluginDir) {
  const resultFile = path.join(os.tmpdir(), `qqbot-build-result-${process.pid}-${randomUUID()}.json`)
  // 抽清单会执行插件代码：给它一个一次性的 HOME，碰不到留给之后构建的 npm 缓存与 pnpm store（见 pluginCodeEnv）
  const home = await mkdtemp(path.join(os.tmpdir(), 'qqbot-plugin-home-'))
  try {
    let stdout = ''
    let stderr = ''
    try {
      ;({ stdout, stderr } = await runSubprocess(process.execPath, [CHILD_SCRIPT, pluginDir, resultFile], {
        env: pluginCodeEnv(home),
        timeoutMs: BUILD_TIMEOUT_MS,
      }))
    } catch (err) {
      stdout = typeof err?.stdout === 'string' ? err.stdout : ''
      stderr = typeof err?.stderr === 'string' ? err.stderr : ''
      // 失败的原因在结果文件里；连结果文件都没有，才是子进程自己崩了或超时
    }
    if (stdout) process.stdout.write(stdout)
    if (stderr) process.stderr.write(stderr)
    let result
    try {
      result = JSON.parse(await readFile(resultFile, 'utf8'))
    } catch {
      throw new Error('构建插件的子进程没有产出结果（崩溃或超时），详见上方构建日志')
    }
    if (result.error) throw new Error(explainBuildError(result.error))
    return result
  } finally {
    await rm(resultFile, { force: true })
    await rm(home, { recursive: true, force: true })
  }
}
