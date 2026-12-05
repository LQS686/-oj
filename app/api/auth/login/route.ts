/**
 * POST /api/auth/login - 用户登录
 *
 * 迁移到 withApi 中间件模式（使用 NextResponse 以便设置 cookie）
 */
import { NextResponse } from 'next/server'
import { withApi, readJson, fail, errorLike } from '@/lib/api/withApi'
import { loginUser, LoginError } from '@/lib/auth/login-service'
import { authRateLimiter } from '@/lib/rate-limit'
import { setAuthCookie } from '@/lib/auth/cookie'
import { setCsrfCookie, generateCsrfToken } from '@/lib/security/csrf'
import { writeAuditLog, extractAuditContext } from '@/lib/audit'

/**
 * 登录审计：成功/失败都记一条。
 *
 * 为什么失败也要记：撞库、暴力破解、离职人员尝试登录，事后排查只能靠它。
 * 写入是旁路（writeAuditLog 内部吞错），且登录本身已有 IP + 账号双限流，
 * 不会因为这条日志放大写库压力。
 */
function auditLogin(
  req: Parameters<typeof extractAuditContext>[0],
  outcome: { ok: true; userId: string } | { ok: false; username: string; code: string }
): void {
  const { ip, userAgent } = extractAuditContext(req)
  void writeAuditLog(
    outcome.ok
      ? {
          action: 'auth.login.success',
          resource: 'session',
          userId: outcome.userId,
          ip,
          userAgent,
        }
      : {
          action: 'auth.login.failed',
          resource: 'session',
          ip,
          userAgent,
          details: { username: outcome.username.slice(0, 64), code: outcome.code },
        }
  )
}

export const POST = withApi.public(async (req) => {
  const rateLimitResponse = await authRateLimiter(req)
  if (rateLimitResponse) {
    return rateLimitResponse
  }

  const body = await readJson<{ username: string; password: string; rememberMe?: boolean }>(req)
  const { username, password, rememberMe } = body

  try {
    const result = await loginUser({ username, password, rememberMe })

    auditLogin(req, { ok: true, userId: result.user.id })

    const response = NextResponse.json({
      success: true,
      data: {
        user: result.user,
      },
    })

    setAuthCookie(response, result.token, rememberMe === true)
    setCsrfCookie(response, generateCsrfToken())

    return response
  } catch (error: unknown) {
    if (error instanceof LoginError) {
      auditLogin(req, { ok: false, username: String(username || ''), code: error.code })
      // A-P2-5：账号锁定与密码错误统一响应（401 + 同一文案），避免枚举账号存在性；真实锁定原因已由 service 记录日志
      if (error.code === 'ACCOUNT_LOCKED') return fail('UNAUTHORIZED', '用户名或密码错误', 401)
      if (error.code === 'AUTH_UNAVAILABLE') return fail(error.code, error.message, 503)
      if (error.code === 'RATE_LIMITED') return fail(error.code, error.message, 429)
      if (error.code === 'BAD_REQUEST') return fail(error.code, error.message, 400)
      if (error.code === 'UNAUTHORIZED') return fail(error.code, error.message, 401)
      if (error.code === 'FORBIDDEN') return fail(error.code, error.message, 403)
    }
    const msg = errorLike(error).message
    if (msg === '请输入用户名和密码') return fail('BAD_REQUEST', msg, 400)
    if (msg === '用户名格式不正确') return fail('BAD_REQUEST', msg, 400)
    if (msg === '用户名或密码错误') return fail('UNAUTHORIZED', msg, 401)
    if (msg === '账号已被封禁') return fail('FORBIDDEN', msg, 403)
    throw error
  }
})
