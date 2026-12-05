import type { NextRequest } from 'next/server'
import type Redis from 'ioredis'
import crypto from 'node:crypto'
import { NextResponse } from 'next/server'
import { logger } from './logger'
import { isRedisConfigured } from './redis'
import { resolveClientIp, getTrustedProxyCount } from './http/client-ip'
import { waitForRedisReady } from './redis-ready'

interface RateLimitConfig {
  maxRequests: number
  windowMs: number
  keyPrefix?: string
}

interface RateLimitEntry {
  count: number
  resetTime: number
}

interface RateLimitStore {
  get(key: string): RateLimitEntry | undefined | Promise<RateLimitEntry | undefined>
  set(key: string, entry: RateLimitEntry): void | Promise<void>
  delete(key: string): void | Promise<void>
  cleanup(): void | Promise<void>
}

class MemoryStore implements RateLimitStore {
  private static readonly MAX_ENTRIES = 10000
  private store: Map<string, RateLimitEntry> = new Map()
  private cleanupInterval: NodeJS.Timeout | null = null

  constructor() {
    if (typeof window === 'undefined') {
      this.cleanupInterval = setInterval(() => this.cleanup(), 60000)
    }
  }

  get(key: string): RateLimitEntry | undefined {
    const entry = this.store.get(key)
    if (entry && entry.resetTime < Date.now()) {
      this.store.delete(key)
      return undefined
    }
    return entry
  }

  set(key: string, entry: RateLimitEntry): void {
    this.store.set(key, entry)
  }

  delete(key: string): void {
    this.store.delete(key)
  }

  cleanup(): void {
    const now = Date.now()
    for (const [key, entry] of this.store.entries()) {
      if (entry.resetTime < now) {
        this.store.delete(key)
      }
    }
    // LRU 上限保护：如果清理后仍超过最大条目数，删除最早的
    if (this.store.size > MemoryStore.MAX_ENTRIES) {
      const keysToDelete = [...this.store.keys()].slice(
        0,
        this.store.size - MemoryStore.MAX_ENTRIES
      )
      for (const key of keysToDelete) {
        this.store.delete(key)
      }
    }
  }

  destroy(): void {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval)
      this.cleanupInterval = null
    }
    this.store.clear()
  }
}

const memoryStore = new MemoryStore()

/** 优雅关闭时清理内存限流定时器，避免 process 挂起 */
export function destroyMemoryRateLimitStore(): void {
  memoryStore.destroy()
}

/**
 * Redis 限流：仅在 REDIS_URL 配置时启用；用 INCR + PEXPIRE 做跨实例原子计数。
 * 未配置或连接失败时返回 null，由调用方回退内存。
 */
class RedisRateLimiter {
  private redis: Redis | null = null
  private ready = false
  private initPromise: Promise<boolean> | null = null

  private async ensureReady(): Promise<boolean> {
    if (!isRedisConfigured()) return false
    if (this.ready && this.redis) return true
    if (this.initPromise) return this.initPromise

    this.initPromise = (async () => {
      try {
        const { getRedisClient } = await import('./redis')
        const client = getRedisClient()
        // 首次调用往往早于 ioredis 建立连接：先等它就绪，
        // 否则「第一个请求」会误判不可用并降级到内存限流。
        if (!(await waitForRedisReady(client))) {
          throw new Error(`redis status=${client.status}`)
        }
        await client.ping()
        this.redis = client
        this.ready = true
        return true
      } catch (error) {
        logger.warn('[rate-limit] Redis 不可用，降级为内存存储', {
          error: error instanceof Error ? error.message : String(error),
        })
        this.redis = null
        this.ready = false
        return false
      } finally {
        this.initPromise = null
      }
    })()

    return this.initPromise
  }

  /**
   * @returns RateLimitResult 或 null（表示应回退内存）
   */
  async check(
    key: string,
    config: RateLimitConfig
  ): Promise<RateLimitResult | null | 'unavailable'> {
    if (!(await this.ensureReady()) || !this.redis) {
      // Redis 已配置但连不上：生产 fail-closed；开发可回退内存
      if (isRedisConfigured() && process.env.NODE_ENV === 'production') {
        return 'unavailable'
      }
      return null
    }

    const redisKey = `ratelimit:${key}`
    try {
      const count = await this.redis.incr(redisKey)
      if (count === 1) {
        await this.redis.pexpire(redisKey, config.windowMs)
      }
      let pttl = await this.redis.pttl(redisKey)
      if (pttl < 0) {
        await this.redis.pexpire(redisKey, config.windowMs)
        pttl = config.windowMs
      }

      const resetTime = Date.now() + (pttl > 0 ? pttl : config.windowMs)
      const remaining = Math.max(0, config.maxRequests - count)
      const success = count <= config.maxRequests
      const result: RateLimitResult = {
        success,
        limit: config.maxRequests,
        remaining,
        resetTime,
      }
      if (!success) {
        result.retryAfter = Math.ceil((resetTime - Date.now()) / 1000)
      }
      return result
    } catch (error) {
      logger.error('[rate-limit] Redis 计数失败', {
        error: error instanceof Error ? error.message : String(error),
      })
      this.ready = false
      if (process.env.NODE_ENV === 'production') return 'unavailable'
      return null
    }
  }

