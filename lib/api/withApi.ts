/**
 * lib/api/withApi.ts
 * API 路由便捷封装：组合鉴权 + JSON 解析 + 错误处理
 *
 * 设计目标：
 * 1. 减少路由样板代码（try-catch / 重复 401 / 重复响应格式）
 * 2. 类型安全：自动推断 body / query 类型
 * 3. 渐进式迁移：现有路由可逐步切换
 *
 * 使用示例（取代手写 try-catch）：
 * ```ts
 * // Before: 14 行样板
 * export async function GET(request: NextRequest) {
 *   try {
 *     const user = getUserFromRequest(request)
 *     if (!user) return NextResponse.json({ success: false, error: '未登录' }, { status: 401 })
 *     const data = await prisma.foo.findMany()
 *     return NextResponse.json({ success: true, data })
 *   } catch (error) {
 *     return NextResponse.json({ success: false, error: '服务器错误' }, { status: 500 })
 *   }
 * }
 *
 * // After: 3 行
 * export const GET = withApi.auth(async (req, { user }) => {
 *   const data = await prisma.foo.findMany()
 *   return ok(data)
 * })
 * ```
 */

import 'server-only'

import type { NextRequest } from 'next/server'
import { fail, serverError } from './response'
import { getUserFromRequest } from '@/lib/auth'
import { getClassMembership, type ClassMembership } from '@/lib/class/auth'
import { getCachedUser, type AuthUser, type ApiContext } from './handler'
import { canAccessAdmin, isSystemAdmin } from '@/lib/permissions'
import {
  ApiError,
  errorLike,
  throw400,
  throw401,
  throw403,
  throw404,
  throw409,
  throw500,
} from './errors'

export type { AuthUser, ApiContext }
export { ApiError, errorLike, throw400, throw401, throw403, throw404, throw409, throw500 }

export interface AuthContext {
  user: AuthUser
}

export interface ClassContext extends AuthContext {
  membership: ClassMembership
  classId: string
}

/**
 * 内部：异常包装 + 日志
 *
 * @param getAuditUser 管理类路由传入「延迟取用户」的 getter：写方法成功/失败都会落一条审计日志。
 *   用 getter 而非直接传值，是因为用户要等 fn 内部鉴权后才知道是谁。
 */
async function safeCall(
  fn: () => Promise<Response | unknown>,
  errorCode: string,
  req: NextRequest,
  getAuditUser?: () => { id: string } | undefined
): Promise<Response> {
  // P1：注入 requestId 到 logger context，便于全链路日志追踪
  //    middleware 已写入 x-request-id 响应头，这里同步到 logger
  const { logger } = await import('@/lib/logger')
  const requestId = req.headers.get('x-request-id') || undefined
  const url = req.nextUrl?.pathname || ''
  const method = req.method || 'GET'
  logger.setContext({
    requestId,
    method,
    path: url,
    errorCode,
  })
  // 管理类写操作的审计埋点：只对写方法生效，动态 import 避免把 prisma 拉进公开路由的加载路径
  const isWriteMethod = !['GET', 'HEAD', 'OPTIONS'].includes(String(method).toUpperCase())
  const auditWriteIfNeeded = (status: number): void => {
    if (!getAuditUser || !isWriteMethod) return
    const actor = getAuditUser()
    if (!actor) return
    void import('@/lib/audit')
      .then(({ auditAdminWrite }) => auditAdminWrite(req, actor, status))
      .catch(() => undefined)
  }
  try {
    // fail-closed：database/system/auth 触发 block 后拒绝新请求
    // 公开设置 / 健康检查 / 首页公开读除外：熔断时仍需可用，避免整站白屏
    // （DB 已恢复时 Redis 里残留的 error-block:* 不应继续挡公开内容）
    const path = req.nextUrl?.pathname || ''
    const skipCircuit =
      path === '/api/settings/public' ||
      path === '/api/announcements' ||
      path === '/api/health' ||
      path.startsWith('/api/health/')
    if (!skipCircuit) {
      const { errorMonitor } = await import('@/lib/error-monitor')
      // 一次 MGET 查完两个熔断键（原实现是 3 次 GET 串行）。
      // 只有 database / auth 会熔断；system 已改为仅告警（见 lib/error-monitor.ts 阈值注释）。
      const blocked = await errorMonitor.isBlockedManyAsync(['database', 'auth'])
      if (blocked.database || blocked.auth) {
        return fail('SERVICE_UNAVAILABLE', '服务暂时不可用，请稍后重试', 503)
      }
    }
    const result = await fn()
    if (result instanceof Response) {
      auditWriteIfNeeded(result.status)
      return result
    }
    // 路由函数直接返回数据时，自动包装为 ok()
    const { ok } = await import('./response')
    auditWriteIfNeeded(200)
    return ok(result)
  } catch (err: unknown) {
    const e = errorLike(err)
    if (err instanceof ApiError) {
      auditWriteIfNeeded(err.status)
      return fail(err.code, err.message, err.status)
    }
    if (e.message === 'INVALID_JSON') {
      return fail('INVALID_JSON', '请求体不是合法 JSON', 400)
    }
    if (e.name === 'ValidationError') {
      return fail('VALIDATION', e.message || '参数不合法', 400)
    }
    // 客户端输入导致的内置异常（如 body.detail.trim() 但 detail 是数字）：
    // 这是 400 而不是 500，更不能计入 system 熔断——否则任何人构造一个类型不符的
    // 请求体就能把全局熔断打开（原实现正是这条路径导致全站 503）。
    if (e.name === 'TypeError' || e.name === 'RangeError') {
      logger.warn(`[${errorCode}] 请求参数类型不合法: ${e.message || ''}`, {
        url: req.url,
        method: req.method,
        stack: e.stack,
      })
      return fail('VALIDATION', '请求参数不合法', 400)
    }
    if (e.code === 'P2002') {
      return fail('UNIQUE_VIOLATION', '数据已存在', 409)
    }
    // P2023 = 字段类型/编码与 schema 不一致，多由客户端传入非法值触发
    if (e.code === 'P2023') {
      logger.warn(`[${errorCode}] Prisma 字段不匹配`, { url: req.url, method: req.method })
      return fail('VALIDATION', '请求参数不合法', 400)
    }
    if (e.code === 'P2025') {
      return fail('NOT_FOUND', '资源不存在', 404)
    }
    // 兜底：仅记录详细错误到日志，不向客户端透传 err.message（避免泄露内部结构）
    logger.error(`[${errorCode}] ${e.message || err}`, {
      url: req.url,
      method: req.method,
      stack: e.stack,
    })
    // 驱动 error-monitor 熔断：Prisma 码 → database，其余未预期 → system
    try {
      const { errorMonitor } = await import('@/lib/error-monitor')
      const prismaCode = typeof e.code === 'string' && /^P\d{4}$/.test(e.code)
      void errorMonitor.trackError(
        err instanceof Error ? err : new Error(String(e.message || err)),
        {
          errorType: prismaCode ? 'database' : 'system',
          operation: errorCode,
          route: url,
        }
      )
    } catch {
      // 监控失败不影响响应
    }
    auditWriteIfNeeded(500)
    return serverError('服务器错误')
  } finally {
    logger.clearContext()
  }
}

