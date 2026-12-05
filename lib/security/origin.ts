/**
 * lib/security/origin.ts
 * 同源判定（Origin / Referer）的单一实现。
 *
 * 之前这份逻辑在三个地方各写了一份：
 *   - middleware.isAllowedOrigin（NextRequest）
 *   - lib/security/csrf.guardLargeUploadRequest（标准 Request）
 *   - server.ts 的 isAllowedOriginRaw（Node IncomingMessage）
 * 三份实现必然漂移（历史上 CSRF 相关修复就反复踩这个坑），故收敛到这里。
 *
 * 规则（保持与原有行为完全一致）：
 *   - 有 Origin 时以 Origin 为准；
 *   - 无 Origin 时退回 Referer；
 *   - 两者都没有 → 拒绝（不做模糊放行）。
 */

export interface OriginInputs {
  host: string | null | undefined
  origin: string | null | undefined
  referer: string | null | undefined
}

export function isSameOrigin({ host, origin, referer }: OriginInputs): boolean {
  if (!host) return false

  if (origin) {
    try {
      return new URL(origin).host === host
    } catch {
      return false
    }
  }

  if (referer) {
    try {
      return new URL(referer).host === host
    } catch {
      return false
    }
  }

  // 无 Origin/Referer 的写请求一律拒绝
  return false
}