  /**
   * 双桶原子计数（1 次 RTT 同时更新两个桶）：
   *   桶 A：路由模板（防单接口刷）
   *   桶 B：IP 全站总量（防路径枚举绕过）
   * 原先 middleware 只做 A（且按真实 pathname 分桶），既贵又可绕过；
   * 现在两个桶合并在一次 Lua 调用里，比原来单桶的 INCR+PTTL 还少一次往返。
   */
  async checkDual(
    routeKey: string,
    routeConfig: RateLimitConfig,
    globalKey: string,
    globalConfig: RateLimitConfig
  ): Promise<DualRateLimitResult | null | 'unavailable'> {
    if (!(await this.ensureReady()) || !this.redis) {
      if (isRedisConfigured() && process.env.NODE_ENV === 'production') {
        return 'unavailable'
      }
      return null
    }

    try {
      const raw = (await this.redis.eval(
        DUAL_BUCKET_LUA,
        2,
        `ratelimit:${routeKey}`,
        `ratelimit:${globalKey}`,
        String(routeConfig.windowMs),
        String(globalConfig.windowMs)
      )) as number[]

      const [routeCount, routePttl, globalCount, globalPttl] = raw.map((v) => Number(v))
      const build = (
        scope: 'route' | 'global',
        count: number,
        pttl: number,
        config: RateLimitConfig
      ): DualRateLimitResult => {
        const ttl = pttl > 0 ? pttl : config.windowMs
        const resetTime = Date.now() + ttl
        const success = count <= config.maxRequests
        return {
          success,
          scope,
          limit: config.maxRequests,
          remaining: Math.max(0, config.maxRequests - count),
          resetTime,
          ...(success ? {} : { retryAfter: Math.ceil(ttl / 1000) }),
        }
      }

      const route = build('route', routeCount, routePttl, routeConfig)
      const global = build('global', globalCount, globalPttl, globalConfig)
      // 取更严格的一方：任一未通过即拒绝
      if (!route.success) return route
      if (!global.success) return global
      return { ...route, remaining: Math.min(route.remaining, global.remaining) }
    } catch (error) {
      logger.error('[rate-limit] Redis 双桶计数失败', {
        error: error instanceof Error ? error.message : String(error),
      })
      this.ready = false
      if (process.env.NODE_ENV === 'production') return 'unavailable'
      return null
    }
  }
}

const redisRateLimiter = new RedisRateLimiter()

const defaultConfig: RateLimitConfig = {
  maxRequests: 100,
  windowMs: 60000,
  keyPrefix: 'default',
}

interface RateLimitResult {
  success: boolean
  limit: number
  remaining: number
  resetTime: number
  retryAfter?: number
}

/** 双桶限流结果：额外标注是哪个桶拒绝的，便于前端/日志区分 */
interface DualRateLimitResult extends RateLimitResult {
  scope: 'route' | 'global'
}

/**
 * 双桶原子计数 Lua：一次往返完成「路由模板桶 + IP 全站桶」的 INCR/PEXPIRE/PTTL。
 * 返回 [routeCount, routePttl, globalCount, globalPttl]
 */
const DUAL_BUCKET_LUA = `
local routeCount = redis.call('INCR', KEYS[1])
if routeCount == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
local globalCount = redis.call('INCR', KEYS[2])
if globalCount == 1 then redis.call('PEXPIRE', KEYS[2], ARGV[2]) end
local routePttl = redis.call('PTTL', KEYS[1])
if routePttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  routePttl = tonumber(ARGV[1])
end
local globalPttl = redis.call('PTTL', KEYS[2])
if globalPttl < 0 then
  redis.call('PEXPIRE', KEYS[2], ARGV[2])
  globalPttl = tonumber(ARGV[2])
end
return {routeCount, routePttl, globalCount, globalPttl}
`

