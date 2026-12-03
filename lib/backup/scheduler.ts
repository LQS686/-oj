/**
 * lib/backup/scheduler.ts
 * 每日自动备份调度器（进程内定时任务，按单实例部署设计）
 *
 * 到点后复用 runBackup 生成 .dsoj.gz；若已配置 COS，runBackup 会同步上传
 * backups/<fileName>（对象 ACL 强制 private），本地仍按保留策略清理。
 *
 * 配置来源：后台「系统设置 → 存储与备份」（保存后热更新）。
 * 未配置时回退环境变量：
 *   BACKUP_AUTO_ENABLED / BACKUP_AUTO_HOUR / BACKUP_AUTO_MINUTE / BACKUP_AUTO_PASSPHRASE
 */
import 'server-only'
import { existsSync, readdirSync, statSync } from 'fs'
import { join } from 'path'
import { logger } from '@/lib/logger'
import { getBackupRuntimeConfigSync } from '@/lib/settings'
import { getBackupConfig } from './config'
import { createJob, hasRunningJob } from './jobs'
import { runBackup } from './create'
import { isCosConfigured } from '@/lib/storage/cos'

export interface AutoBackupConfig {
  enabled: boolean
  /** 0-23 */
  hour: number
  /** 0-59 */
  minute: number
  passphrase?: string
}

export interface AutoBackupStatus {
  enabled: boolean
  /** 形如 "03:00" */
  schedule: string
  nextRunAt: string | null
  /** 磁盘上最新备份包的生成时间（ISO） */
  lastBackupAt: string | null
  running: boolean
  cosUpload: boolean
  lastError: string | null
}

const DAY_MS = 24 * 3600 * 1000

let timer: NodeJS.Timeout | null = null
let started = false
let running = false
let nextRunAtMs: number | null = null
let lastError: string | null = null

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

export function getAutoBackupConfig(): AutoBackupConfig {
  const s = getBackupRuntimeConfigSync()
  return {
    enabled: s.autoEnabled,
    hour: s.autoHour,
    minute: s.autoMinute,
    passphrase: s.passphrase || undefined,
  }
}

/** 目录中最新备份包的 mtime；无备份返回 null */
function getLatestBackupTime(dir: string): number | null {
  if (!existsSync(dir)) return null
  let latest: number | null = null
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.dsoj.gz')) continue
    const mtime = statSync(join(dir, file)).mtimeMs
    if (latest === null || mtime > latest) latest = mtime
  }
  return latest
}

/** 计算下一次执行时间（服务器本地时区，依赖 TZ 环境变量） */
function computeNextRun(now: number, hour: number, minute: number): number {
  const next = new Date(now)
  next.setHours(hour, minute, 0, 0)
  if (next.getTime() <= now) next.setDate(next.getDate() + 1)
  return next.getTime()
}

async function runAutoBackup(): Promise<void> {
  if (hasRunningJob()) {
    logger.warn('[backup] 已有备份任务在执行，跳过本次自动备份')
    return
  }

  const config = getAutoBackupConfig()
  const job = createJob('自动备份准备中...')
  running = true
  try {
    // runBackup 内部会在配置 COS 时自动上传备份包
    await runBackup({ jobId: job.jobId, passphrase: config.passphrase })
    lastError = null
  } catch (error) {
    lastError = error instanceof Error ? error.message : String(error)
    logger.error(
      '[backup] 自动备份失败',
      error instanceof Error ? error : new Error(String(error))
    )
  } finally {
    running = false
  }
}

function scheduleNext(delayMs?: number): void {
  const config = getAutoBackupConfig()
  if (!config.enabled) return

  if (timer) {
    clearTimeout(timer)
    timer = null
  }

  const now = Date.now()
  const target =
    delayMs != null ? now + delayMs : computeNextRun(now, config.hour, config.minute)
  nextRunAtMs = target

  timer = setTimeout(
    () => {
      timer = null
      void runAutoBackup().finally(() => scheduleNext())
    },
    Math.max(1000, target - now)
  )
  // 不阻止进程退出（容器优雅关闭时无需等待定时器）
  timer.unref()
}

/**
 * 启动调度器（幂等）。server.ts 在监听端口后调用一次。
 *
 * 启动补偿：若磁盘上最近备份已超过 24 小时（或从未备份），1 分钟后补跑一次，
 * 避免「每天重启」导致定时任务永远不触发。
 */
export function startAutoBackupScheduler(): void {
  if (started) return
  started = true

  const config = getAutoBackupConfig()
  if (!config.enabled) {
    logger.info('[backup] 自动备份未启用（后台系统设置中关闭）')
    return
  }

  const latest = getLatestBackupTime(getBackupConfig().dir)
  const catchUp = latest === null || Date.now() - latest > DAY_MS

  logger.info('[backup] 自动备份已启用', {
    schedule: `${pad2(config.hour)}:${pad2(config.minute)}`,
    cosUpload: isCosConfigured(),
    catchUp,
  })

  scheduleNext(catchUp ? 60_000 : undefined)
}

/**
 * 后台保存「存储与备份」后热更新调度：
 * 开启/修改时间 → 重新计算下次执行；关闭 → 清除定时器。
 */
export function applyAutoBackupRuntimeConfig(): void {
  if (!started) {
    startAutoBackupScheduler()
    return
  }

  if (timer) {
    clearTimeout(timer)
    timer = null
  }
  nextRunAtMs = null

  const config = getAutoBackupConfig()
  if (!config.enabled) {
    logger.info('[backup] 自动备份已关闭')
    return
  }

  logger.info('[backup] 自动备份配置已更新', {
    schedule: `${pad2(config.hour)}:${pad2(config.minute)}`,
    cosUpload: isCosConfigured(),
  })
  scheduleNext()
}

/** 供管理端展示的自动备份状态 */
export function getAutoBackupStatus(): AutoBackupStatus {
  const config = getAutoBackupConfig()
  const latest = getLatestBackupTime(getBackupConfig().dir)
  const next = config.enabled
    ? (timer && nextRunAtMs ? nextRunAtMs : computeNextRun(Date.now(), config.hour, config.minute))
    : null

  return {
    enabled: config.enabled,
    schedule: `${pad2(config.hour)}:${pad2(config.minute)}`,
    nextRunAt: next ? new Date(next).toISOString() : null,
    lastBackupAt: latest ? new Date(latest).toISOString() : null,
    running,
    cosUpload: isCosConfigured(),
    lastError,
  }
}
