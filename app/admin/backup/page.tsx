'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { fetchWithCookie } from '@/lib/api/base'
import RestoreWizard, { formatBytes } from '@/components/backup/RestoreWizard'
import {
  DatabaseBackup,
  Download,
  Trash2,
  Plus,
  RefreshCw,
  KeyRound,
  HardDrive,
  Clock,
  Cloud,
} from 'lucide-react'

interface BackupItem {
  name: string
  base: string
  sizeBytes: number
  createdAt: string
  totalDocs: number
  uploadFiles: number
  hasSecrets: boolean
  siteUrl: string
}

interface AutoBackupStatus {
  enabled: boolean
  schedule: string
  nextRunAt: string | null
  lastBackupAt: string | null
  running: boolean
  cosUpload: boolean
  lastError: string | null
}

interface BackupConfig {
  dir: string
  keepDays: number
  keepCount: number
  maxSizeMb: number
  auto?: AutoBackupStatus
}

interface CosBackupItem {
  key: string
  name: string
  sizeBytes: number
  lastModified: string
}

interface JobState {
  jobId: string
  status: string
  stage: string
  pct: number
  message: string
  error?: string
}

export default function AdminBackupPage() {
  const [config, setConfig] = useState<BackupConfig | null>(null)
  const [items, setItems] = useState<BackupItem[]>([])
  const [creating, setCreating] = useState(false)
  const [passphrase, setPassphrase] = useState('')
  const [job, setJob] = useState<JobState | null>(null)
  const [cosEnabled, setCosEnabled] = useState(false)
  const [cosItems, setCosItems] = useState<CosBackupItem[]>([])
  const pollTimer = useRef<ReturnType<typeof setInterval> | null>(null)

  const loadList = useCallback(async () => {
    try {
      const res = await fetchWithCookie('/api/admin/backup?action=list')
      const data = await res.json()
      if (data.success) setItems(data.data?.items || [])
    } catch {
      /* ignore */
    }
  }, [])

  const loadCosList = useCallback(async () => {
    try {
      const res = await fetchWithCookie('/api/admin/backup?action=cos-list')
      const data = await res.json()
      if (data.success) {
        setCosEnabled(!!data.data?.enabled)
        setCosItems(data.data?.items || [])
      }
    } catch {
      /* ignore */
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    // 配置与备份列表互不依赖，并行请求，避免串行等待两次文件系统扫描
    void (async () => {
      const [configResult, listResult, cosResult] = await Promise.allSettled([
        fetchWithCookie('/api/admin/backup?action=config'),
        fetchWithCookie('/api/admin/backup?action=list'),
        fetchWithCookie('/api/admin/backup?action=cos-list'),
      ])
      if (cancelled) return
      try {
        if (configResult.status === 'fulfilled') {
          const data = await configResult.value.json()
          if (!cancelled && data.success) setConfig(data.data || null)
        }
      } catch {
        /* ignore */
      }
      try {
        if (listResult.status === 'fulfilled') {
          const data = await listResult.value.json()
          if (!cancelled && data.success) setItems(data.data?.items || [])
        }
      } catch {
        /* ignore */
      }
      try {
        if (cosResult.status === 'fulfilled') {
          const data = await cosResult.value.json()
          if (!cancelled && data.success) {
            setCosEnabled(!!data.data?.enabled)
            setCosItems(data.data?.items || [])
          }
        }
      } catch {
        /* ignore */
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  const poll = useCallback(
    (jobId: string) => {
      if (pollTimer.current) clearInterval(pollTimer.current)
      pollTimer.current = setInterval(async () => {
        try {
          const res = await fetchWithCookie(`/api/admin/backup?action=status&id=${jobId}`)
          const data = await res.json()
          if (data.success) {
            setJob(data.data)
            if (data.data.status === 'done' || data.data.status === 'error') {
              if (pollTimer.current) clearInterval(pollTimer.current)
              loadList()
              loadCosList()
            }
          }
        } catch {
          /* ignore */
        }
      }, 1000)
    },
    [loadList, loadCosList]
  )

  const handleCreate = async () => {
    setCreating(true)
    setJob(null)
    try {
      const res = await fetchWithCookie('/api/admin/backup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passphrase: passphrase || undefined }),
      })
      const data = await res.json()
      if (!data.success) {
        alertClick(data.error || '创建备份失败')
        return
      }
      // 先显示初始状态，再开始轮询
      setJob({
        jobId: data.data.jobId,
        status: 'running',
        stage: 'prep',
        pct: 0,
        message: '准备中...',
      })
      poll(data.data.jobId)
    } catch {
      alertClick('创建备份失败，请稍后重试')
    } finally {
      setCreating(false)
    }
  }

  const handleDelete = async (name: string) => {
    if (!window.confirm('确定删除该备份包？此操作不可恢复。')) return
    try {
      await fetchWithCookie(`/api/admin/backup?name=${encodeURIComponent(name)}`, {
        method: 'DELETE',
      })
      loadList()
    } catch {
      alertClick('删除失败')
    }
  }

  const handleDownload = (name: string) => {
    const a = document.createElement('a')
    a.href = `/api/admin/backup?action=download&name=${encodeURIComponent(name)}`
    document.body.appendChild(a)
    a.click()
    a.remove()
  }

  const done = job?.status === 'done'
  const failed = job?.status === 'error'

  return (
    <div className="mx-auto w-full max-w-none space-y-6">
      {/* 只读配置提示 */}
      {config && (
        <div className="space-y-1.5 rounded-xl border border-border bg-background-secondary px-4 py-3 text-xs text-muted-foreground">
          <div className="flex items-center gap-2">
            <HardDrive className="w-4 h-4 shrink-0" />
            <span>
              备份目录：<code className="font-mono text-foreground">{config.dir}</code> ｜ 保留天数：
              {config.keepDays} 天 ｜ 保留份数：{config.keepCount} 份 ｜ 单包上限：
              {config.maxSizeMb} MB
            </span>
          </div>
          <div className="flex items-center gap-2">
            <Clock className="w-4 h-4 shrink-0" />
            <span>
              {config.auto?.enabled
                ? `自动备份：每天 ${config.auto.schedule}${
                    config.auto.cosUpload ? '，备份包上传 COS' : '（仅本地）'
                  }${
                    config.auto.nextRunAt
                      ? ` ｜ 下次：${new Date(config.auto.nextRunAt).toLocaleString()}`
                      : ''
                  }${
                    config.auto.lastBackupAt
                      ? ` ｜ 最近：${new Date(config.auto.lastBackupAt).toLocaleString()}`
                      : ''
                  }`
                : '自动备份：未启用（在 .env 设置 BACKUP_AUTO_ENABLED=true 开启）'}
            </span>
          </div>
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-2">
        {/* 创建备份 */}
        <section className="card rounded-2xl border border-border bg-background-secondary p-5">
          <div className="mb-4 flex items-center gap-2">
            <DatabaseBackup className="w-5 h-5 text-primary" />
            <h2 className="text-subsection-title font-semibold text-foreground">手动备份</h2>
          </div>
          <div className="space-y-4">
            <label className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <KeyRound className="w-3.5 h-3.5" />
              恢复口令
              <span className="text-foreground/50">（可选，用于加密打包系统密钥）</span>
            </label>
            <input
              type="password"
              value={passphrase}
              onChange={(e) => setPassphrase(e.target.value)}
              placeholder="留空则不在备份包中携带系统密钥"
              className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm outline-none focus:border-primary/60"
            />
            <button
              type="button"
              onClick={handleCreate}
              disabled={creating || job?.status === 'running'}
              className="btn btn-primary w-full disabled:opacity-60"
            >
              <Plus className="w-4 h-4" />
              {creating ? '开始中...' : job?.status === 'running' ? '备份进行中...' : '立即备份'}
            </button>

            {job && !done && !failed && (
              <div className="space-y-2">
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span>{job.message}</span>
                  <span>{Math.round(job.pct)}%</span>
                </div>
                <div className="h-2 overflow-hidden rounded-full bg-muted">
                  <div
                    className="h-full rounded-full bg-primary transition-all duration-300"
                    style={{ width: `${Math.max(0, Math.min(100, job.pct))}%` }}
                  />
                </div>
              </div>
            )}
            {done && (
              <p className="rounded-xl border border-success/30 bg-success/5 p-3 text-sm text-success">
                备份完成，已生成到下方列表，可点击「下载」保存到本地
                {cosEnabled ? '；已配置 COS，备份包已同步上传' : ''}。
              </p>
            )}
            {failed && (
              <p className="rounded-xl border border-error/30 bg-error/5 p-3 text-sm text-error">
                {job.error || '备份失败，请查看服务日志'}
              </p>
            )}
          </div>
        </section>

        {/* 备份列表 */}
        <section className="card rounded-2xl border border-border bg-background-secondary p-5">
          <div className="mb-4 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <DatabaseBackup className="w-5 h-5 text-primary" />
              <h2 className="text-subsection-title font-semibold text-foreground">备份列表</h2>
            </div>
            <button
              onClick={() => loadList()}
              className="btn-ghost btn-icon"
              title="刷新列表"
              aria-label="刷新列表"
            >
              <RefreshCw className="w-4 h-4" />
            </button>
          </div>
          {items.length === 0 ? (
            <p className="py-10 text-center text-sm text-muted-foreground">尚无备份包</p>
          ) : (
            <ul className="divide-y divide-border">
              {items.map((item) => (
                <li key={item.name} className="flex items-center gap-3 py-3">
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-mono text-sm text-foreground">{item.name}</p>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      {new Date(item.createdAt).toLocaleString()} · {formatBytes(item.sizeBytes)} ·{' '}
                      {item.totalDocs} 条记录（{item.uploadFiles} 上传文件）
                      {item.hasSecrets ? ' · 含密钥' : ''}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      onClick={() => handleDownload(item.name)}
                      className="btn-ghost btn-icon"
                      title="下载"
                      aria-label="下载"
                    >
                      <Download className="w-4 h-4" />
                    </button>
                    <button
                      onClick={() => handleDelete(item.name)}
                      className="btn-ghost btn-icon destructive"
                      title="删除"
                      aria-label="删除"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      {/* COS 云端历史备份（自动备份上传的私有对象） */}
      {cosEnabled && (
        <section className="card rounded-2xl border border-border bg-background-secondary p-5">
          <div className="mb-4 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Cloud className="w-5 h-5 text-primary" />
              <h2 className="text-subsection-title font-semibold text-foreground">
                云端历史备份（COS）
              </h2>
            </div>
            <button
              onClick={() => loadCosList()}
              className="btn-ghost btn-icon"
              title="刷新列表"
              aria-label="刷新列表"
            >
              <RefreshCw className="w-4 h-4" />
            </button>
          </div>
          <p className="mb-2 text-xs text-muted-foreground">
            手动 / 自动备份完成后都会自动上传；下载链接为 1 小时有效的临时签名地址；
            超过 {config?.keepDays ?? 7} 天的云端备份会在下次备份时自动清理。
          </p>
          {cosItems.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground">COS 上还没有备份包</p>
          ) : (
            <ul className="divide-y divide-border">
              {cosItems.map((item) => (
                <li key={item.key} className="flex items-center gap-3 py-3">
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-mono text-sm text-foreground">{item.name}</p>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      {item.lastModified ? new Date(item.lastModified).toLocaleString() : '—'} ·{' '}
                      {formatBytes(item.sizeBytes)}
                    </p>
                  </div>
                  <a
                    href={`/api/admin/backup?action=cos-download&name=${encodeURIComponent(item.name)}`}
                    className="btn-ghost btn-icon shrink-0"
                    title="下载"
                    aria-label="下载"
                  >
                    <Download className="w-4 h-4" />
                  </a>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {/* 恢复 */}
      <section className="card rounded-2xl border border-border bg-background-secondary p-5">
        <div className="mb-4 flex items-center gap-2">
          <DatabaseBackup className="w-5 h-5 text-primary" />
          <h2 className="text-subsection-title font-semibold text-foreground">从本地上传恢复</h2>
        </div>
        <p className="mb-4 text-sm text-muted-foreground">
          覆盖恢复会将当前数据库与上传文件替换为备份包内容。恢复前系统会自动生成一份当前状态快照。
        </p>
        <RestoreWizard
          endpoint="/api/admin/restore/upload"
          requireConfirm
          onDone={() => {
            setTimeout(() => {
              window.location.reload()
            }, 1500)
          }}
        />
      </section>
    </div>
  )
}

function alertClick(msg: string) {
  window.alert(msg)
}
