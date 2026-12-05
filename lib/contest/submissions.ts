/**
 * lib/contest/submissions.ts
 * 竞赛提交列表 + 代码提交入队评测
 */
import { prisma } from '@/lib/prisma'
import type { Prisma } from '@prisma/client'
import { cache } from '@/lib/cache'
import { logger } from '@/lib/logger'
import { ApiError } from '@/lib/api/errors'
import { createSubmissionDirect, incrementProblemSubmitCount } from '@/lib/mongodb-direct'
import { addJudgeJob } from '@/lib/judge/queue'
import { SubmissionStatus } from '@/lib/constants/submission-status'
import { parseComparisonMode } from '@/lib/judge/types'
import { mapTestCasesMeta, TESTCASE_META_SELECT } from '@/lib/judge/testcase-loader'
import { CacheKeys } from '@/lib/constants/cache-keys'
import { ALLOWED_LANGUAGES, MAX_CODE_LENGTH, type AllowedLanguage } from '@/lib/constants'
import { isContestSealed } from './rankings'
import { canAccessAdmin } from '@/lib/permissions'

/* ============================================================================
 * 竞赛提交列表（含 user/problem 关联）
 * ========================================================================== */

export interface ListContestSubmissionsFilter {
  page?: number
  limit?: number
  userId?: string
  problemId?: string
  /** 当前查看者（封榜裁剪 / 强制只看本人） */
  viewerUserId?: string
  viewerRole?: string
  /** 是否为竞赛作者或站点管理员（可绕过封榜） */
  viewerBypassSeal?: boolean
}

export async function listContestSubmissionsPaged(
  contestId: string,
  filter: ListContestSubmissionsFilter = {}
) {
  // 分页参数钳制：负数/0 会让 Prisma take/skip 抛错，超大 limit 会被滥用拉全量
  const page = Math.max(1, Math.floor(filter.page ?? 1))
  const limit = Math.min(100, Math.max(1, Math.floor(filter.limit ?? 20)))

  const contest = await prisma.contest.findUnique({
    where: { id: contestId },
    select: {
      sealRankTime: true,
      sealUnlocked: true,
      endTime: true,
      authorId: true,
    },
  })

  const bypassSeal =
    !!filter.viewerBypassSeal ||
    (!!filter.viewerRole && canAccessAdmin({ role: filter.viewerRole })) ||
    (!!filter.viewerUserId && filter.viewerUserId === contest?.authorId)

  const sealed = contest ? isContestSealed(contest) : false

  // 与榜单一致：排除管理员角色的旁路测试提交。
  // Prisma 的 MongoDB 连接器不支持 relation filter（where.user.role），
  // 改为先取管理员 id 再 notIn —— 管理员数量极少，且 User.role 上有索引。
  const adminIds = (
    await prisma.user.findMany({
      where: { role: { in: ['SYSTEM_ADMIN', 'ADMIN'] } },
      select: { id: true },
      take: 500,
    })
  ).map((u) => u.id)

  const where: Prisma.SubmissionWhereInput = {
    contestId,
    ...(adminIds.length > 0 ? { userId: { notIn: adminIds } } : {}),
  }
  if (filter.problemId) where.problemId = filter.problemId

  // 封榜期间普通用户：只能看自己的提交（含封榜后本人提交）；不可窥他人。
  // 未登录访客没有「自己的提交」，一律不可见——否则 where.userId 不设置会放行全部提交。
  if (sealed && !bypassSeal) {
    if (!filter.viewerUserId) {
      return {
        submissions: [],
        pagination: { page, limit, total: 0, totalPages: 0 },
      }
    }
    where.userId = filter.viewerUserId
  } else if (filter.userId) {
    where.userId = filter.userId
  }
  const [submissions, total] = await Promise.all([
    prisma.submission.findMany({
      where,
      skip: (page - 1) * limit,
      take: limit,
      orderBy: { submittedAt: 'desc' },
      // SEC-03: 使用 select 显式列出字段，排除 code 字段，避免代码泄露
      select: {
        id: true,
        problemId: true,
        userId: true,
        language: true,
        status: true,
        score: true,
        time: true,
        memory: true,
        passedTests: true,
        totalTests: true,
        message: true,
        submittedAt: true,
        user: { select: { id: true, username: true, nickname: true } },
        problem: { select: { id: true, title: true, problemNumber: true } },
      },
    }),
    prisma.submission.count({ where }),
  ])

  return {
    submissions,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },
  }
}

/* ============================================================================
 * 竞赛代码提交：入队评测（原 /api/contests/[id]/submissions POST）
 * ========================================================================== */

export interface SubmitContestCodeInput {
  contestId: string
  userId: string
  viewerRole: string
  isAdmin: boolean
  problemId: string
  code: string
  language: string
}

