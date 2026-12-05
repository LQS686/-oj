/**
 * lib/migrations/runner.ts
 * 迁移执行器：记录已执行条目（`_migrations` 集合），支持 --dry-run / --status / --only。
 *
 * 语义：
 *   - 迁移必须**幂等**（重复执行不产生副作用差异）；runner 只保证「按记录跳过已执行」，
 *     不提供回滚。
 *   - 执行成功后写入 `_migrations`：{ _id: id, appliedAt, durationMs, summary }。
 *   - 失败即中止后续迁移并返回非 0 退出码（错误信息包含原始异常）。
 */
import 'server-only'
import type { ObjectId } from 'mongodb'
import { getMongoClient } from '@/lib/mongodb-direct'
import { prisma } from '@/lib/prisma'
import { logger } from '@/lib/logger'
import { migrations } from './registry'
import type { Migration } from './types'

export interface RunOptions {
  dryRun?: boolean
  only?: string
  /** 只打印状态，不执行 */
  status?: boolean
}

interface AppliedRecord {
  _id: string
  appliedAt: Date
  durationMs?: number
  summary?: string
}

const COLLECTION = '_migrations'

async function getDb() {
  const client = await getMongoClient()
  return client.db()
}

async function listApplied(): Promise<Map<string, AppliedRecord>> {
  const db = await getDb()
  // _id 是字符串（迁移 id），需要显式泛型，否则 driver 会按默认 ObjectId 推断
  const docs = await db.collection<AppliedRecord>(COLLECTION).find({}).toArray()
  return new Map(docs.map((d) => [String(d._id), d]))
}

function formatStatus(migration: Migration, applied: AppliedRecord | undefined): string {
  if (!applied) return `  ✗ 未执行  ${migration.id}  (${migration.description})`
  const at =
    applied.appliedAt instanceof Date ? applied.appliedAt.toISOString() : String(applied.appliedAt)
  return `  ✓ 已执行  ${migration.id}  @${at}  ${applied.summary || ''}`
}

/** 打印迁移状态表 */
export async function printStatus(): Promise<void> {
  const applied = await listApplied()
  console.info('\n迁移状态：')
  if (migrations.length === 0) console.info('  (没有已登记的迁移)')
  for (const m of migrations) console.info(formatStatus(m, applied.get(m.id)))
  console.info('')
}

/** 依次执行未执行的迁移；返回执行了多少个 */
export async function runMigrations(options: RunOptions = {}): Promise<number> {
  const db = await getDb()
  await db.collection(COLLECTION).createIndex({ appliedAt: 1 })

  const applied = await listApplied()
  const pending = migrations.filter((m) => {
    if (options.only) return m.id === options.only
    return !applied.has(m.id)
  })

  if (pending.length === 0) {
    console.info('没有待执行的迁移（全部已应用）')
    return 0
  }

  let executed = 0
  for (const migration of pending) {
    const startedAt = Date.now()
    console.info(
      `\n▶ ${migration.id} — ${migration.description}${options.dryRun ? '（dry-run）' : ''}`
    )
    try {
      const result = await migration.up({
        db,
        prisma,
        dryRun: Boolean(options.dryRun),
        log: (message, meta) => {
          console.info(`    ${message}${meta ? ` ${JSON.stringify(meta)}` : ''}`)
        },
      })
      const durationMs = Date.now() - startedAt
      if (options.dryRun) {
        console.info(
          `  （dry-run 不写入 _migrations）` + (result?.summary ? ` 预计：${result.summary}` : '')
        )
        executed++
        continue
      }
      await db.collection<AppliedRecord>(COLLECTION).updateOne(
        { _id: migration.id },
        {
          $set: {
            appliedAt: new Date(),
            durationMs,
            ...(result?.summary ? { summary: result.summary } : {}),
          },
        },
        { upsert: true }
      )
      executed++
      logger.info(`[migrate] ${migration.id} 完成`, { durationMs, ...result })
      console.info(`  ✓ 完成（${durationMs}ms）${result?.summary ? `  ${result.summary}` : ''}`)
    } catch (err) {
      logger.error(`[migrate] ${migration.id} 失败`, err)
      console.error(`  ✗ 失败：${err instanceof Error ? err.message : String(err)}`)
      throw err
    }
  }
  return executed
}

