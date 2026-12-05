import { NextResponse } from 'next/server'
import type { NextRequest } from 'next/server'
import { checkDualRateLimit, getClientIP } from '@/lib/rate-limit'
import { apiRoutePattern } from '@/lib/http/route-pattern'
import { getUserFromRequest } from '@/lib/auth'
import { canAccessAdmin, isSystemAdmin, isSystemAdminOnlyPath } from '@/lib/permissions'
import { isSameOrigin } from '@/lib/security/origin'
import crypto from 'crypto'
import { logger } from '@/lib/logger'

// 写操作方法集合：需进行 CSRF Origin/Referer 校验
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

/**
 * IP 全站总量桶：任何来源对整个 API 面的总速率。
 * 用来兜住「路径枚举绕过路由桶」——原实现按真实 pathname 分桶，
 * /api/problems/1、/2、/3… 各得 100/min，等于没有限流。
 *
 * 默认 1200/min（约 20 rps）而不是 300：
 * 校园/机房经常整个班共用一个出口 IP，几百人在考试时同时请求是很正常的，
 * 门槛设太低会把真实用户一起挡住。可用 RATE_LIMIT_IP_PER_MIN 覆盖。
 */
const GLOBAL_RATE_LIMIT = (() => {
  const raw = process.env.RATE_LIMIT_IP_PER_MIN
  const n = raw ? parseInt(raw, 10) : NaN
  const maxRequests = Number.isFinite(n) && n > 0 ? n : 1200
  return { maxRequests, windowMs: 60000 }
})()

const API_RATE_LIMITS: Record<string, { maxRequests: number; windowMs: number }> = {
  '/api/auth/login': { maxRequests: 10, windowMs: 60000 },
  '/api/auth/register': { maxRequests: 5, windowMs: 60000 },
  '/api/auth/forgot-password': { maxRequests: 3, windowMs: 300000 },
  '/api/auth/reset-password': { maxRequests: 10, windowMs: 60000 },
  // 通知：WS 推送 + 回前台/重连同步；非轮询
  '/api/notifications': { maxRequests: 60, windowMs: 60000 },
  // 修复 P1：补充限流白名单（之前大量写接口无显式限流）
  '/api/submissions': { maxRequests: 20, windowMs: 60000 },
  '/api/solutions': { maxRequests: 10, windowMs: 60000 },
  '/api/classes': { maxRequests: 20, windowMs: 60000 },
  '/api/search': { maxRequests: 30, windowMs: 60000 },
  '/api/users/profile/password': { maxRequests: 5, windowMs: 60000 },
}

/**
 * P3 修复：带动态路径段的限流规则使用正则匹配。
 *  - 删除原 '/api/comments'（无此路由）
 *  - 实际路由为 /api/contests/[id]/register（报名），不是 /api/contests/[id]/join
 */
const REGEX_RATE_LIMITS: { pattern: RegExp; config: { maxRequests: number; windowMs: number } }[] =
  [
    { pattern: /^\/api\/contests\/[^/]+\/register$/, config: { maxRequests: 10, windowMs: 60000 } },
    // 管理写操作加严：默认 100/min 对批处理过松
    { pattern: /^\/api\/admin(?:\/|$)/, config: { maxRequests: 30, windowMs: 60000 } },
  ]

/**
 * 查找匹配的限流配置：先精确匹配，未命中再走正则规则。
 */
function findRateLimitConfig(pathname: string): { maxRequests: number; windowMs: number } {
  const exact = API_RATE_LIMITS[pathname]
  if (exact) return exact
  for (const rule of REGEX_RATE_LIMITS) {
    if (rule.pattern.test(pathname)) return rule.config
  }
  return { maxRequests: 100, windowMs: 60000 }
}

/**
 * CSRF 防护：写操作必须同源，且禁止「无 Origin 也无 Referer」的模糊放行。
 * 具体判定收敛在 lib/security/origin.ts（与 server.ts / guardLargeUploadRequest 共用一份）。
 */