export async function submitContestCode(input: SubmitContestCodeInput) {
  if (!input.problemId || !input.code || !input.language) {
    throw new ApiError('MISSING_FIELDS', '缺少必需字段: problemId, code, language', 400)
  }
  // 与普通提交一致的前置校验：代码长度上限 + 语言白名单
  // （否则超大代码/非法语言会直接进入评测队列与数据库）
  if (typeof input.code !== 'string' || input.code.length > MAX_CODE_LENGTH) {
    throw new ApiError('VALIDATION', '代码长度不合法（最大 50000 字符）', 400)
  }
  if (
    typeof input.language !== 'string' ||
    !ALLOWED_LANGUAGES.includes(input.language as AllowedLanguage)
  ) {
    throw new ApiError('VALIDATION', '不支持的语言', 400)
  }
  const contest = await prisma.contest.findUnique({ where: { id: input.contestId } })
  if (!contest) {
    throw new ApiError('NOT_FOUND', '竞赛不存在', 404)
  }

  const now = new Date()
  // 管理员可以随时提交（用于测试），普通用户需在比赛期间提交
  if (!input.isAdmin) {
    if (now < contest.startTime) throw new ApiError('FORBIDDEN', '竞赛尚未开始', 403)
    if (now > contest.endTime) throw new ApiError('FORBIDDEN', '竞赛已结束', 403)

    // 验证用户是否报名
    const participant = await prisma.contestParticipant.findFirst({
      where: { contestId: input.contestId, userId: input.userId },
    })
    if (!participant) {
      throw new ApiError('FORBIDDEN', '未报名该竞赛，无法提交', 403)
    }
  } else {
    // 管理员旁路提交：写审计，便于事后追溯测试提交
    void prisma.auditLog
      .create({
        data: {
          userId: input.userId,
          action: 'ADMIN_BYPASS_SUBMIT',
          resource: `contest:${input.contestId}`,
          details: {
            problemId: input.problemId,
            language: input.language,
            outsideWindow: now < contest.startTime || now > contest.endTime,
          },
        },
      })
      .catch((err) => {
        logger.warn('管理员旁路提交审计写入失败', {
          error: err instanceof Error ? err.message : String(err),
        })
      })
  }

  // 验证题目是否属于该竞赛
  // input.problemId 可能是真实 problemId，也可能是 contestProblem 的 id 或者 orderIndex
  // 假设前端传的是真实 problemId
  const contestProblem = await prisma.contestProblem.findFirst({
    where: { contestId: input.contestId, problemId: input.problemId },
    include: { problem: { include: { testCases: { select: TESTCASE_META_SELECT } } } },
  })
  if (!contestProblem) {
    throw new ApiError('PROBLEM_NOT_IN_CONTEST', '该题目不属于当前竞赛', 400)
  }
  const problem = contestProblem.problem

  const { assertCanAccessProblem } = await import('@/lib/problem/access')
  await assertCanAccessProblem(
    {
      id: problem.id,
      authorId: problem.authorId,
      visibility: problem.visibility,
    },
    { id: input.userId, role: input.viewerRole },
    { contestId: input.contestId }
  )

  // 4. 创建提交记录
  const submission = await createSubmissionDirect({
    problemId: problem.id,
    userId: input.userId,
    contestId: input.contestId,
    language: input.language,
    code: input.code,
    status: SubmissionStatus.PENDING,
    totalTests: problem.testCases.length,
  })

  // 封榜期间不写全局 totalSubmit（解冻后重算）；非封榜照常 +1
  const sealedNow = isContestSealed(contest)
  if (!sealedNow) {
    await incrementProblemSubmitCount(problem.id)
  }

  // 5. 加入评测队列；失败时事务回滚（删除 submission + 计数减一）
  try {
    await addJudgeJob({
      submissionId: submission.id,
      problemId: problem.id,
      userId: input.userId,
      code: input.code,
      language: input.language,
      timeLimit: problem.timeLimit,
      memoryLimit: problem.memoryLimit,
      comparisonMode: parseComparisonMode(problem.comparisonMode),
      realPrecision: problem.realPrecision,
      spjCode: problem.spjCode ?? null,
      testCases: mapTestCasesMeta(problem.testCases),
    })
    logger.info(`竞赛提交 ${submission.id} 已加入评测队列`)
  } catch (queueError) {
    logger.error(
      '加入评测队列失败，回滚提交记录与计数',
      queueError instanceof Error ? queueError : new Error(String(queueError))
    )
    try {
      if (sealedNow) {
        await prisma.submission.delete({ where: { id: submission.id } })
      } else {
        await prisma.$transaction([
          prisma.submission.delete({ where: { id: submission.id } }),
          prisma.problem.update({
            where: { id: problem.id },
            data: { totalSubmit: { decrement: 1 } },
          }),
        ])
      }
    } catch (rollbackError) {
      logger.error(
        `提交回滚失败 (submissionId=${submission.id}, problemId=${problem.id})，可能存在计数不一致`,
        rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError))
      )
    }
    throw new ApiError('JUDGE_QUEUE_FAILED', '评测系统错误，请稍后重试', 503)
  }

  // 提交后失效该竞赛的排行榜缓存（不同 limit 的缓存都要清）
  cache.deleteByPrefix(CacheKeys.contest.rankPrefix(input.contestId))

  return {
    submissionId: submission.id,
    submission,
    message: '代码已提交，正在评测中...',
  }
}
