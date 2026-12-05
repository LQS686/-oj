/**
 * lib/backup/lock.ts
 * 备份恢复的跨实例互斥锁。
 *
 * 为什么需要：
 *   - 恢复会 deleteMany 每个集合，两个恢复并发执行会互相覆盖，最终留下混合数据；
 *   - /setup/restore（公开、空库可用）与 /api/admin/restore/upload（管理员）
 *     共用同一个恢复引擎，必须互斥，否则同一时刻两路写入。
 *
 * 语义：
 *   - Redis 可用时用 SET NX EX 做租约，release 用 Lua 比对 token 后删除（防误删他人锁）；
 *   - Redis 未配置/未就绪时退化为「无锁放行」（单实例开发场景，与现有部署假设一致），
 *     不让锁的缺失阻断恢复能力。
 */
import 'server-only'

const LOCK_KEY = 'backup:restore:lock'
const DEFAULT_TTL_SEC = 3600

export interface RestoreLock {
  /** 释放锁（幂等，失败不抛） */
  release: () => Promise<void>
  /** 是否真的持有了分布式锁（false 表示 Redis 不可用时的降级放行） */
  distributed: boolean
}

/**
 * 尝试获取恢复锁。
 * @returns 获取成功返回 RestoreLock；已有其它恢复在进行则返回 null。
 */
export async function acquireRestoreLock(ttlSec = DEFAULT_TTL_SEC): Promise<RestoreLock | null> {
  const { isRedisConfigured } = await import('@/lib/redis')
  if (!isRedisConfigured()) {
    return { release: async () => undefined, distributed: false }
  }

  try {
    const { getRedisClient } = await import('@/lib/redis')
    const client = getRedisClient()
    if (client.status !== 'ready') {
      return { release: async () => undefined, distributed: false }
    }
    const token = `${Date.now()}-${Math.random().toString(36).slice(2)}`
    const acquired = await client.set(LOCK_KEY, token, 'EX', ttlSec, 'NX')
    if (acquired !== 'OK') return null

    return {
      distributed: true,
      release: async () => {
        try {
          await client.eval(
            "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
            1,
            LOCK_KEY,
            token
          )
        } catch {
          /* 释放失败交给 TTL 兜底 */
        }
      },
    }
  } catch {
    return { release: async () => undefined, distributed: false }
  }
}
