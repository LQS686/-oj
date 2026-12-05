/**
 * lib/schemas/report.ts
 * 举报创建的请求体 schema。
 *
 * 为什么需要：`detail` 只被服务层按「字符串」使用（detail.length / detail.trim()），
 * 客户端传 `{"detail": 123}` 时 `123.length` 为 undefined、`123.trim()` 直接 TypeError。
 * 该 TypeError 以前会被 withApi 记为 system 错误，叠加全局熔断阈值就能把全站打成 503。
 * 入口用 schema 收敛类型，是最省事也最彻底的修法。
 */
import { z } from 'zod'
import { REPORT_REASONS, REPORT_TARGET_TYPES } from '@/lib/report/service'

export const reportCreateSchema = z
  .object({
    targetType: z.enum(REPORT_TARGET_TYPES),
    targetId: z.string().regex(/^[0-9a-fA-F]{24}$/, 'targetId 必须是 ObjectId'),
    reason: z.enum(REPORT_REASONS),
    detail: z.string().trim().max(500, '补充说明最多 500 字').optional(),
  })
  .strict()

export type ReportCreateInput = z.infer<typeof reportCreateSchema>
