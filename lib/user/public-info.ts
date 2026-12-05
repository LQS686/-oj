/**
 * lib/user/public-info.ts
 * 公开信息、完整统计、当前用户档案、密码修改、偏好设置
 */
import { prisma } from '@/lib/prisma'
import { getMongoClient } from '@/lib/mongodb-direct'
import type bcrypt from 'bcryptjs'
import { AppError } from '@/lib/errors'
import { validatePassword } from '@/lib/api/validation'
import { clearUserCache } from './profile'
import { getSolvedProblemCount } from './solved-count'
import { isBuiltinAvatar } from './avatar-config'
import { isCosAvatarUrl } from '@/lib/storage/cos-url'
import { isNonFinalSubmissionStatus } from '@/lib/constants/submission-status'

/* ============================================================================
 * 业务封装：原 /api/users/* 路由中的复杂逻辑
 * ========================================================================== */

/**
 * 获取用户公开资料（含发帖/题目/AC 提交数）
 */
export async function getUserPublicInfo(userId: string) {
  const [user, acceptedSubmissionsCount, solvedProblems] = await Promise.all([
    prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        username: true,
        nickname: true,
        avatar: true,
        bio: true,
        rank: true,
        color: true,
        role: true,
        createdAt: true,
        _count: {
          select: {
            submissions: true,
            problems: { where: { isPublic: true } },
            solutions: true,
          },
        },
      },
    }),
    prisma.submission.count({ where: { userId, status: 'AC' } }),
    getSolvedProblemCount(userId),
  ])
  if (!user) return null
  const { sanitizeAvatarUrl } = await import('@/lib/user/avatar-url')
  return {
    ...user,
    avatar: sanitizeAvatarUrl(user.avatar),
    // 解题数以 getSolvedProblemCount 为准（AC 去重题数），覆盖原始计数列，
    // 避免漂移；也绝不能拿 acceptedSubmissions（AC 提交条数）冒充解题数。
    solvedCount: solvedProblems,
    acceptedSubmissions: acceptedSubmissionsCount,
  }
}

/**
 * 获取用户统计（提交/题目/语言/热力图/社区/竞赛/难度分布）
 *
 * viewerId：当前访问者（可空）。公开访问他人主页时，recentSubmissions 仅返回
 * 公开题目的提交并隐藏进行中竞赛（封榜）的提交，避免泄露私有题标题与实时判题结果；
 * 访问自己主页（viewerId === userId）时不做过滤。
 */
