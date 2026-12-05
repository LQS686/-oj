/**
 * /api/admin/announcements — 系统公告管理（仅 SYSTEM_ADMIN）
 */
import { withApi, ok, readJson } from '@/lib/api/withApi'
import { createAnnouncement, listAllAnnouncementsForAdmin } from '@/lib/announcement/service'
import { announcementCreateSchema, type AnnouncementCreateBody } from '@/lib/schemas/announcement'

export const GET = withApi.systemAdmin(async () => {
  const items = await listAllAnnouncementsForAdmin()
  return ok({ items })
})

export const POST = withApi.systemAdmin(async (req, _ctx, { user }) => {
  // schema 已在入口 trim + 长度/时间格式校验，非法输入直接 400
  const body = await readJson<AnnouncementCreateBody>(req, announcementCreateSchema)

  const created = await createAnnouncement({
    title: body.title,
    content: body.content,
    isPinned: body.isPinned,
    isPublished: body.isPublished,
    publishedAt: body.publishedAt ? new Date(body.publishedAt) : null,
    expiresAt: body.expiresAt ? new Date(body.expiresAt) : null,
    authorId: user.id,
  })

  return ok({ id: created.id }, { status: 201 })
})
