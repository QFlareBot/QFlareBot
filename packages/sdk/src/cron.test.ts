import { describe, expect, it } from 'vitest'
import { cronError, cronMatches } from './cron.js'

// 2026-09-20 (Sun) .. 2026-09-26 (Sat) at 00:00 UTC
const week = (offset: number) => new Date(Date.UTC(2026, 8, 20 + offset, 0, 0))
const SUN = week(0)
const MON = week(1)
const TUE = week(2)
const WED = week(3)
const THU = week(4)
const FRI = week(5)
const SAT = week(6)
const ALL_DAYS = [SUN, MON, TUE, WED, THU, FRI, SAT]

const matchedDays = (expr: string) => ALL_DAYS.map((d, i) => (cronMatches(expr, d) ? i : -1)).filter((i) => i >= 0)

describe('cron 星期步进与 0/7 别名', () => {
  it('1/2 与 MON/2 展开为周一、三、五（[1, 3, 5]），不会多出周日 7 导致周日周一连发', () => {
    expect(cronError('0 0 * * 1/2')).toBeNull()
    expect(matchedDays('0 0 * * 1/2')).toEqual([1, 3, 5])
    expect(cronMatches('0 0 * * 1/2', SUN)).toBe(false)
    expect(cronMatches('0 0 * * 1/2', MON)).toBe(true)

    expect(cronError('0 0 * * MON/2')).toBeNull()
    expect(matchedDays('0 0 * * MON/2')).toEqual([1, 3, 5])
  })

  it('其他星期起点步进（1/3、2/5、0/2、*/2、7/2）均不溢出到重复周日', () => {
    expect(matchedDays('0 0 * * 1/3')).toEqual([1, 4])
    expect(matchedDays('0 0 * * 2/5')).toEqual([2])
    expect(matchedDays('0 0 * * 0/2')).toEqual([0, 2, 4, 6])
    expect(matchedDays('0 0 * * */2')).toEqual([0, 2, 4, 6])
    expect(cronError('0 0 * * 7/2')).toBeNull()
    expect(matchedDays('0 0 * * 7/2')).toEqual([0])
  })

  it('显式写出 7 的单值与区间语义保持不变（7、5-7、1-7、0-7、1-7/2）', () => {
    expect(matchedDays('0 0 * * 7')).toEqual([0])
    expect(matchedDays('0 0 * * 5-7')).toEqual([0, 5, 6])
    expect(matchedDays('0 0 * * 1-7')).toEqual([0, 1, 2, 3, 4, 5, 6])
    expect(matchedDays('0 0 * * 0-7')).toEqual([0, 1, 2, 3, 4, 5, 6])
    expect(matchedDays('0 0 * * 1-7/2')).toEqual([0, 1, 3, 5])
  })

  it('越界与倒序区间仍返回可读错误', () => {
    expect(cronError('0 0 * * 8')).toMatch(/超出范围 0-7/)
    expect(cronError('0 0 * * 5-1')).toMatch(/起点比终点大/)
    expect(cronMatches('0 0 * * 8', SUN)).toBe(false)
    expect(cronMatches('0 0 * * 5-1', MON)).toBe(false)
  })
})