export async function getUserFullStats(userId: string, viewerId?: string | null) {
  const isSelf = !!viewerId && viewerId === userId
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      username: true,
      nickname: true,
      avatar: true,
      rank: true,
      color: true,
      bio: true,
      createdAt: true,
    },
  })
  if (!user) return null

  const { sanitizeAvatarUrl } = await import('@/lib/user/avatar-url')
  const safeUser = { ...user, avatar: sanitizeAvatarUrl(user.avatar) }

  const [
    totalSubmissions,
    statusGroups,
    languageGroups,
    acProblemIds,
    attemptedProblemIds,
    recentSubmissions,
    difficultyGroups,
    createdProblems,
    solutionsCount,
    contestsCount,
  ] = await Promise.all([
    prisma.submission.count({ where: { userId } }),
    prisma.submission.groupBy({
      by: ['status'],
      where: { userId },
      _count: { id: true },
    }),
    prisma.submission.groupBy({
      by: ['language'],
      where: { userId },
      _count: { id: true },
    }),
    prisma.submission.findMany({
      where: { userId, status: 'AC' },
      select: { problemId: true, submittedAt: true },
      // C-P2-8：限制 AC 提交拉取量，避免全量历史提交占用内存（对极大量 AC 用户统计略有截断，可接受）
      take: 2000,
    }),
    prisma.submission.findMany({
      where: { userId },
      select: { problemId: true },
      distinct: ['problemId'],
    }),
    prisma.submission.findMany({
      // Prisma 的 MongoDB 连接器不支持 relation filter（where: { problem: { is: {...} } }），
      // 这里先取「最近若干条」，随后在内存中按题目的 isPublic 过滤（见下方 recentSubmissions 注释）。
      // 多取一些是为了过滤后仍能凑满 10 条。
      where: { userId },
      select: {
        id: true,
        status: true,
        language: true,
        problemId: true,
        submittedAt: true,
        contestId: true,
        problem: {
          select: { title: true, difficulty: true, problemNumber: true },
        },
      },
      orderBy: { submittedAt: 'desc' },
      take: isSelf ? 10 : 50,
    }),
    prisma.submission.findMany({
      where: {
        userId,
        status: 'AC',
      },
      select: {
        problemId: true,
        submittedAt: true,
        problem: { select: { difficulty: true } },
      },
      // C-P2-8：限制难度分布 AC 拉取量，避免全量历史提交占用内存
      take: 2000,
    }),
    prisma.problem.count({ where: { authorId: userId } }),
    prisma.solution.count({ where: { authorId: userId } }),
    prisma.contestParticipant.count({ where: { userId } }),
  ])

  // 非本人主页只展示「公开题目」上的最近提交。
  // 原实现把 isPublic 写在 relation filter 里，Mongo 连接器不支持；
  // 这里改成一次批量查题目可见性再内存过滤（最多 50 个 id，代价可忽略）。
  if (!isSelf && recentSubmissions.length > 0) {
    const problemIds = [...new Set(recentSubmissions.map((s) => s.problemId))]
    const publicProblems = await prisma.problem.findMany({
      where: { id: { in: problemIds }, isPublic: true },
      select: { id: true },
    })
    const publicSet = new Set(publicProblems.map((p) => p.id))
    for (let i = recentSubmissions.length - 1; i >= 0; i--) {
      if (!publicSet.has(recentSubmissions[i].problemId)) recentSubmissions.splice(i, 1)
    }
    if (recentSubmissions.length > 10) recentSubmissions.splice(10)
  }

  // Build status counts from groupBy
  const statusCount: Record<string, number> = {}
  statusGroups.forEach((g) => {
    statusCount[g.status] = g._count.id
  })

  // Build language counts from groupBy
  const languageCount: Record<string, number> = {}
  languageGroups.forEach((g) => {
    languageCount[g.language] = g._count.id
  })

  // AC unique problems (deduplicated)
  const acProblemsMap = new Map<string, boolean>()
  acProblemIds.forEach((s) => {
    acProblemsMap.set(s.problemId, true)
  })

  // Difficulty distribution from AC submissions
  const solvedDifficultyMap = new Map<string, string | null>()
  difficultyGroups.forEach((sub) => {
    if (!solvedDifficultyMap.has(sub.problemId)) {
      solvedDifficultyMap.set(sub.problemId, sub.problem?.difficulty || null)
    }
  })
  const difficultyCount: Record<string, number> = {}
  solvedDifficultyMap.forEach((difficulty) => {
    if (difficulty) {
      difficultyCount[difficulty] = (difficultyCount[difficulty] || 0) + 1
    }
  })
  const difficultyDistribution = Object.entries(difficultyCount)
    .map(([difficulty, count]) => ({ difficulty, count }))
    .sort((a, b) => b.count - a.count)

  // Heatmap from AC submissions
  const sevenDaysAgo = new Date()
  sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7)
  const oneYearAgo = new Date()
  oneYearAgo.setFullYear(oneYearAgo.getFullYear() - 1)

  const uniqueAcByProblem = new Map<string, Date>()
  acProblemIds.forEach((sub) => {
    if (!uniqueAcByProblem.has(sub.problemId)) {
      uniqueAcByProblem.set(sub.problemId, sub.submittedAt)
    }
  })

  const buildHeatmap = (entries: Map<string, Date>) =>
    Array.from(entries.values()).reduce((acc: Record<string, number>, date: Date) => {
      const d = new Date(date)
      const dateKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
      acc[dateKey] = (acc[dateKey] || 0) + 1
      return acc
    }, {})

  const lastWeekEntries = new Map<string, Date>()
  const yearEntries = new Map<string, Date>()
  uniqueAcByProblem.forEach((date, problemId) => {
    if (new Date(date) >= sevenDaysAgo) lastWeekEntries.set(problemId, date)
    if (new Date(date) >= oneYearAgo) yearEntries.set(problemId, date)
  })

  const heatmapData = buildHeatmap(lastWeekEntries)
  const yearHeatmap = buildHeatmap(yearEntries)

  // Recent submissions：公开访问他人主页时隐藏进行中竞赛（封榜）的提交，
  // 避免通过轮询他人主页获得实时判题结果（竞赛神谕）/ 泄露封榜期数据。
  let visibleRecentSubmissions = recentSubmissions
  if (!isSelf) {
    const contestIds = Array.from(
      new Set(recentSubmissions.map((s) => s.contestId).filter((v): v is string => !!v))
    )
    if (contestIds.length > 0) {
      const { isContestSealed } = await import('@/lib/contest/rankings')
      const contests = await prisma.contest.findMany({
        where: { id: { in: contestIds } },
        select: { id: true, sealRankTime: true, sealUnlocked: true },
      })
      const sealedIds = new Set(contests.filter((c) => isContestSealed(c)).map((c) => c.id))
      visibleRecentSubmissions = recentSubmissions.filter(
        (s) => !s.contestId || !sealedIds.has(s.contestId)
      )
    }
  }

  const formattedRecent = visibleRecentSubmissions.map((sub) => ({
    id: sub.id,
    problemId: sub.problem?.problemNumber || sub.problemId,
    realProblemId: sub.problemId,
    problemTitle: sub.problem?.title || '未知题目',
    status: sub.status,
    language: sub.language,
    time: new Date(sub.submittedAt).toLocaleString('zh-CN'),
    submittedAt: sub.submittedAt,
  }))

  return {
    user: safeUser,
    submissions: {
      total: totalSubmissions,
      accepted: statusCount['AC'] || 0,
      wrongAnswer: statusCount['WA'] || 0,
      timeLimitExceeded: statusCount['TLE'] || 0,
      memoryLimitExceeded: statusCount['MLE'] || 0,
      runtimeError: statusCount['RE'] || 0,
      compileError: statusCount['CE'] || 0,
      pending: Object.entries(statusCount).reduce(
        (sum, [status, n]) => (isNonFinalSubmissionStatus(status) ? sum + n : sum),
        0
      ),
      statusCount,
    },
    problems: {
      solved: acProblemsMap.size,
      attempted: attemptedProblemIds.length,
      created: createdProblems,
    },
    languages: languageCount,
    community: { solutions: solutionsCount },
    contests: { participated: contestsCount },
    activity: {
      lastWeek: heatmapData,
      lastYear: yearHeatmap,
      totalDays: Object.keys(yearHeatmap).length,
    },
    recentSubmissions: formattedRecent,
    difficultyDistribution,
  }
}