/* ============================================================================
 * 无需鉴权的快速路由
 * ========================================================================== */

/**
 * 解析 Next.js 16 的 ctx.params（可能是 Promise），统一为对象。
 * 兼容 Next.js 14 同步 params 与 15/16 异步 params 两种形态。
 */
function isPromise<T>(v: T | Promise<T>): v is Promise<T> {
  return !!v && typeof (v as Promise<T>).then === 'function'
}

async function resolveCtxParams<P = Record<string, string>>(
  ctx: { params: P | Promise<P> } | undefined
): Promise<ApiContext<P>> {
  if (!ctx) return { params: {} as P }
  const rawParams = ctx.params
  if (isPromise(rawParams)) {
    return { params: await rawParams }
  }
  return { params: rawParams }
}

async function assertWriteCsrf(req: NextRequest): Promise<void> {
  const method = req.method.toUpperCase()
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return
  const { assertCsrf } = await import('@/lib/security/csrf')
  assertCsrf(req)
}

export interface RouteHandler {
  (req: NextRequest, ctx: ApiContext): Promise<Response | unknown> | Response | unknown
}

/**
 * Next.js 路由处理器的第二参数形态：params 可能是同步对象或 Promise（Next 15+）。
 */
type RouteContext<P = Record<string, string>> = {
  params: P | Promise<P>
}

