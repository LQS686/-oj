/**
 * lib/user/solved-registry.ts
 * 「用户首次 AC」的唯一事实来源（UserSolved 集合）。
 *
 * 背景（审查报告 P0-5）：
 *   原来的实现在 lib/judge/worker.ts 里是两步：
 *     1) incrementProblemAcceptedCount(problemId)
 *     2) isFirstAccepted(problemId, userId, submissionId)  // 查是否还有别的 AC
 *   两条 AC 并发时，双方都可能查到对方 → 都返回「不是首次」→ **两人都不 +1**；
 *   若进程崩在 1) 与 2) 之间，题目 AC 数已加、用户解题数没加。
 *
 * 现在：以 `UserSolved` 的 `@@unique([userId, problemId])` 为准。
 *   插入成功 → 首次 AC → solvedCount +1（可重试，失败由对账脚本修正）
 *   11000 冲突 → 已通过，不计数
 *
 * 幂等性：重复插入同一对只会得到 E11000，不会多计数。
 */
import 'server-only'
import { ObjectId } from 'mongodb'
import { getMongoClient } from '@/lib/mongodb-direct'
import { prisma } from '@/lib/prisma'
import { logger } from '@/lib/logger'

export interface MarkUserSolvedInput {
  userId: string
  problemId: string
  submissionId?: string | null
}

function isDuplicateKeyError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as { code?: number; message?: string }
  return e.code === 11000 || /E11000|duplicate key/i.test(e.message || '')
}

/**
 * 记录「用户首次通过某题」。
 * @returns true 表示这是首次 AC（计数器已 +1）；false 表示已通过过（无副作用）
 */
export async function markUserSolved(input: MarkUserSolvedInput): Promise<boolean> {
  const client = await getMongoClient()
  const db = client.db()

  try {
    await db.collection('UserSolved').insertOne({
      userId: new ObjectId(input.userId),
      problemId: new ObjectId(input.problemId),
      ...(input.submissionId ? { submissionId: new ObjectId(input.submissionId) } : {}),
      firstAcceptedAt: new Date(),
    })
  } catch (err) {
    if (isDuplicateKeyError(err)) return false
    throw err
  }

  // 唯一事实已落库；计数器作为派生值单独递增。
  // 这里失败不回滚 UserSolved：宁可少计（可被对账脚本修正），也不能因为计数失败而允许重复计数。
  try {
    await prisma.user.update({
      where: { id: input.userId },
      data: { solvedCount: { increment: 1 } },
    })
  } catch (err) {
    logger.error('UserSolved 已写入但 solvedCount 递增失败（请跑对账脚本修正）', err, {
      userId: input.userId,
      problemId: input.problemId,
    })
  }
  return true
}

/**
 * 撤销「用户通过某题」记录（重测回滚用）。
 * @returns true 表示确实删除了记录（solvedCount 已 -1）
 */
export async function unmarkUserSolved(userId: string, problemId: string): Promise<boolean> {
  const client = await getMongoClient()
  const db = client.db()
  const res = await db
    .collection('UserSolved')
    .deleteOne({ userId: new ObjectId(userId), problemId: new ObjectId(problemId) })
  if (res.deletedCount === 0) return false

  try {
    await prisma.user.updateMany({
      where: { id: userId, solvedCount: { gt: 0 } },
      data: { solvedCount: { decrement: 1 } },
    })
  } catch (err) {
    logger.error('UserSolved 已删除但 solvedCount 递减失败（请跑对账脚本修正）', err, {
      userId,
      problemId,
    })
  }
  return true
}

/** 某用户通过的去重题目数（对账用） */
export async function countUserSolved(userId: string): Promise<number> {
  const client = await getMongoClient()
  return client
    .db()
    .collection('UserSolved')
    .countDocuments({ userId: new ObjectId(userId) })
}
