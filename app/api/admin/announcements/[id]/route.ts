/**
 * /api/admin/announcements/[id] — 仅 SYSTEM_ADMIN
 */
import { withApi, ok, readJson, throw400, throw404 } from '@/lib/api/withApi'
import { isObjectId } from '@/lib/api/validation'
import { deleteAnnouncement, updateAnnouncement } from '@/lib/announcement/service'
import { announcementUpdateSchema, type AnnouncementUpdateBody } from '@/lib/schemas/announcement'
import { prisma } from '@/lib/prisma'

export const PATCH = withApi.systemAdmin(async (req, ctx) => {
  const { id: resolved } = ctx.params
  if (!isObjectId(resolved)) throw400('INVALID_ID', '无效的公告 ID')

  const existing = await prisma.systemAnnouncement.findUnique({ where: { id: resolved } })
  if (!existing) throw404('公告不存在')

  // schema 已做 trim、长度与时间格式校验
  const body = await readJson<AnnouncementUpdateBody>(req, announcementUpdateSchema)

  const updated = await updateAnnouncement(resolved, {
    title: body.title,
    content: body.content,
    isPinned: body.isPinned,
    isPublished: body.isPublished,
    publishedAt:
      body.publishedAt === undefined
        ? undefined
        : body.publishedAt
          ? new Date(body.publishedAt)
          : null,
    expiresAt:
      body.expiresAt === undefined ? undefined : body.expiresAt ? new Date(body.expiresAt) : null,
  })

  return ok({ id: updated?.id })
})

export const DELETE = withApi.systemAdmin(async (_req, ctx) => {
  const { id: resolved } = ctx.params
  if (!isObjectId(resolved)) throw400('INVALID_ID', '无效的公告 ID')

  const existing = await prisma.systemAnnouncement.findUnique({ where: { id: resolved } })
  if (!existing) throw404('公告不存在')

  await deleteAnnouncement(resolved)
  return ok({ id: resolved })
})
