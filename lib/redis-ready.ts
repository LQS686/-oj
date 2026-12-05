/**
 * lib/redis-ready.ts
 * 等待 ioredis 连接就绪的小工具。
 *
 * 背景：所有 Redis 使用点都写成「status !== 'ready' 就降级」，
 * 而进程刚启动时连接通常是 'wait'/'connecting'，于是**最先到达的请求**
 * 会误判 Redis 不可用：限流退回内存、缓存只写 L1、失效广播发不出去。
 * 表现为启动日志里一条 "Redis 不可用，降级为内存存储"，看起来像故障。
 *
 * 这里统一「先主动 connect，再给一小段宽限」，让冷启动不再假降级。
 */
import type Redis from 'ioredis'

export async function waitForRedisReady(client: Redis, timeoutMs = 800): Promise<boolean> {
  // 注意：不能用 `client.status !== 'ready'` 直接做控制流判断后再二次比较，
  // TS 会把属性访问窄化成非 'ready' 的联合类型。这里用 string 局部变量规避。
  let status: string = client.status

  if (status === 'wait') {
    await client.connect().catch(() => undefined)
    status = client.status
  }

  const deadline = Date.now() + timeoutMs
  while (status !== 'ready' && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50))
    status = client.status
  }

  return status === 'ready'
}