function checkMemoryRateLimit(key: string, config: RateLimitConfig): RateLimitResult {
  const now = Date.now()
  const entry = memoryStore.get(key)
  let count = 1
  let resetTime = now + config.windowMs

  if (entry && entry.resetTime > now) {
    count = entry.count + 1
    resetTime = entry.resetTime
  }

  const remaining = Math.max(0, config.maxRequests - count)
  const success = count <= config.maxRequests
  memoryStore.set(key, { count, resetTime })

  const result: RateLimitResult = {
    success,
    limit: config.maxRequests,
    remaining,
    resetTime,
  }
  if (!success) {
    result.retryAfter = Math.ceil((resetTime - now) / 1000)
  }
  return result
}

async function checkRateLimit(
  identifier: string,
  config: RateLimitConfig = defaultConfig
): Promise<RateLimitResult> {
  const key = `${config.keyPrefix || 'default'}:${identifier}`

  const redisResult = await redisRateLimiter.check(key, config)
  if (redisResult === 'unavailable') {
    return {
      success: false,
      limit: config.maxRequests,
      remaining: 0,
      resetTime: Date.now() + config.windowMs,
      retryAfter: 30,
    }
  }
  if (redisResult) return redisResult

  return checkMemoryRateLimit(key, config)
}

/**
 * 双桶限流（路由模板桶 + IP 全站桶）。
 * 未配置 Redis（本地开发）时退化为两次内存计数，语义一致。
 */
async function checkDualRateLimit(
  routeKey: string,
  routeConfig: RateLimitConfig = defaultConfig,
  globalKey: string = routeKey,
  globalConfig: RateLimitConfig = defaultConfig
): Promise<DualRateLimitResult> {
  const routeRedisKey = `${routeConfig.keyPrefix || 'default'}:${routeKey}`
  const globalRedisKey = `${globalConfig.keyPrefix || 'default'}:${globalKey}`

  const redisResult = await redisRateLimiter.checkDual(
    routeRedisKey,
    routeConfig,
    globalRedisKey,
    globalConfig
  )
  if (redisResult === 'unavailable') {
    return {
      success: false,
      scope: 'route',
      limit: routeConfig.maxRequests,
      remaining: 0,
      resetTime: Date.now() + routeConfig.windowMs,
      retryAfter: 30,
    }
  }
  if (redisResult) return redisResult

  const route = checkMemoryRateLimit(routeRedisKey, routeConfig)
  const global = checkMemoryRateLimit(globalRedisKey, globalConfig)
  if (!route.success) return { ...route, scope: 'route' }
  if (!global.success) return { ...global, scope: 'global' }
  return { ...route, scope: 'route', remaining: Math.min(route.remaining, global.remaining) }
}

export interface RateLimitOptions {
  maxRequests?: number
  windowMs?: number
  keyGenerator?: (request: NextRequest) => string
  skip?: (request: NextRequest) => boolean
  message?: string
  statusCode?: number
}

export function rateLimit(options: RateLimitOptions = {}) {
  const config: RateLimitConfig = {
    maxRequests: options.maxRequests || defaultConfig.maxRequests,
    windowMs: options.windowMs || defaultConfig.windowMs,
    keyPrefix: 'api',
  }

  const defaultMessage = options.message || '请求过于频繁，请稍后再试'

  return async function rateLimitMiddleware(request: NextRequest): Promise<NextResponse | null> {
    if (options.skip?.(request)) {
      return null
    }

    const identifier = options.keyGenerator ? options.keyGenerator(request) : getClientIP(request)

    const result = await checkRateLimit(identifier, config)

    const headers = new Headers()
    headers.set('X-RateLimit-Limit', result.limit.toString())
    headers.set('X-RateLimit-Remaining', result.remaining.toString())
    headers.set('X-RateLimit-Reset', result.resetTime.toString())

    if (!result.success && result.retryAfter) {
      headers.set('Retry-After', result.retryAfter.toString())
    }

    if (!result.success) {
      return new NextResponse(
        JSON.stringify({
          success: false,
          error: defaultMessage,
          retryAfter: result.retryAfter,
        }),
        {
          status: 429,
          headers: {
            ...Object.fromEntries(headers),
            'Content-Type': 'application/json',
          },
        }
      )
    }

    return null
  }
}

/**
 * 受信任的反向代理层数，见 lib/http/client-ip.ts
 */
const TRUSTED_PROXIES = getTrustedProxyCount()

