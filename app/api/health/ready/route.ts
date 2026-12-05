/**
 * GET /api/health/ready - 就绪探针（依赖检查）
 *
 * 与 /api/health（存活探针，只证明进程活着）的区别：
 *   本接口会真正 ping MongoDB / Redis，并回报评测队列深度。
 *   k8s readinessProbe / 负载均衡摘流量应该用这个，而不是存活探针。
 *
 * 刻意**不包 withApi**：
 *   - 熔断打开时 withApi 会直接返回 503，探针就看不到「哪一项挂了」；
 *   - 探针本身必须极轻（不查用户、不解析 body、不写审计）。
 *
 * 返回：200 = 关键依赖正常（DB）；503 = DB 不可用。
 * Redis 不可用时返回 200 但标记 degraded（生产强制 Redis，通常意味着告警而不是摘流量）。
 */
import { NextResponse } from 'next/server'
import { getMongoClient } from '@/lib/mongodb-direct'
import { isRedisConfigured } from '@/lib/redis'
import { judgeQueue } from '@/lib/judge/queue'
import { getBuildInfo } from '@/lib/build-info'
import { isRedisQueueDriver } from '@/lib/judge/queue-driver'
import { getStreamStats } from '@/lib/judge/stream-queue'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

interface CheckResult {
  ok: boolean
  ms?: number
  detail?: string
}

async function checkMongo(): Promise<CheckResult> {
  const start = Date.now()
  try {
    const client = await getMongoClient()
    await client.db().command({ ping: 1 })
    return { ok: true, ms: Date.now() - start }
  } catch (err) {
    return {
      ok: false,
      ms: Date.now() - start,
      detail: err instanceof Error ? err.message : String(err),
    }
  }
}

async function checkRedis(): Promise<CheckResult> {
  if (!isRedisConfigured()) {
    return { ok: true, detail: 'not-configured' }
  }
  const start = Date.now()
  try {
    const { getRedisClient } = await import('@/lib/redis')
    const { waitForRedisReady } = await import('@/lib/redis-ready')
    const client = getRedisClient()
    // 探针可能早于 ioredis 建立连接：先等它就绪（最多 800ms），
    // 否则冷启动时第一次探针会报 degraded，编排层可能误摘流量。
    if (!(await waitForRedisReady(client))) {
      return { ok: false, ms: Date.now() - start, detail: `status=${client.status}` }
    }
    const pong = await client.ping()
    return { ok: pong === 'PONG', ms: Date.now() - start }
  } catch (err) {
    return {
      ok: false,
      ms: Date.now() - start,
      detail: err instanceof Error ? err.message : String(err),
    }
  }
}

export async function GET() {
  const [mongo, redis] = await Promise.all([checkMongo(), checkRedis()])
  // 拆分拓扑下队列在 Redis Stream，内存队列恒为 0，必须读 Stream 才有意义
  const localQueue = judgeQueue.getStats()
  let queueDepth: {
    waiting: number
    active: number
    driver: 'memory' | 'redis'
    pending?: number
  } = {
    waiting: localQueue.waiting,
    active: localQueue.active,
    driver: 'memory',
  }
  if (isRedisQueueDriver()) {
    const stream = await getStreamStats()
    queueDepth = {
      // lag 才是「还没被消费的积压」；XLEN 含已消费的历史条目，不能直接当队列深度
      waiting: stream?.lag ?? stream?.pending ?? 0,
      active: localQueue.active,
      driver: 'redis',
      pending: stream?.pending ?? 0,
    }
  }

  // DB 是关键依赖：不可用 → 503，让编排层摘掉流量
  const ready = mongo.ok
  const degraded = !redis.ok

  return NextResponse.json(
    {
      status: ready ? (degraded ? 'degraded' : 'ready') : 'unready',
      build: getBuildInfo(),
      checks: { mongo, redis },
      judgeQueue: queueDepth,
      timestamp: new Date().toISOString(),
    },
    {
      status: ready ? 200 : 503,
      headers: { 'Cache-Control': 'no-store' },
    }
  )
}
