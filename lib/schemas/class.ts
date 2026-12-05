/**
 * lib/schemas/class.ts
 * 班级相关写接口的请求体 schema。
 *
 * 这些字段此前只有「手写 if」校验：`body.title.length > 200` 在 title 是数字时
 * 得到 undefined 直接放行，随后进入 service 层才炸。统一用 zod 收敛类型与长度，
 * 好处是错误信息明确（400 + 字段名），也不会再透传到 Prisma 变成 500。
 */
import { z } from 'zod'

const objectIdSchema = z.string().regex(/^[0-9a-fA-F]{24}$/, 'ID 必须是 ObjectId')

/** POST /api/classes/[id]/notes */
export const classNoteCreateSchema = z.object({
  title: z.string().trim().min(1, '笔记标题不能为空').max(200, '笔记标题不能超过 200 字'),
  content: z.string().min(1, '笔记内容不能为空').max(50_000, '笔记内容不能超过 50000 字'),
  category: z.string().trim().max(50, '分类名过长').optional(),
  tags: z.array(z.string().trim().max(50)).max(20, '标签最多 20 个').optional(),
})

export type ClassNoteCreateInput = z.infer<typeof classNoteCreateSchema>

/** POST /api/classes/[id]/requests（申请加入班级） */
export const classJoinRequestSchema = z.object({
  message: z.string().trim().max(500, '申请说明最多 500 字').optional(),
})

export type ClassJoinRequestInput = z.infer<typeof classJoinRequestSchema>

/** 班级更新（PATCH /api/classes/[id]）：字符串长度与类型收敛 */
export const classUpdateSchema = z.object({
  name: z.string().trim().min(1).max(100, '班级名称不能超过 100 字').optional(),
  description: z.string().max(2000, '班级简介不能超过 2000 字').nullable().optional(),
  announcement: z.string().max(10_000, '班级公告不能超过 10000 字').nullable().optional(),
  avatar: z.string().max(500).nullable().optional(),
  isPublic: z.boolean().optional(),
  maxMembers: z.number().int().min(1).max(10_000).optional(),
})

export type ClassUpdateInputBody = z.infer<typeof classUpdateSchema>

export { objectIdSchema }