export const withApi = {
  /**
   * 公开路由：无需登录。写方法强制 CSRF（双提交 Cookie）。
   */
  public(handler: RouteHandler) {
    return async (req: NextRequest, ctx: RouteContext) => {
      return safeCall(
        async () => {
          await assertWriteCsrf(req)
          const resolved = await resolveCtxParams(ctx)
          return handler(req, resolved)
        },
        'PUBLIC',
        req
      )
    }
  },

  /**
   * 需登录：自动注入 user。写方法强制 CSRF。
   */
  auth<P = Record<string, string>>(
    handler: (
      req: NextRequest,
      ctx: ApiContext<P>,
      context: AuthContext
    ) => Promise<Response | unknown> | Response | unknown
  ) {
    return async (req: NextRequest, ctx: RouteContext<P>) => {
      return safeCall(
        async () => {
          await assertWriteCsrf(req)
          const session = getUserFromRequest(req)
          if (!session?.userId) throw401()
          const user = await getCachedUser(session.userId, session.tokenVersion)
          if (!user) throw401('用户不存在或登录已失效')
          const resolved = await resolveCtxParams<P>(ctx)
          return handler(req, resolved, { user })
        },
        'AUTH',
        req
      )
    }
  },

  /**
   * 管理员鉴权（SYSTEM_ADMIN 或 ADMIN 可访问后台）
   */
  admin(
    handler: (
      req: NextRequest,
      ctx: ApiContext,
      context: AuthContext
    ) => Promise<Response | unknown> | Response | unknown
  ) {
    return async (req: NextRequest, ctx: RouteContext) => {
      // 审计：管理端写操作统一落库（用户要等鉴权后才确定，这里用 holder 延迟读取）
      let actor: { id: string } | undefined
      return safeCall(
        async () => {
          await assertWriteCsrf(req)
          const session = getUserFromRequest(req)
          if (!session?.userId) throw401()
          const user = await getCachedUser(session.userId, session.tokenVersion)
          if (!user) throw401('用户不存在或登录已失效')
          // 先记录 actor 再做权限判定：越权尝试（403）同样要留痕
          actor = { id: user.id }
          if (!canAccessAdmin(user)) {
            throw403('需要管理员权限')
          }
          const resolved = await resolveCtxParams(ctx)
          return handler(req, resolved, { user })
        },
        'ADMIN',
        req,
        () => actor
      )
    }
  },

  /**
   * 系统管理员鉴权（仅 SYSTEM_ADMIN 可访问）
   */
  systemAdmin(
    handler: (
      req: NextRequest,
      ctx: ApiContext,
      context: AuthContext
    ) => Promise<Response | unknown> | Response | unknown
  ) {
    return async (req: NextRequest, ctx: RouteContext) => {
      let actor: { id: string } | undefined
      return safeCall(
        async () => {
          await assertWriteCsrf(req)
          const session = getUserFromRequest(req)
          if (!session?.userId) throw401()
          const user = await getCachedUser(session.userId, session.tokenVersion)
          if (!user) throw401('用户不存在或登录已失效')
          actor = { id: user.id }
          if (!isSystemAdmin(user)) {
            throw403('需要系统管理员权限')
          }
          const resolved = await resolveCtxParams(ctx)
          return handler(req, resolved, { user })
        },
        'SYSTEM_ADMIN',
        req,
        () => actor
      )
    }
  },

  /**
   * 班级角色鉴权
   */
  classRole(
    allowedRoles: Array<'owner' | 'assistant' | 'student'>,
    handler: (
      req: NextRequest,
      ctx: ApiContext,
      context: ClassContext
    ) => Promise<Response | unknown> | Response | unknown
  ) {
    return async (req: NextRequest, ctx: RouteContext) => {
      return safeCall(
        async () => {
          await assertWriteCsrf(req)
          const session = getUserFromRequest(req)
          if (!session?.userId) throw401()
          const user = await getCachedUser(session.userId, session.tokenVersion)
          // 会话签名有效但账号被删除/封禁/tokenVersion 失效：按「会话失效」处理，返回 401。
          // 返回 403 会让前端把它当成「权限不足」而不跳登录页，用户表现为"权限忽然没了"。
          if (!user) throw401('账号不可用或会话已失效，请重新登录')
          const resolved = await resolveCtxParams(ctx)
          const classId = resolved.params?.id
          if (!classId) throw404('班级 ID 缺失')
          const membership = await getClassMembership(classId, user.id)
          if (!membership) throw403('不是班级成员')
          if (!allowedRoles.includes(membership.role)) {
            throw403('权限不足')
          }
          return handler(req, resolved, { user, membership, classId })
        },
        'CLASS_ROLE',
        req
      )
    }
  },
}

/**
 * 解析 JSON Body（可选用 zod schema 校验）
 */
interface ValidationSchema {
  safeParse: (data: unknown) => {
    success: boolean
    data?: unknown
    error?: { issues?: Array<{ path?: PropertyKey[]; message?: string }> }
  }
}
export async function readJson<T = unknown>(
  req: NextRequest,
  schema?: ValidationSchema
): Promise<T> {
  let body: unknown
  try {
    body = await req.json()
  } catch {
    throw new ApiError('INVALID_JSON', '请求体不是合法 JSON', 400)
  }
  if (schema && typeof schema.safeParse === 'function') {
    const r = schema.safeParse(body)
    if (!r.success) {
      const first = r.error?.issues?.[0]
      throw new ApiError(
        'VALIDATION',
        `${first?.path?.join('.') || '参数'}: ${first?.message || '不合法'}`,
        400
      )
    }
    return r.data as T
  }
  // 无 schema 时也要求请求体是普通对象：JSON 字面量 null / [] / 123 会让调用方
  // 在解构或读属性时抛 TypeError，被 safeCall 记为 500（且污染 error-monitor 的
  // system 熔断统计），掩盖真实的 400 语义。
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new ApiError('INVALID_BODY', '请求体必须是 JSON 对象', 400)
  }
  return body as T
}

/**
 * 解析 URL Search Params
 */
export function readQuery<T = Record<string, string>>(req: NextRequest): T {
  const obj: Record<string, string> = {}
  const params = req.nextUrl.searchParams
  for (const key of params.keys()) {
    obj[key] = params.get(key) || ''
  }
  return obj as T
}

/* ============================================================================
 * 从 lib/api/handler.ts / response.ts 重新导出
 * ========================================================================== */
export {
  getCachedUser,
  clearAuthUserCache,
  resolveViewerFromRequest,
  resolveViewerFromCookies,
} from './handler'
export {
  fail,
  ok,
  serverError,
  unauthorized,
  forbidden,
  notFound,
  badRequest,
  conflict,
  tooManyRequests,
} from './response'