/**
 * 获取当前登录用户的完整资料
 */
export async function getCurrentUserProfile(userId: string) {
  const row = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      username: true,
      email: true,
      nickname: true,
      avatar: true,
      bio: true,
      rank: true,
      color: true,
      role: true,
      isBanned: true,
      createdAt: true,
      updatedAt: true,
      _count: {
        select: {
          submissions: true,
          problems: true,
          solutions: true,
        },
      },
    },
  })
  if (!row) return null
  const { sanitizeAvatarUrl } = await import('@/lib/user/avatar-url')
  return { ...row, avatar: sanitizeAvatarUrl(row.avatar) }
}

/**
 * 校验并更新当前用户昵称/简介/头像
 */
export async function updateCurrentUserBasic(
  userId: string,
  data: { nickname?: string; bio?: string; avatar?: string }
) {
  if (data.nickname !== undefined && (data.nickname.length < 1 || data.nickname.length > 50)) {
    throw AppError.badRequest('INVALID_NICKNAME', '昵称长度应在1-50个字符之间')
  }
  if (data.bio !== undefined && data.bio.length > 500) {
    throw AppError.badRequest('INVALID_BIO', '个人简介不能超过500个字符')
  }
  if (data.avatar !== undefined) {
    // 仅允许本站头像路径（已上传头像 / 内置头像），禁止任意外链钓鱼
    const ok =
      data.avatar === '' ||
      data.avatar.startsWith('/uploads/avatars/') ||
      isCosAvatarUrl(data.avatar) ||
      isBuiltinAvatar(data.avatar)
    if (!ok) {
      throw AppError.badRequest('INVALID_AVATAR', '头像地址不合法')
    }
  }

  const result = await prisma.user.update({
    where: { id: userId },
    data: {
      ...(data.nickname !== undefined && { nickname: data.nickname }),
      ...(data.bio !== undefined && { bio: data.bio }),
      ...(data.avatar !== undefined && { avatar: data.avatar }),
    },
    select: {
      id: true,
      username: true,
      email: true,
      nickname: true,
      avatar: true,
      bio: true,
      rank: true,
      color: true,
      role: true,
      updatedAt: true,
    },
  })
  clearUserCache(userId)
  return result
}

/**
 * 验证 + 修改当前用户密码
 */
export async function changeCurrentUserPassword(
  userId: string,
  currentPassword: string,
  newPassword: string,
  bcryptModule: typeof bcrypt
) {
  if (!currentPassword || !newPassword) {
    throw AppError.badRequest('MISSING_FIELDS', '请提供当前密码和新密码')
  }
  // 与登录/注册的 trimAll 语义一致：密码首尾空白会存进哈希，
  // 不 trim 会导致「改密后含空格密码永远无法登录」
  const trimmedCurrent = currentPassword.trim()
  const trimmedNew = newPassword.trim()
  if (!trimmedCurrent || !trimmedNew) {
    throw AppError.badRequest('MISSING_FIELDS', '请提供当前密码和新密码')
  }
  // 与注册/重置密码策略一致：复用 validatePassword（≥8、≤128、含字母+数字、非常见弱密码）
  const passwordValidation = validatePassword(trimmedNew)
  if (!passwordValidation.valid) {
    throw AppError.badRequest('WEAK_PASSWORD', passwordValidation.errors.join('；'))
  }

  const userRecord = await prisma.user.findUnique({
    where: { id: userId },
    select: { password: true },
  })
  if (!userRecord) {
    throw AppError.notFound('用户不存在')
  }
  const isPasswordValid = await bcryptModule.compare(trimmedCurrent, userRecord.password)
  if (!isPasswordValid) {
    throw AppError.badRequest('WRONG_PASSWORD', '当前密码错误')
  }
  const hashedPassword = await bcryptModule.hash(trimmedNew, 12)
  // 统一走 Prisma：改密与登录共用同一数据源；递增 tokenVersion 使旧 Token 失效
  await prisma.user.update({
    where: { id: userId },
    data: {
      password: hashedPassword,
      tokenVersion: { increment: 1 },
    },
  })
  clearUserCache(userId)
}