/**
 * 对账报告（只读）：把「计数器」与「唯一事实」对比，输出漂移。
 * 用于线上巡检，不修改数据。
 */
export async function printReconcileReport(): Promise<void> {
  const db = await getDb()

  const [solvedGroups, users, problemSubmitGaps] = await Promise.all([
    db
      .collection('UserSolved')
      .aggregate<{ _id: unknown; n: number }>([{ $group: { _id: '$userId', n: { $sum: 1 } } }], {
        allowDiskUse: true,
      })
      .toArray(),
    db
      .collection<{ _id: ObjectId; username?: string; solvedCount?: number }>('User')
      .find({}, { projection: { _id: 1, username: 1, solvedCount: 1 } })
      .toArray(),
    db
      .collection('Submission')
      .aggregate<{ _id: unknown; n: number }>([
        { $match: { status: { $ne: 'removed' } } },
        { $group: { _id: '$problemId', n: { $sum: 1 } } },
      ])
      .toArray(),
  ])

  const solvedMap = new Map(solvedGroups.map((g) => [String(g._id), g.n]))
  const usersWithDrift = users.filter(
    (u) => (u.solvedCount ?? 0) !== (solvedMap.get(String(u._id)) ?? 0)
  )

  const problems = await db
    .collection<{
      _id: ObjectId
      problemNumber?: string
      totalSubmit?: number
      totalAccepted?: number
    }>('Problem')
    .find({}, { projection: { _id: 1, problemNumber: 1, totalSubmit: 1, totalAccepted: 1 } })
    .toArray()
  const submitMap = new Map(problemSubmitGaps.map((g) => [String(g._id), g.n]))
  const problemsWithDrift = problems.filter(
    (p) => (p.totalSubmit ?? 0) !== (submitMap.get(String(p._id)) ?? 0)
  )

  const [acGroups] = await Promise.all([
    db
      .collection('Submission')
      .aggregate<{ _id: unknown; n: number }>([
        { $match: { status: 'AC' } },
        { $group: { _id: '$problemId', n: { $sum: 1 } } },
      ])
      .toArray(),
  ])
  const acMap = new Map(acGroups.map((g) => [String(g._id), g.n]))
  const acceptedDrift = problems.filter(
    (p) => (p.totalAccepted ?? 0) !== (acMap.get(String(p._id)) ?? 0)
  )

  console.info('\n=== 计数器对账报告（只读） ===')
  console.info(
    `用户：${users.length} 个，solvedCount 与 UserSolved 不一致 ${usersWithDrift.length} 个`
  )
  for (const u of usersWithDrift.slice(0, 10)) {
    console.info(
      `  - ${u.username || u._id}: 记录 ${u.solvedCount ?? 0} / 实际 ${solvedMap.get(String(u._id)) ?? 0}`
    )
  }
  console.info(`题目：${problems.length} 个，totalSubmit 不一致 ${problemsWithDrift.length} 个`)
  for (const p of problemsWithDrift.slice(0, 10)) {
    console.info(
      `  - ${p.problemNumber || p._id}: 记录 ${p.totalSubmit ?? 0} / 实际 ${submitMap.get(String(p._id)) ?? 0}`
    )
  }
  console.info(
    `题目 totalAccepted 与 AC 提交数不一致 ${acceptedDrift.length} 个` +
      `（注意：封榜期间跳过计数的竞赛 AC 会造成预期差异，仅供排查参考）`
  )
  for (const p of acceptedDrift.slice(0, 10)) {
    console.info(
      `  - ${p.problemNumber || p._id}: 记录 ${p.totalAccepted ?? 0} / AC 提交 ${acMap.get(String(p._id)) ?? 0}`
    )
  }
  console.info('')
}
