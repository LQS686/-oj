/**
 * /api/trainings/[id] - 训练计划详情
 */
import {
  withApi,
  ok,
  readJson,
  throw400,
  throw403,
  ApiError,
  resolveViewerFromRequest,
} from '@/lib/api/withApi'
import {
  getTrainingWithProblemStatuses,
  updateTrainingAndProblems,
  deleteTraining,
  incrementViewCount,
} from '@/lib/training/service'
import { canViewTraining, loadTrainingAccess } from '@/lib/training/access'
import { isObjectId } from '@/lib/api/validation'
import { trainingUpdateSchema, type TrainingUpdateBody } from '@/lib/schemas/training'
import { prisma } from '@/lib/prisma'
import { canAccessAdmin, canManageContent } from '@/lib/permissions'

export const GET = withApi.public(async (req, ctx) => {
  const { id } = ctx.params
  if (!isObjectId(id)) throw400('INVALID_ID', '无效的训练计划ID')

  const viewer = await resolveViewerFromRequest(req)
  const userId = viewer?.user.id ?? null

  const access = await loadTrainingAccess(id)
  if (!access || !(await canViewTraining(access, userId))) {
    throw new ApiError('NOT_FOUND', '训练计划不存在', 404)
  }

  const result = await getTrainingWithProblemStatuses(id, userId)
  if (!result) throw new ApiError('NOT_FOUND', '训练计划不存在', 404)

  void incrementViewCount(id)
  return ok(result)
})

export const PUT = withApi.auth(async (req, ctx, { user }) => {
  const { id } = ctx.params
  if (!isObjectId(id)) throw400('INVALID_ID', '无效的训练计划ID')

  const found = await prisma.training.findUnique({
    where: { id },
    select: { authorId: true },
  })
  if (!found) throw new ApiError('NOT_FOUND', '训练计划不存在', 404)

  const u = await prisma.user.findUnique({ where: { id: user.id }, select: { role: true } })
  const canEdit = canManageContent(user) && (canAccessAdmin(u) || found.authorId === user.id)

  if (!canEdit) {
    throw403('无权限编辑训练计划')
  }

  // schema 校验：类型/长度/枚举在入口收敛，非法输入 400 而不是穿透到 Prisma 变 500
  const body = await readJson<TrainingUpdateBody>(req, trainingUpdateSchema)

  if (!canAccessAdmin(user)) {
    delete body.categoryType
    delete body.isRecommended
    delete body.status
    delete body.isPublic
  }

  const updated = await updateTrainingAndProblems(id, body)
  return ok(updated)
})

export const DELETE = withApi.auth(async (_req, ctx, { user }) => {
  const { id } = ctx.params
  if (!isObjectId(id)) throw400('INVALID_ID', '无效的训练计划ID')

  const found = await prisma.training.findUnique({
    where: { id },
    select: { authorId: true },
  })
  if (!found) throw new ApiError('NOT_FOUND', '训练计划不存在', 404)

  const u = await prisma.user.findUnique({ where: { id: user.id }, select: { role: true } })
  const canDelete = canManageContent(user) && (canAccessAdmin(u) || found.authorId === user.id)

  if (!canDelete) {
    throw403('无权限删除训练计划')
  }
  await deleteTraining(id)
  return ok({ id })
})
