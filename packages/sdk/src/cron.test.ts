/**
 * Vixie cron 表达式解析与 UTC 匹配：星期 0/7 均为周日、英文缩写、日/星期同时受限时按 OR。
 */
import { describe, expect, it } from 'vitest'
import { cronError, cronMatches } from './cron.js'

/** 2026-09 某天 UTC：9/1 周二，9/18 周五，9/19 周六，9/20 周日，9/21 周一 */
const sep = (day: number, hour = 9, minute = 30) => new Date(Date.UTC(2026, 8, day, hour, minute))
const ALL_DAYS = Array.from({ length: 7 }, (_, i) => sep(20 + i, 0, 0)) // Sun..Sat
const matchedDays = (expr: string) => ALL_DAYS.map((d, i) => (cronMatches(expr, d) ? i : -1)).filter((i) => i >= 0)

describe('cronMatches', () => {
  it('星期 0/7 别名与起点步进不溢出到重复周日', () => {
    expect(matchedDays('0 0 * * 7')).toEqual([0])
    expect(matchedDays('0 0 * * 0')).toEqual([0])
    expect(matchedDays('0 0 * * 5-7')).toEqual([0, 5, 6])
    expect(matchedDays('0 0 * * 1-7')).toEqual([0, 1, 2, 3, 4, 5, 6])
    expect(matchedDays('0 0 * * 0-7')).toEqual([0, 1, 2, 3, 4, 5, 6])
    expect(matchedDays('0 0 * * 1-7/2')).toEqual([0, 1, 3, 5])
    expect(matchedDays('0 0 * * 1/2')).toEqual([1, 3, 5])
    expect(matchedDays('0 0 * * MON/2')).toEqual([1, 3, 5])
    expect(matchedDays('0 0 * * 1/3')).toEqual([1, 4])
    expect(matchedDays('0 0 * * 2/5')).toEqual([2])
    expect(matchedDays('0 0 * * 0/2')).toEqual([0, 2, 4, 6])
    expect(matchedDays('0 0 * * */2')).toEqual([0, 2, 4, 6])
    expect(matchedDays('0 0 * * 7/2')).toEqual([0])
  })

  it('英文缩写（月/星期，不分大小写）与常用步进/列表按 UTC 匹配', () => {
    const fri = sep(18)
    expect(cronMatches('30 9 * * MON-FRI', fri)).toBe(true)
    expect(cronMatches('30 9 * * mon-fri', sep(20))).toBe(false)
    expect(cronMatches('30 9 * * Fri,SAT', sep(19))).toBe(true)
    expect(cronMatches('30 9 * SEP *', fri)).toBe(true)
    expect(cronMatches('30 9 * AUG-DEC/2 *', fri)).toBe(false)
    expect(cronMatches('30 9 * JUL-DEC/2 *', fri)).toBe(true)
    expect(cronMatches('5/15 * * * *', sep(18, 9, 20))).toBe(true)
    expect(cronMatches('5/15 * * * *', fri)).toBe(false)
    expect(cronMatches('30 17 * * *', fri)).toBe(false)
    expect(cronMatches('30 09 * * *', fri)).toBe(true)
  })

  it('日与星期同时受限时按 OR，有一段以 * 开头时按 AND', () => {
    expect(cronMatches('30 9 1 * MON', sep(1))).toBe(true)
    expect(cronMatches('30 9 1 * MON', sep(21))).toBe(true)
    expect(cronMatches('30 9 1 * MON', sep(18))).toBe(false)
    expect(cronMatches('30 9 1-31 * MON', sep(18))).toBe(true)

    expect(cronMatches('30 9 * * MON', sep(1))).toBe(false)
    expect(cronMatches('30 9 1 * *', sep(21))).toBe(false)
    expect(cronMatches('30 9 */2 * MON', sep(21))).toBe(true)
    expect(cronMatches('30 9 */2 * MON', sep(28))).toBe(false)
    expect(cronMatches('30 9 1 * */1', sep(21))).toBe(false)
  })
})

describe('cronError', () => {
  it('合法表达式返回 null，非法表达式返回可读错误且永不触发', () => {
    for (const expr of ['* * * * *', '0 9 * * MON-FRI', '0 0 1 JAN *', '0 0 * * 7/2', ' 0  1 * * 1-7 ']) {
      expect(cronError(expr), expr).toBeNull()
    }
    for (const [expr, pattern] of [
      ['', /空/],
      ['bad', /要 5 段/],
      ['0 9 * * * *', /6 段/],
      ['60 * * * *', /0-59/],
      ['0 24 * * *', /0-23/],
      ['0 9 0 * *', /1-31/],
      ['0 9 * 13 *', /1-12/],
      ['0 9 * * 8', /0-7/],
      ['0 9 MON * *', /第 3 段/],
      ['0 9 * * FUN', /SUN-SAT/],
      ['*/0 * * * *', /正整数/],
      ['1/2/3 * * * *', /\/ 多了/],
      ['1,,2 * * * *', /空项/],
      ['0 9 * * 5-1', /起点比终点大/],
      ['0 9 L * *', /不是合法的值/],
      ['0 9 ? * *', /不是合法的值/],
    ] as const) {
      expect(cronError(expr), expr).toMatch(pattern)
      expect(cronMatches(expr, sep(18)), expr).toBe(false)
    }
  })
})
