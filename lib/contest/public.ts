/**
 * lib/contest/public.ts
 * 公开比赛列表 / 详情 / 密码校验 / 权限
 */
import { prisma } from '@/lib/prisma'
import type { Prisma } from '@prisma/client'
import { cache } from '@/lib/cache'
import { CacheKeys } from '@/lib/constants/cache-keys'
import { canAccessAdmin } from '@/lib/permissions'
import { isObjectId } from '@/lib/api/validation'

/* ============================================================================
 * 列表 / 详情 / 创建 / 更新 / 删除 业务层封装
 * （与 /api/contests 与 /api/contests/[id] 等路由直接交互）
 * ========================================================================== */

export interface ListPublicContestsFilter {
  page?: number
  limit?: number
  status?: 'ongoing' | 'upcoming' | 'ended'
  keyword?: string
}

export interface ListPublicContestsResult {
  contests: Array<{
    id: string
    title: string
    description: string | null
    type: string
    startTime: Date
    endTime: Date
    /** 竞赛时长（分钟）。Prisma 查询未做 select，运行期一直存在，此前的类型漏声明了它 */
    duration: number
    isPublic: boolean
    authorId: string
    author?: { id: string; username: string; nickname: string | null } | null
    _count?: { participants: number; problems: number }
    isRegistered: boolean
  }>
  pagination: {
    page: number
    limit: number
    total: number
    totalPages: number
  }
}

export async function listPublicContests(
  filter: ListPublicContestsFilter = {},
  currentUserId?: string
): Promise<ListPublicContestsResult> {
  const page = filter.page ?? 1
  const limit = Math.min(filter.limit ?? 20, 50)
  const { status, keyword } = filter

  const where: Prisma.ContestWhereInput = { isPublic: true }
  const now = new Date()
  if (keyword) {
    where.OR = [
      { title: { contains: keyword, mode: 'insensitive' } },
      { description: { contains: keyword, mode: 'insensitive' } },
    ]
  }
  if (status === 'ongoing') {
    where.startTime = { lte: now }
    where.endTime = { gte: now }
  } else if (status === 'upcoming') {
    where.startTime = { gt: now }
  } else if (status === 'ended') {
    where.endTime = { lt: now }
  }

  const [contests, total] = await Promise.all([
    prisma.contest.findMany({
      where,
      skip: (page - 1) * limit,
      take: limit,
      orderBy: { startTime: 'desc' },
      include: {
        author: { select: { id: true, username: true, nickname: true } },
        _count: { select: { participants: true, problems: true } },
      },
    }),
    prisma.contest.count({ where }),
  ])

  let registeredSet = new Set<string>()
  if (currentUserId) {
    const ids = contests.map((c) => c.id)
    if (ids.length > 0) {
      const participations = await prisma.contestParticipant.findMany({
        where: { userId: currentUserId, contestId: { in: ids } },
        select: { contestId: true },
      })
      registeredSet = new Set(participations.map((p) => p.contestId))
    }
  }

  return {
    contests: contests.map((c) => {
      const { password, ...safe } = c
      return {
        ...safe,
        hasPassword: !!password,
        isRegistered: registeredSet.has(c.id),
      }
    }),
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },
  }
}

export async function getContestDetailWithRegistration(
  contestId: string,
  viewer?: { id: string; role?: string | null } | null
) {
  // 非法 ObjectId（如 /contests/999999）直接视为不存在，
  // 否则 Prisma 转型错误会冒泡成 500 而不是优雅的 404
  if (!isObjectId(contestId)) return null

  const contest = await prisma.contest.findUnique({
    where: { id: contestId },
    include: {
      author: { select: { id: true, username: true, nickname: true } },
      _count: { select: { participants: true, problems: true } },
    },
  })
  if (!contest) return null

  let isRegistered = false
  if (viewer?.id) {
    const participant = await prisma.contestParticipant.findUnique({
      where: {
        contestId_userId: { contestId, userId: viewer.id },
      },
    })
    isRegistered = !!participant
  }

  // 非公开竞赛：仅作者 / 管理员 / 已报名可见（防 ID 枚举）
  if (!contest.isPublic) {
    const isAuthor = !!viewer?.id && viewer.id === contest.authorId
    const isAdmin = canAccessAdmin(viewer ?? null)
    if (!isAuthor && !isAdmin && !isRegistered) return null
  }

  // 永不向公开 API 返回 password 哈希
  const { password, ...safe } = contest
  return { ...safe, hasPassword: !!password, isRegistered }
}

