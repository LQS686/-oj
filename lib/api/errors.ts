/**
 * lib/api/errors.ts
 * 轻量业务异常（无 Node/Redis/Prisma 依赖，可供服务端各层复用）
 *
 * 注意：勿把 withApi 整包再导出到客户端入口。
 */
export class ApiError extends Error {
  constructor(
    public code: string,
    public message: string,
    public status: number = 400
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

/**
 * 把 unknown 的 catch 异常当作「带可选 message/code/name/stack 的对象」读取。
 * 仅供 `catch (err: unknown)` 块做轻量字段访问，不做运行时变换。
 * 用法：`const e = errorLike(err); if (e.code === 'P2002') ...`
 */
export function errorLike(err: unknown): {
  message?: string
  code?: string
  name?: string
  stack?: string
} {
  if (err && typeof err === 'object') {
    return err as {
      message?: string
      code?: string
      name?: string
      stack?: string
    }
  }
  return {}
}

/**
 * 统一的「抛出并返回 never」helper。
 *
 * 必须以 function 声明（而不是 `const f = (): never => ...`）导出：
 * TypeScript 的控制流分析只会把「函数声明形式的 never 返回函数」当作终止语句，
 * 否则调用方写 `if (!user) throw401()` 之后，`user` 仍被视为可空，
 * 只能退化成 `throw throw401()` 这种别扭写法。
 */
export function throw400(code: string, msg: string): never {
  throw new ApiError(code, msg, 400)
}
export function throw401(msg = '未登录'): never {
  throw new ApiError('UNAUTHORIZED', msg, 401)
}
export function throw403(msg = '权限不足'): never {
  throw new ApiError('FORBIDDEN', msg, 403)
}
export function throw404(msg = '资源不存在'): never {
  throw new ApiError('NOT_FOUND', msg, 404)
}
export function throw409(msg: string): never {
  throw new ApiError('CONFLICT', msg, 409)
}
export function throw500(msg = '服务器错误'): never {
  throw new ApiError('INTERNAL', msg, 500)
}
