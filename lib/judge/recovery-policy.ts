/**
 * lib/judge/recovery-policy.ts
 * 崩溃恢复的纯判定逻辑（无 IO，便于单测）。
 *
 * 安全约束（两条都要满足才判为「异常中断」）：
 *   1) 该提交没有存活心跳 —— 说明没有别的实例在评测它；
 *   2) 提交时间已超过宽限期 —— 覆盖「刚写 JUDGING、心跳还没写下去」的毫秒级窗口，
 *      以及心跳因 Redis 抖动而短暂缺失的情况。
 *
 * 只要有一条不满足，就交给下一轮巡检，宁可晚判不可错杀。
 */

export interface InterruptedCandidate {
  id: string
  /** 提交时间（数据库 submittedAt） */
  submittedAt: Date
}

export interface RecoverPolicyOptions {
  /** 当前时间 */
  now: number
  /** 宽限期（毫秒）：小于该时长的中间态一律不动 */
  graceMs: number
  /** 仍有心跳的提交 id 集合 */
  alive: Set<string>
}

/** 判定哪些中间态提交可以被安全地标记为 SYSTEM_ERROR */
export function selectInterruptedSubmissions(
  candidates: InterruptedCandidate[],
  opts: RecoverPolicyOptions
): string[] {
  const cutoff = opts.now - Math.max(0, opts.graceMs)
  return candidates
    .filter((c) => {
      if (opts.alive.has(c.id)) return false
      const at = c.submittedAt instanceof Date ? c.submittedAt.getTime() : NaN
      if (!Number.isFinite(at)) return false
      return at < cutoff
    })
    .map((c) => c.id)
}

/** 中间态 → SE 的宽限期：至少 5 分钟，且不小于「单任务超时 + 2 分钟」 */
export function resolveRecoveryGraceMs(jobTimeoutMs: number): number {
  const MIN_GRACE_MS = 300_000
  if (!Number.isFinite(jobTimeoutMs) || jobTimeoutMs <= 0) return MIN_GRACE_MS
  return Math.max(MIN_GRACE_MS, jobTimeoutMs + 120_000)
}