function getClientIP(request: NextRequest): string {
  const forwarded = request.headers.get('x-forwarded-for')
  const realIP = request.headers.get('x-real-ip')
  const socketIP = (request as { ip?: string }).ip

  return resolveClientIp(
    forwarded,
    realIP || (typeof socketIP === 'string' ? socketIP : null),
    TRUSTED_PROXIES
  )
}

export function createRateLimiter(options: RateLimitOptions = {}) {
  const config: RateLimitConfig = {
    maxRequests: options.maxRequests || defaultConfig.maxRequests,
    windowMs: options.windowMs || defaultConfig.windowMs,
    keyPrefix: 'api',
  }

  return async (request: NextRequest): Promise<{ allowed: boolean; headers?: Headers }> => {
    if (options.skip?.(request)) {
      return { allowed: true }
    }

    const identifier = options.keyGenerator ? options.keyGenerator(request) : getClientIP(request)

    // 只计数一次（旧实现先走 rateLimit 再 checkRateLimit，会双倍扣减额度）
    const result = await checkRateLimit(identifier, config)

    const headers = new Headers()
    headers.set('X-RateLimit-Limit', result.limit.toString())
    headers.set('X-RateLimit-Remaining', result.remaining.toString())
    headers.set('X-RateLimit-Reset', result.resetTime.toString())
    if (!result.success && result.retryAfter) {
      headers.set('Retry-After', result.retryAfter.toString())
    }

    return { allowed: result.success, headers }
  }
}

export const authRateLimiter = rateLimit({
  maxRequests: 10,
  windowMs: 60000,
  // unknown IP（无任何可信代理头）时不能退化成一个共享常量桶：
  // 那会让单个攻击者把全站匿名登录打到 429（历史审计 N-5 的同类问题）。
  // 这里给未知来源一个每次请求独立的键，等同放行——真正的暴力破解防线是
  // login-service 的账号锁定（按 userId 计数，与 IP 无关）。
  keyGenerator: (req) => {
    const ip = getClientIP(req)
    return ip === 'unknown' ? `auth:${crypto.randomUUID()}` : `auth:${ip}`
  },
  message: '登录尝试过于频繁，请稍后再试',
})

export const submissionRateLimiter = rateLimit({
  maxRequests: 20,
  windowMs: 60000,
  keyGenerator: (req) => `submit:${getClientIP(req)}`,
  message: '提交过于频繁，请稍后再试',
})

export const searchRateLimiter = rateLimit({
  maxRequests: 60,
  windowMs: 60000,
  keyGenerator: (req) => `search:${getClientIP(req)}`,
  message: '搜索请求过于频繁，请稍后再试',
})

export const apiRateLimiter = rateLimit({
  maxRequests: 100,
  windowMs: 60000,
  keyGenerator: (req) => `api:${getClientIP(req)}`,
  message: '请求频率过高，请稍后再试',
})

/**
 * 备份恢复上传限流：两条大包恢复路由（/api/admin/restore/upload、/api/setup/restore）
 * 被移出全局 proxy matcher 以保持请求体真流式，因此绕开了 middleware 里的全局限流；
 * 此处在其路由内显式恢复（尤其 /api/setup/restore 为公开路由，防止空库阶段被反复
 * 上传大包打满磁盘）。恢复是低频破坏性操作，按 IP 每小时 10 次足够且防滥用。
 */
export const restoreRateLimiter = rateLimit({
  maxRequests: 10,
  windowMs: 3600000,
  keyGenerator: (req) => `restore:${getClientIP(req)}`,
  message: '备份恢复过于频繁，请稍后再试',
})

export { checkRateLimit, checkDualRateLimit, getClientIP }
export type { RateLimitConfig, RateLimitResult, DualRateLimitResult }

/** 供自定义 server（IncomingMessage）限流使用；可传 socket.remoteAddress 作无代理回退 */
export function getClientIPFromHeaders(
  headers: { get?(name: string): string | null; [key: string]: unknown },
  socketFallback?: string | null
): string {
  const fwd =
    typeof headers.get === 'function'
      ? headers.get('x-forwarded-for')
      : (headers['x-forwarded-for'] as string | string[] | undefined)
  const real =
    typeof headers.get === 'function'
      ? headers.get('x-real-ip')
      : (headers['x-real-ip'] as string | string[] | undefined)
  const forwarded = Array.isArray(fwd) ? fwd[0] : fwd
  const realIP = Array.isArray(real) ? real[0] : real
  return resolveClientIp(forwarded, realIP || socketFallback || null, TRUSTED_PROXIES)
}
