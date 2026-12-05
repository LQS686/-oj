/**
 * lib/audit.ts
 * 审计日志的唯一写入口。
 *
 * 现状问题：全仓 `prisma.auditLog.create` 只有 4 处（题目更新、竞赛访问、竞赛提交、验证日志），
 * 而「改角色 / 封禁 / 重置密码 / 删用户 / 批量操作 / 系统设置 / 备份恢复 / 举报处理」
 * 这些真正需要追溯的管理动作全部无痕。排查"谁把谁封了"只能翻应用日志。
 *
 * 设计：
 *   - 统一 `writeAuditLog`（结构化）+ `auditAdminWrite`（withApi 自动埋点）；
 *   - **失败绝不阻断主流程**：审计是旁路，写失败只 warn；
 *   - IP / UA 从请求头解析，UA 截断到 512 字符，避免超长字符串入库。
 */
import 'server-only'
import type { NextRequest } from 'next/server'
import type { Prisma } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { logger } from '@/lib/logger'
import { resolveClientIp } from '@/lib/http/client-ip'

const MAX_UA_LENGTH = 512

export interface AuditEntry {
  action: string
  resource: string
  userId?: string | null
  ip?: string | null
  userAgent?: string | null
  details?: Prisma.InputJsonValue
}

/** 写入一条审计日志（失败仅告警，不影响调用方） */
export async function writeAuditLog(entry: AuditEntry): Promise<void> {
  try {
    await prisma.auditLog.create({
      data: {
        userId: entry.userId ?? undefined,
        action: entry.action,
        resource: entry.resource,
        details: entry.details,
        ip: entry.ip ?? undefined,
        userAgent: entry.userAgent ? entry.userAgent.slice(0, MAX_UA_LENGTH) : undefined,
      },
    })
  } catch (err) {
    logger.warn(
      '[audit] 审计日志写入失败',
      err instanceof Error ? { message: err.message } : { error: String(err) }
    )
  }
}

/** 从请求里提取审计所需的 IP / UA */
export function extractAuditContext(req: NextRequest): { ip: string; userAgent: string } {
  const ip = resolveClientIp(
    req.headers.get('x-forwarded-for'),
    req.headers.get('x-real-ip') || null
  )
  return { ip, userAgent: req.headers.get('user-agent') || 'unknown' }
}

/**
 * 管理后台写操作自动埋点（由 withApi.admin / withApi.systemAdmin 调用）。
 * 不 await：审计写入不能让管理接口多等一次 DB。
 */
export function auditAdminWrite(req: NextRequest, user: { id: string }, status: number): void {
  const { ip, userAgent } = extractAuditContext(req)
  const method = req.method.toUpperCase()
  const path = req.nextUrl?.pathname || ''
  void writeAuditLog({
    action: `ADMIN_${method}`,
    resource: path,
    userId: user.id,
    ip,
    userAgent,
    details: { status },
  })
}
