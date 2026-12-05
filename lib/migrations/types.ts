/**
 * lib/migrations/types.ts
 * 数据迁移的约定类型。
 *
 * 为什么引入：项目此前只有 `prisma db push`（同步集合/索引），**没有数据迁移历史**。
 * `db push` 不会回填数据：新增字段/新集合时，历史数据要么保持旧语义、要么需要手工脚本，
 * 而手工脚本没有「已执行」记录，重复跑/漏跑都无人知道。
 */
import type { Db } from 'mongodb'
import type { PrismaClient } from '@prisma/client'

export interface MigrationContext {
  db: Db
  prisma: PrismaClient
  /** 是否 dry-run（只统计、不写库） */
  dryRun: boolean
  log: (message: string, meta?: Record<string, unknown>) => void
}

export interface MigrationResult {
  /** 本次实际改变/检查的文档数，用于日志与 dry-run 预估 */
  changed?: number
  summary?: string
}

export interface Migration {
  /** 唯一 id，建议 `YYYY-MM-DD-短横线描述`，一旦发布不可改名 */
  id: string
  description: string
  up: (ctx: MigrationContext) => Promise<MigrationResult | void>
}