/**
 * 读取用户偏好（UserPreferences 集合），仅返回白名单内合法字段
 */
export async function getUserPreferencesCollection(userId: string) {
  const client = await getMongoClient()
  const db = client.db()
  const doc = await db.collection('UserPreferences').findOne({ userId })
  return sanitizePreferences((doc?.preferences as Record<string, unknown>) || {})
}

/**
 * 偏好白名单 + 字段校验（仅当前产品字段；不做历史别名映射）
 */
const ALLOWED_PREFERENCE_KEYS = [
  'theme',
  'language',
  'fontSize',
  'editorTheme',
  'autoSave',
  'tabSize',
  'keyboardShortcuts',
  'notifications',
  'defaultTab',
  /** 做题页默认编程语言：cpp / c / python */
  'defaultCodeLanguage',
]
const ALLOWED_THEMES = ['light', 'dark', 'system']
const ALLOWED_LANGUAGES = ['zh-CN', 'en-US']
const ALLOWED_FONT_SIZES = [12, 13, 14, 15, 16, 17, 18, 20, 22, 24]
const ALLOWED_EDITOR_THEMES = ['vs-dark', 'vs-light', 'hc-black']
const ALLOWED_TAB_SIZES = [2, 4, 8]
const ALLOWED_CODE_LANGUAGES = ['cpp', 'c', 'python']

function validatePreferenceValue(key: string, value: unknown): boolean {
  switch (key) {
    case 'theme':
      return typeof value === 'string' && ALLOWED_THEMES.includes(value)
    case 'language':
      return typeof value === 'string' && ALLOWED_LANGUAGES.includes(value)
    case 'fontSize':
      return typeof value === 'number' && ALLOWED_FONT_SIZES.includes(value)
    case 'editorTheme':
      return typeof value === 'string' && ALLOWED_EDITOR_THEMES.includes(value)
    case 'autoSave':
      return typeof value === 'boolean'
    case 'tabSize':
      return typeof value === 'number' && ALLOWED_TAB_SIZES.includes(value)
    case 'keyboardShortcuts':
      return typeof value === 'object' && value !== null && !Array.isArray(value)
    case 'notifications':
      return typeof value === 'object' && value !== null && !Array.isArray(value)
    case 'defaultTab':
      return typeof value === 'string' && value.length <= 50
    case 'defaultCodeLanguage':
      return typeof value === 'string' && ALLOWED_CODE_LANGUAGES.includes(value)
    default:
      return false
  }
}

/** 去掉未知/非法字段，保证读出即干净 */
function sanitizePreferences(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of ALLOWED_PREFERENCE_KEYS) {
    if (!(key in raw)) continue
    if (!validatePreferenceValue(key, raw[key])) continue
    out[key] = raw[key]
  }
  return out
}

/**
 * 合并并更新用户偏好
 */
export async function updateUserPreferencesCollection(
  userId: string,
  body: Record<string, unknown>
) {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw AppError.badRequest('INVALID_DATA', '无效的偏好设置数据')
  }
  const client = await getMongoClient()
  const db = client.db()
  const existing = await db.collection('UserPreferences').findOne({ userId })
  const existingPrefs = sanitizePreferences(
    (existing?.preferences as Record<string, unknown>) || {}
  )
  const updatedPrefs: Record<string, unknown> = { ...existingPrefs }
  for (const key of Object.keys(body)) {
    if (!ALLOWED_PREFERENCE_KEYS.includes(key)) continue
    if (!validatePreferenceValue(key, body[key])) {
      throw AppError.badRequest('INVALID_PREFERENCE', `无效的偏好设置值: ${key}`)
    }
    updatedPrefs[key] = body[key]
  }
  await db
    .collection('UserPreferences')
    .updateOne(
      { userId },
      { $set: { preferences: updatedPrefs, updatedAt: new Date() } },
      { upsert: true }
    )
  return updatedPrefs
}
