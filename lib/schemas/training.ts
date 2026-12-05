/**
 * lib/schemas/training.ts
 * 训练题单写接口的请求体 schema。
 *
 * 之前 `PUT /api/trainings/[id]` 直接 `readJson<{...}>` 后透传给 Prisma：
 * 字段类型不对（如 `title: 123`、`tags: "a"`）会一路走到 Prisma 才抛，
 * 返回 500 且污染错误率看板。这里在入口把类型/长度收敛掉，非法输入直接 400。
 *
 * 注意：用默认的 strip 语义（丢弃未知字段），与改造前的行为一致，
 * 不会因为前端多传一个字段就整个请求失败。
 */
import { z } from 'zod'

const objectIdSchema = z.string().regex(/^[0-9a-fA-F]{24}$/, 'ID 必须是 ObjectId')

/** 训练难度：与 lib/training/types.ts 的 TrainingDifficulty 对齐 */
export const TRAINING_DIFFICULTIES = ['入门', '普及', '提高', '省选', 'NOI'] as const
/** 训练状态 */
export const TRAINING_STATUSES = ['draft', 'published', 'archived'] as const
/** 训练分类 */
export const TRAINING_CATEGORY_TYPES = ['official', 'contest'] as const

export const trainingCreateSchema = z.object({
  title: z.string().trim().min(1, '标题不能为空').max(200, '标题不能超过 200 字'),
  description: z.string().max(20_000, '简介过长').optional(),
  difficulty: z.enum(TRAINING_DIFFICULTIES).nullable().optional(),
  categoryType: z.enum(TRAINING_CATEGORY_TYPES).nullable().optional(),
  isPublic: z.boolean().optional(),
  status: z.enum(TRAINING_STATUSES).optional(),
  isRecommended: z.boolean().optional(),
  categoryId: objectIdSchema.optional(),
  tags: z.array(z.string().trim().max(50)).max(20, '标签最多 20 个').optional(),
  cover: z.string().max(500).optional(),
  problemIds: z.array(objectIdSchema).max(500, '单次最多关联 500 道题').optional(),
})

export const trainingUpdateSchema = trainingCreateSchema.partial()

export type TrainingCreateBody = z.infer<typeof trainingCreateSchema>
export type TrainingUpdateBody = z.infer<typeof trainingUpdateSchema>
