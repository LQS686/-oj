/**
 * lib/migrations/registry.ts
 * 迁移清单：按 id 顺序执行（数组顺序即执行顺序，勿重排已发布条目）。
 */
import type { Migration } from './types'
import { migration as userSolvedBackfill } from './2026-12-05-user-solved-backfill'

export const migrations: Migration[] = [userSolvedBackfill]

export function findMigration(id: string): Migration | undefined {
  return migrations.find((m) => m.id === id)
}
