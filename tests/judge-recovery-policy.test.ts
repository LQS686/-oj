import { describe, it, expect } from 'vitest'
import { resolveRecoveryGraceMs, selectInterruptedSubmissions } from '@/lib/judge/recovery-policy'

const now = Date.now()
const minutesAgo = (m: number) => new Date(now - m * 60_000)

describe('selectInterruptedSubmissions', () => {
  it('超过宽限期且没有心跳的中间态提交 → 判为中断', () => {
    const ids = selectInterruptedSubmissions([{ id: 'a', submittedAt: minutesAgo(30) }], {
      now,
      graceMs: 5 * 60_000,
      alive: new Set(),
    })
    expect(ids).toEqual(['a'])
  })

  it('仍有存活心跳的提交不判中断（多实例/滚动更新保护）', () => {
    const ids = selectInterruptedSubmissions([{ id: 'a', submittedAt: minutesAgo(30) }], {
      now,
      graceMs: 5 * 60_000,
      alive: new Set(['a']),
    })
    expect(ids).toEqual([])
  })

  it('宽限期内的提交不判中断（覆盖「刚写 JUDGING、心跳未落盘」的窗口）', () => {
    const ids = selectInterruptedSubmissions([{ id: 'a', submittedAt: minutesAgo(1) }], {
      now,
      graceMs: 5 * 60_000,
      alive: new Set(),
    })
    expect(ids).toEqual([])
  })

  it('时间非法（缺失/坏值）时保守跳过，不误杀', () => {
    const ids = selectInterruptedSubmissions(
      [
        { id: 'a', submittedAt: new Date('not-a-date') },
        { id: 'b', submittedAt: minutesAgo(30) },
      ],
      { now, graceMs: 5 * 60_000, alive: new Set() }
    )
    expect(ids).toEqual(['b'])
  })

  it('只返回需要处理的子集，顺序与输入一致', () => {
    const ids = selectInterruptedSubmissions(
      [
        { id: 'old', submittedAt: minutesAgo(60) },
        { id: 'fresh', submittedAt: minutesAgo(2) },
        { id: 'alive', submittedAt: minutesAgo(60) },
        { id: 'old2', submittedAt: minutesAgo(120) },
      ],
      { now, graceMs: 5 * 60_000, alive: new Set(['alive']) }
    )
    expect(ids).toEqual(['old', 'old2'])
  })
})

describe('resolveRecoveryGraceMs', () => {
  it('不小于 5 分钟', () => {
    expect(resolveRecoveryGraceMs(30_000)).toBe(5 * 60_000)
  })

  it('随任务超时放大（超时 + 2 分钟）', () => {
    expect(resolveRecoveryGraceMs(600_000)).toBe(720_000)
  })

  it('非法输入回退默认 5 分钟兜底', () => {
    expect(resolveRecoveryGraceMs(Number.NaN)).toBe(5 * 60_000)
    expect(resolveRecoveryGraceMs(0)).toBe(5 * 60_000)
  })
})