function isAllowedOrigin(request: NextRequest): boolean {
  if (!WRITE_METHODS.has(request.method.toUpperCase())) {
    return true
  }
  return isSameOrigin({
    host: request.headers.get('host'),
    origin: request.headers.get('origin'),
    referer: request.headers.get('referer'),
  })
}

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl

  // P1 修复：注入 requestId，便于全链路日志追踪。
  // 只接受 [A-Za-z0-9._-]{1,128} 的客户端值（防日志注入 + 防超长），否则自行生成。
  const incomingRequestId = request.headers.get('x-request-id')
  const requestId =
    incomingRequestId && /^[A-Za-z0-9._-]{1,128}$/.test(incomingRequestId)
      ? incomingRequestId
      : crypto.randomUUID()
  logger.setContext({ requestId })

  // 部署引导：空库（尚无任何用户）时，除 /setup、/register、/login 与 API 外，
  // 一律重定向到 /setup（新站部署引导：从备份恢复或全新注册）。
  if (!pathname.startsWith('/api/')) {
    const isSetup = pathname === '/setup' || pathname.startsWith('/setup/')
    const isAllowedBootstrap =
      isSetup ||
      pathname === '/register' ||
      pathname.startsWith('/register/') ||
      pathname === '/login' ||
      pathname.startsWith('/login/')

    if (!isAllowedBootstrap) {
      const { needsBootstrapNow } = await import('@/lib/bootstrap-guard')
      if (await needsBootstrapNow()) {
        const redirect = NextResponse.redirect(new URL('/setup', request.url))
        redirect.headers.set('x-request-id', requestId)
        return redirect
      }
    } else if (isSetup) {
      // 已初始化的站点不再展示引导页
      const { needsBootstrapNow } = await import('@/lib/bootstrap-guard')
      if (!(await needsBootstrapNow())) {
        const redirect = NextResponse.redirect(new URL('/', request.url))
        redirect.headers.set('x-request-id', requestId)
        return redirect
      }
    }
  }

  // 拦截 /admin/* 页面路由（不含 /api/admin/*）：
  // 校验 JWT + tokenVersion/ban（getCachedUser），再用 DB 中的 role 判定；
  // 系统设置 / 系统公告等路径另需 SYSTEM_ADMIN。
  // /api/admin/* 由 API 路由的 withApi.admin / withApi.systemAdmin 处理，此处不拦截。
  if (pathname.startsWith('/admin') && !pathname.startsWith('/api/')) {
    const payload = getUserFromRequest(request)
    if (!payload) {
      const loginUrl = new URL('/login', request.url)
      loginUrl.searchParams.set('redirect', pathname)
      const redirect = NextResponse.redirect(loginUrl)
      redirect.headers.set('x-request-id', requestId)
      return redirect
    }
    const { getCachedUser } = await import('@/lib/api/handler')
    const user = await getCachedUser(payload.userId, payload.tokenVersion)
    if (!user) {
      const loginUrl = new URL('/login', request.url)
      loginUrl.searchParams.set('redirect', pathname)
      const redirect = NextResponse.redirect(loginUrl)
      redirect.headers.set('x-request-id', requestId)
      return redirect
    }
    if (!canAccessAdmin({ role: user.role })) {
      const redirect = NextResponse.redirect(new URL('/403', request.url))
      redirect.headers.set('x-request-id', requestId)
      return redirect
    }
    if (isSystemAdminOnlyPath(pathname) && !isSystemAdmin({ role: user.role })) {
      const redirect = NextResponse.redirect(new URL('/403', request.url))
      redirect.headers.set('x-request-id', requestId)
      return redirect
    }
    // 放行：同样把 requestId 写回请求头，供页面/服务端组件读取
    const adminHeaders = new Headers(request.headers)
    adminHeaders.set('x-request-id', requestId)
    const adminResponse = NextResponse.next({ request: { headers: adminHeaders } })
    adminResponse.headers.set('x-request-id', requestId)
    return adminResponse
  }

  if (pathname.startsWith('/api/')) {
    // CSRF：同源 Origin/Referer + 双提交 Cookie（/api/auth/csrf 自身除外）
    if (WRITE_METHODS.has(request.method.toUpperCase())) {
      if (!isAllowedOrigin(request)) {
        return new NextResponse(
          JSON.stringify({ success: false, error: '跨站请求被拒绝', code: 'CSRF_REJECTED' }),
          { status: 403, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (pathname !== '/api/auth/csrf') {
        const { verifyCsrfToken } = await import('@/lib/security/csrf')
        if (!verifyCsrfToken(request)) {
          return new NextResponse(
            JSON.stringify({
              success: false,
              error: 'CSRF token 缺失或校验失败',
              code: 'CSRF_INVALID',
            }),
            { status: 403, headers: { 'Content-Type': 'application/json' } }
          )
        }
      }
    }

    // 路由模板归一：/api/problems/<ObjectId> 与 /api/problems/123 归一到同一模板。
    // 不做归一的话每个 id 都是独立计数桶，默认 100/min 会被路径枚举线性放大。
    const routePattern = apiRoutePattern(pathname)
    const baseConfig = findRateLimitConfig(routePattern)

    const ip = getClientIP(request)
    // unknown IP（无任何可信 IP 头，且 socket 也未提供）：不使用共享桶。
    // 共享桶会让单个攻击者耗尽后连坐所有「无代理头」请求（全局 429 DoS）。
    // 生产走 nginx 追加 X-Forwarded-For，正常用户必有真实 IP；真正 unknown 的
    // 请求仅受 withApi 业务层限流（login/register/forgot/submissions 等）兜底。
    const isUnknown = ip === 'unknown'
    const identity = isUnknown ? `unknown:${crypto.randomUUID()}` : ip

    // 双桶：路由模板桶（防单接口刷）+ IP 全站桶（防路径枚举绕过）。
    // Redis 路径下由 Lua 脚本一次往返完成两个桶的计数。
    const result = await checkDualRateLimit(
      `${identity}:${routePattern}`,
      { maxRequests: baseConfig.maxRequests, windowMs: baseConfig.windowMs, keyPrefix: 'mw' },
      `${identity}:__all`,
      {
        maxRequests: GLOBAL_RATE_LIMIT.maxRequests,
        windowMs: GLOBAL_RATE_LIMIT.windowMs,
        keyPrefix: 'mw',
      }
    )

    if (!result.success) {
      return new NextResponse(
        JSON.stringify({
          success: false,
          error: '请求过于频繁，请稍后再试',
          retryAfter: result.retryAfter,
          code: 'RATE_LIMITED',
          scope: result.scope,
        }),
        {
          status: 429,
          headers: {
            'Content-Type': 'application/json',
            'Retry-After': String(result.retryAfter || 60),
            'X-RateLimit-Limit': String(result.limit),
            'X-RateLimit-Remaining': String(result.remaining),
            'X-RateLimit-Scope': result.scope,
          },
        }
      )
    }
  }

  // 把 requestId 同时写回「请求头」与「响应头」：
  //   - 响应头：浏览器 DevTools 可直接看到；
  //   - 请求头：withApi 用 request.headers.get('x-request-id') 读它，不写回则永远 undefined，
  //     日志里的 requestId 也就无法把 middleware 与路由处理器串起来。
  const requestHeaders = new Headers(request.headers)
  requestHeaders.set('x-request-id', requestId)
  const response = NextResponse.next({ request: { headers: requestHeaders } })
  response.headers.set('x-request-id', requestId)
  return response
}

// middleware 需解析 JWT（jsonwebtoken 为 Node 库），使用 Node.js runtime
export const runtime = 'nodejs'

export const config = {
  // 覆盖所有页面路由（含 /admin、/api 与 / 首页），但排除 Next 内部资源与静态文件。
  // 静态资源判定用「(?!api/) 且含点」：仅排除非 api 的带扩展名路径，
  // 避免旧规则 `.*\..*` 把 /api/xxx.y 一并跳过（那样会绕过限流与同源校验，
  // 例如 /api/problems/1.x 可不受 100/min 限制地打库）。
  // 例外：大体积备份包恢复上传（/api/admin/restore/upload、/api/setup/restore）排除在 proxy 之外，
  // 因为 Next 执行 proxy 时会克隆请求体并默认按 10MB 截断（proxyClientMaxBodySize），
  // 会让数 GB 备份包只传到前 10MB。排除后请求体保持真流式；CSRF（同源 + 双提交 Cookie）
  // 由 withApi（admin 路由）与 guardLargeUploadRequest（setup 路由）在这些路由内显式执行。
  matcher: [
    '/((?!_next/static|_next/image|favicon.ico|api/admin/restore/upload|api/setup/restore|(?!api/).*\\..*).*)',
  ],
}
