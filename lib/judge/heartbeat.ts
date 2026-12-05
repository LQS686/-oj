/**
 * lib/judge/heartbeat.ts
 * 评测任务的「存活心跳」。
 *
 * 背景：
 *   Worker 崩溃后，数据库里会残留 status=JUDGING/RUNNING 的提交。原实现是
 *   「启动时把所有中间态无条件改成 SE」，这在单实例下可用，但一旦多实例部署
 *   （或滚动更新时新旧实例并存），新启动的实例会把旧实例**正在评测**的任务判死。
 *
 * 方案：
 *   - 任务开始评测时写 `judge:active:<submissionId>`（TTL 120s），每 30s 续期一次；
 *   - 任务结束/失败/取消时删除；
 *   - 恢复与巡检逻辑据此判断「这个任务还有活着的进程在跑吗」：
 *     有心跳 → 不动；没心跳且已超过宽限期 → 判 SE。
 *
 * Redis 未配置时（本地开发/单实例）退化为「无心跳信息」，由调用方按原语义处理。
 */
import 'server-only'
import type Redis from 'ioredis'

const TTL_SEC = 120
const REFRESH_MS = 30_000
const KEY_PREFIX = 'judge:active:'

function keyOf(submissionId: string): string {
  return `${KEY_PREFIX}${submissionId}`
}

async function getClient(): Promise<Redis | null> {
  const { isRedisConfigured } = await import('@/lib/redis')
  if (!isRedisConfigured()) return null
  try {
    const { getRedisClient } = await import('@/lib/redis')
    const { waitForRedisReady } = await import('@/lib/redis-ready')
    const client = getRedisClient()
    // 冷启动时恢复逻辑往往比连接更早执行：必须等一小段，否则会把
    // 「还没连上」误判成「没有心跳」，进而误杀所有中间态任务。
    if (!(await waitForRedisReady(client))) return null
    return client
  } catch {
    return null
  }
}

/**
 * 心跳信息是否可信。
 *  - ok：Redis 可用，心跳可判定
 *  - unconfigured：单实例部署（无 Redis），没有「别的实例」需要保护，按原语义处理
 *  - unavailable：Redis 配了但连不上 —— **不可判定**，调用方必须跳过本轮，
 *    绝不能把「读不到心跳」当成「没有心跳」（那会误杀正在评测的任务）
 */
export type HeartbeatAvailability = 'ok' | 'unconfigured' | 'unavailable'

export async function heartbeatAvailability(): Promise<HeartbeatAvailability> {
  const { isRedisConfigured } = await import('@/lib/redis')
  if (!isRedisConfigured()) return 'unconfigured'
  const client = await getClient()
  return client ? 'ok' : 'unavailable'
}

/** 标记任务开始（失败静默：心跳不可用不应阻断评测） */
export async function markJudgeActive(submissionId: string): Promise<void> {
  const client = await getClient()
  if (!client) return
  try {
    await client.set(keyOf(submissionId), '1', 'EX', TTL_SEC)
  } catch {
    /* ignore */
  }
}

/** 标记任务结束 */
export async function clearJudgeActive(submissionId: string): Promise<void> {
  const client = await getClient()
  if (!client) return
  try {
    await client.del(keyOf(submissionId))
  } catch {
    /* ignore */
  }
}

/**
 * 批量查询哪些提交仍有存活心跳。
 * Redis 不可用时返回空集合（调用方会把它理解为「没有任何任务在跑」，
 * 与单实例部署的语义一致）。
 */
export async function filterAliveSubmissions(ids: string[]): Promise<Set<string>> {
  const alive = new Set<string>()
  if (ids.length === 0) return alive
  const client = await getClient()
  if (!client) return alive
  try {
    const values = await client.mget(ids.map(keyOf))
    values.forEach((v, i) => {
      if (v !== null && v !== undefined) alive.add(ids[i])
    })
  } catch {
    /* ignore */
  }
  return alive
}

/**
 * 开始周期性续期，返回停止函数。
 * 定时器 unref，避免仅因心跳定时器阻止进程退出。
 */
export function startJudgeHeartbeat(submissionId: string): () => void {
  void markJudgeActive(submissionId)
  const timer = setInterval(() => {
    void markJudgeActive(submissionId)
  }, REFRESH_MS)
  timer.unref?.()

  let stopped = false
  return () => {
    if (stopped) return
    stopped = true
    clearInterval(timer)
    void clearJudgeActive(submissionId)
  }
}

const RECOVERY_LEASE_KEY = 'judge:recovery:lease'
/** 本进程持有的恢复租约 token（用于优雅关闭时主动释放） */
let recoveryLeaseToken: string | null = null

/**
 * 崩溃恢复的「单实例租约」。
 *
 * 启动恢复会做两件有副作用的事：把中断任务标 SE、把 PENDING 重新入队。
 * 多实例同时启动时两件事都会被重复执行（同一提交被评测两次、被标两次 SE），
 * 因此只让抢到租约的那个实例做恢复，其余实例跳过。
 *
 * 注意：进程崩溃时租约不会释放，只能等 TTL。因此**不能只依赖启动恢复**——
 * 周期性巡检也必须负责 PENDING 的重投（见 worker.ts 的 recoveryInterval），
 * 否则「崩溃后 2 分钟内重启」会出现 PENDING 永远没人处理。
 *
 * @returns true 表示本进程负责本轮恢复（Redis 不可用时 fail-open 为 true，保持单实例行为）
 */
export async function acquireRecoveryLease(ttlSec = 120): Promise<boolean> {
  const client = await getClient()
  if (!client) return true
  try {
    const token = `${process.pid}-${Date.now()}`
    const ok = await client.set(RECOVERY_LEASE_KEY, token, 'EX', ttlSec, 'NX')
    if (ok === 'OK') {
      recoveryLeaseToken = token
      return true
    }
    return false
  } catch {
    // Redis 异常时放行：单实例部署仍能恢复，多实例场景由心跳兜底
    return true
  }
}

/**
 * 主动释放恢复租约（优雅关闭时调用）。
 * 否则正常重启也要白等 TTL，期间的 PENDING 只能靠巡检兜底。
 */
export async function releaseRecoveryLease(): Promise<void> {
  const token = recoveryLeaseToken
  if (!token) return
  recoveryLeaseToken = null
  const client = await getClient()
  if (!client) return
  try {
    await client.eval(
      "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
      1,
      RECOVERY_LEASE_KEY,
      token
    )
  } catch {
    /* ignore */
  }
}
