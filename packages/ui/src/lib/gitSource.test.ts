import { describe, expect, it } from 'vitest'
import { eachLimit, parseSourceLines } from './gitSource.js'

describe('parseSourceLines', () => {
  it('按换行拆分、裁剪空白、忽略空行与 # 注释行，并保序去重', () => {
    const raw = [
      '',
      '  # 注释行',
      '  https://github.com/o/a  ',
      'o/b',
      '# 另一条注释',
      'https://github.com/o/a',
      '   ',
      'git:o/c@latest#packages/c',
    ].join('\r\n')
    expect(parseSourceLines(raw)).toEqual([
      'https://github.com/o/a',
      'o/b',
      'git:o/c@latest#packages/c',
    ])
  })

  it('全为空行或注释时返回空数组', () => {
    expect(parseSourceLines(' \n# only comment\n\t')).toEqual([])
  })
})

describe('eachLimit', () => {
  it('并发上限不超过 limit，且处理全部元素', async () => {
    let running = 0
    let maxRunning = 0
    const done: number[] = []
    await eachLimit([1, 2, 3, 4, 5], 2, async (n) => {
      running += 1
      maxRunning = Math.max(maxRunning, running)
      await Promise.resolve()
      done.push(n)
      running -= 1
    })
    expect(maxRunning).toBeLessThanOrEqual(2)
    expect(done.sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5])
  })
})
