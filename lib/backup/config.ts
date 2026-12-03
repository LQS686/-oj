/**
 * lib/backup/config.ts
 * 备份/恢复相关配置：目录、保留策略、体积上限（全部可选，含默认值）。
 *
 * 保留策略优先后台「存储与备份」配置，未配置时回退 BACKUP_* 环境变量。
 */
import { join } from 'path'
import { getBackupRuntimeConfigSync } from '@/lib/settings'

export interface BackupConfig {
  /** 备份包存放目录（容器内建议挂卷） */
  dir: string
  /** 备份包自动清理的最大保留天数 */
  keepDays: number
  /** 备份包自动清理的最大保留份数 */
  keepCount: number
  /** 单个备份包上传/恢复体积上限（MB） */
  maxSizeMb: number
}

export function getBackupConfig(): BackupConfig {
  const dir = process.env.BACKUP_DIR?.trim() || join(process.cwd(), 'data', 'backups')
  // 保留策略优先读后台「存储与备份」，未配置时由 settings 层回退到 BACKUP_* 环境变量
  const runtime = getBackupRuntimeConfigSync()
  return {
    dir,
    keepDays: runtime.keepDays,
    keepCount: runtime.keepCount,
    maxSizeMb: runtime.maxSizeMb,
  }
}

/** 生成供 env.ts 启动告警使用的非关键配置提示（不抛错） */
export function getBackupEnvWarnings(): string[] {
  const warnings: string[] = []
  for (const k of ['BACKUP_KEEP_DAYS', 'BACKUP_KEEP_COUNT', 'BACKUP_MAX_SIZE_MB'] as const) {
    if (process.env[k] !== undefined) {
      const parsed = parseInt(process.env[k] ?? '', 10)
      if (!Number.isFinite(parsed) || parsed <= 0) {
        warnings.push(`${k} 不是合法正整数，将使用默认值。`)
      }
    }
  }
  return warnings
}