export async function updateContestWithProblems(
  contestId: string,
  data: {
    title?: string
    description?: string | null
    type?: string
    startTime?: Date | null
    endTime?: Date | null
    duration?: number | null
    isPublic?: boolean
    password?: string | null
    problemIds?: string[]
    sealRankTime?: Date | null
  }
) {
  const { problemIds, ...contestData } = data

  const start = contestData.startTime ?? undefined
  const end = contestData.endTime ?? undefined
  if (start instanceof Date && end instanceof Date) {
    if (!(end.getTime() > start.getTime())) {
      const { ApiError } = await import('@/lib/api/withApi')
      throw new ApiError('INVALID_TIME', '结束时间必须晚于开始时间', 400)
    }
  }

  if (Array.isArray(problemIds) && problemIds.length > 0) {
    const found = await prisma.problem.findMany({
      where: { id: { in: problemIds } },
      select: { id: true, visibility: true },
    })
    if (found.length !== problemIds.length) {
      const { ApiError } = await import('@/lib/api/withApi')
      throw new ApiError('INVALID_PROBLEMS', '存在无效的题目 ID', 400)
    }
    const invalid = found.filter((p) => p.visibility !== 'public' && p.visibility !== 'contest')
    if (invalid.length > 0) {
      const { ApiError } = await import('@/lib/api/withApi')
      throw new ApiError('INVALID_PROBLEMS', '竞赛只能添加公开或竞赛可见题目', 400)
    }
  }

  // sealRankTime 必须落在 [startTime, endTime] 内（若三者齐全）
  if (contestData.sealRankTime instanceof Date) {
    const existing = await prisma.contest.findUnique({
      where: { id: contestId },
      select: { startTime: true, endTime: true },
    })
    const start =
      contestData.startTime instanceof Date ? contestData.startTime : existing?.startTime
    const end = contestData.endTime instanceof Date ? contestData.endTime : existing?.endTime
    const seal = contestData.sealRankTime
    if (start && end && (seal.getTime() < start.getTime() || seal.getTime() > end.getTime())) {
      const { ApiError } = await import('@/lib/api/withApi')
      throw new ApiError('INVALID_SEAL_TIME', '封榜时间必须在比赛起止时间内', 400)
    }
  }

  const updated = await prisma.$transaction(async (tx) => {
    const contest = await tx.contest.update({
      where: { id: contestId },
      data: contestData as Prisma.ContestUpdateInput,
    })

    if (Array.isArray(problemIds)) {
      await tx.contestProblem.deleteMany({ where: { contestId } })
      if (problemIds.length > 0) {
        await tx.contestProblem.createMany({
          data: problemIds.map((problemId, index) => ({
            contestId,
            problemId,
            orderIndex: index,
            score: 100,
          })),
        })
      }
    }
    return contest
  })
  cache.delete(CacheKeys.contest.byId(contestId))
  cache.deleteByPrefix(CacheKeys.contest.rankPrefix(contestId))
  const { password: _pw, ...safe } = updated
  return { ...safe, hasPassword: Boolean(_pw) }
}

/** 校验密码竞赛报名所需的密码 / 邀请码 */
export async function verifyContestPassword(
  inputPassword: string,
  storedPassword: string | null
): Promise<boolean> {
  if (!storedPassword) return false
  // bcrypt 哈希
  if (storedPassword.startsWith('$2')) {
    const bcrypt = (await import('bcryptjs')).default
    return bcrypt.compare(inputPassword, storedPassword)
  }
  // 明文（兼容）
  return inputPassword === storedPassword
}

/** 校验当前用户是否为竞赛创建者或管理员 */
export async function ensureContestManageAccess(
  contestId: string,
  userId: string,
  isAdmin: boolean
) {
  const contest = await prisma.contest.findUnique({ where: { id: contestId } })
  if (!contest) return { ok: false as const, status: 404, error: '竞赛不存在' }
  if (contest.authorId !== userId && !isAdmin) {
    return { ok: false as const, status: 403, error: '无权操作此竞赛' }
  }
  return { ok: true as const, contest }
}
