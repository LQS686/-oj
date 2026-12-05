/**
 * lib/schemas/announcement.ts
 * 系统公告写接口的请求体 schema。
 *
 * 原实现用 `body.title?.trim()` 做校验：可选链只挡 null/undefined，
 * 传 `{"title": 123}` 会变成 `undefined()` 直接抛 TypeError。
 * 另外 publishedAt/expiresAt 只做 `new Date(x)`，非法字符串会得到 Invalid Date
 * 并被 Prisma 拒绝（500）。这里在入口统一收敛。
 */
import { z } from 'zod'

/** 可被 Date.parse 解析的字符串（兼容前端 datetime-local 的 `YYYY-MM-DDTHH:mm`） */
const dateLike = z.string().refine((s) => !Number.isNaN(Date.parse(s)), '不是合法的时间格式')

export const announcementCreateSchema = z.object({
  title: z.string().trim().min(1, '请填写公告标题').max(200, '公告标题不能超过 200 字'),
  content: z.string().trim().min(1, '请填写公告内容').max(50_000, '公告内容不能超过 50000 字'),
  isPinned: z.boolean().optional(),
  isPublished: z.boolean().optional(),
  publishedAt: dateLike.nullable().optional(),
  expiresAt: dateLike.nullable().optional(),
})

export const announcementUpdateSchema = announcementCreateSchema.partial()

export type AnnouncementCreateBody = z.infer<typeof announcementCreateSchema>
export type AnnouncementUpdateBody = z.infer<typeof announcementUpdateSchema>
