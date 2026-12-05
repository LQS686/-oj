/**
 * migrate.ts — 数据迁移入口
 *
 * 用法：
 *   npm run db:migrate                 # 执行所有未应用的迁移
 *   npm run db:migrate -- --dry-run    # 只统计，不写库（不记录 _migrations）
 *   npm run db:migrate -- --status     # 查看迁移状态
 *   npm run db:migrate -- --only=<id>  # 只跑某一条
 *   npm run db:reconcile               # 只读对账报告（solvedCount / totalSubmit / totalAccepted）
 *
 * 部署脚本会在 `prisma db push` 之后调用本入口（见 scripts/bt-deploy.sh）。
 */
import './lib/node-als-polyfill'

import dotenv from 'dotenv'
import { logger } from './lib/logger'

dotenv.config()

interface CliOptions {
  dryRun: boolean
  status: boolean
  reconcile: boolean
  only?: string
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = { dryRun: false, status: false, reconcile: false }
  for (const arg of argv) {
    if (arg === '--dry-run') opts.dryRun = true
    else if (arg === '--status') opts.status = true
    else if (arg === '--reconcile') opts.reconcile = true
    else if (arg.startsWith('--only=')) opts.only = arg.slice('--only='.length)
  }
  return opts
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2))

  const { validateEnvironment } = await import('./lib/env')
  validateEnvironment()

  const runner = await import('./lib/migrations/runner')

  if (opts.status) {
    await runner.printStatus()
    return
  }
  if (opts.reconcile) {
    await runner.printReconcileReport()
    return
  }

  const executed = await runner.runMigrations({ dryRun: opts.dryRun, only: opts.only })
  logger.info('[migrate] 完成', { executed, dryRun: opts.dryRun })
  console.info(`\n迁移完成：执行 ${executed} 条${opts.dryRun ? '（dry-run）' : ''}`)
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    logger.error('[migrate] 失败', err instanceof Error ? err : new Error(String(err)))
    console.error('\n迁移失败：', err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
