/**
 * lib/migrations/2026-12-05-user-solved-backfill.ts
 * 回填 UserSolved（用户首次 AC 的唯一事实）并重算 User.solvedCount。
 *
 * 背景：把「首次 AC」从「$inc + 查是否还有别的 AC」两步改成唯一索引原子插入后，
 * 历史数据里没有 UserSolved 记录。若不回填：
 *   - 老用户重复提交 AC 会被当成「首次」→ solvedCount +1（虚高，重复计数）；
 *   - 排行榜的解题数保持不变（仍是旧值），但新老数据口径不一致。
 *
 * 做法（幂等）：
 *   1) 聚合所有 AC 提交，按 (userId, problemId) 去重，取最早 submittedAt；
 *   2) 用 `$setOnInsert` 批量 upsert 进 UserSolved（重复执行不会覆盖首次时间）；
 *   3) 用 UserSolved 的计数重算 User.solvedCount，只更新不一致的用户。
 */
import type { AnyBulkWriteOperation, Db, ObjectId } from 'mongodb'
import type { Migration, MigrationContext } from './types'

const BATCH = 1000

interface PairRow {
  _id: { userId: unknown; problemId: unknown }
  firstAt: Date
}

/**
 * 把所有 AC 提交收敛成 (userId, problemId) 唯一对。
 * 用游标流式读取，避免一次把几十万条 AC 提交读进内存。
 */
async function collectSolvedPairs(
  db: Db,
  dryRun: boolean,
  log: MigrationContext['log']
): Promise<{
  collected: number
  inserted: number
}> {
  const cursor = db.collection('Submission').aggregate<PairRow>(
    [
      { $match: { status: 'AC' } },
      {
        $group: {
          _id: { userId: '$userId', problemId: '$problemId' },
          firstAt: { $min: '$submittedAt' },
        },
      },
    ],
    { allowDiskUse: true }
  )

  let batch: PairRow[] = []
  let collected = 0
  let inserted = 0

  const flush = async () => {
    if (batch.length === 0) return
    if (dryRun) {
      inserted += batch.length
      batch = []
      return
    }
    const ops = batch.map((row) => ({
      updateOne: {
        filter: { userId: row._id.userId, problemId: row._id.problemId },
        update: {
          $setOnInsert: {
            userId: row._id.userId,
            problemId: row._id.problemId,
            firstAcceptedAt: row.firstAt || new Date(),
          },
        },
        upsert: true,
      },
    }))
    const res = await db.collection('UserSolved').bulkWrite(ops, { ordered: false })
    inserted += res.upsertedCount
    batch = []
  }

  for await (const row of cursor) {
    collected++
    batch.push(row)
    if (batch.length >= BATCH) await flush()
  }
  await flush()
  log(`收敛出 ${collected} 个 (用户, 题目) 去重对，新增 ${inserted} 条 UserSolved`, { dryRun })
  return { collected, inserted }
}

/** 用 UserSolved 的计数重算 User.solvedCount（只改不一致的） */
async function recountSolvedCount(
  db: Db,
  dryRun: boolean,
  log: MigrationContext['log']
): Promise<number> {
  const counts = await db
    .collection('UserSolved')
    .aggregate<{ _id: unknown; n: number }>([{ $group: { _id: '$userId', n: { $sum: 1 } } }], {
      allowDiskUse: true,
    })
    .toArray()
  const expected = new Map<string, number>()
  for (const row of counts) expected.set(String(row._id), row.n)

  const users = await db
    .collection<{ _id: ObjectId; solvedCount?: number }>('User')
    .find({}, { projection: { _id: 1, solvedCount: 1 } })
    .toArray()

  const ops: AnyBulkWriteOperation<{ _id: ObjectId; solvedCount?: number }>[] = []
  for (const u of users) {
    const want = expected.get(String(u._id)) ?? 0
    const have = typeof u.solvedCount === 'number' ? u.solvedCount : 0
    if (have !== want) {
      ops.push({ updateOne: { filter: { _id: u._id }, update: { $set: { solvedCount: want } } } })
    }
  }

  log(`${users.length} 个用户中，solvedCount 与 UserSolved 不一致的有 ${ops.length} 个`, { dryRun })
  if (!dryRun && ops.length > 0) {
    const userColl = db.collection<{ _id: ObjectId; solvedCount?: number }>('User')
    for (let i = 0; i < ops.length; i += BATCH) {
      await userColl.bulkWrite(ops.slice(i, i + BATCH), { ordered: false })
    }
  }
  return ops.length
}

export const migration: Migration = {
  id: '2026-12-05-user-solved-backfill',
  description: '回填 UserSolved（首次 AC 唯一事实）并重算 User.solvedCount',
  async up(ctx) {
    const { db, dryRun, log } = ctx
    const { inserted } = await collectSolvedPairs(db, dryRun, log)
    if (dryRun) {
      // dry-run 时 UserSolved 还是空的，此时重算 solvedCount 只能得到「全部应为 0」这种误导性结论。
      // 实际执行会在插入后按 UserSolved 精确重算，这里只说明预期。
      log('dry-run 跳过 solvedCount 重算（实际执行时按落库后的 UserSolved 精确重算）')
      return { changed: inserted, summary: `预计新增 ${inserted} 条 UserSolved` }
    }
    const fixed = await recountSolvedCount(db, false, log)
    return {
      changed: inserted + fixed,
      summary: `UserSolved +${inserted}，solvedCount 修正 ${fixed} 个用户`,
    }
  },
}
