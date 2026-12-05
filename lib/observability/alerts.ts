/**
 * lib/observability/alerts.ts
 * 告警 webhook：把「指标异常」推到外部（飞书/Slack/Discord/自建 ntfy 等），默认关闭。
 *
 * 为什么需要：`/api/metrics` 与 `/api/health/ready` 只暴露数据，没有采集端就等于没有监控。
 * 这里做一个**零依赖、失败静默**的最小告警器：
 *   - 每分钟评估一次规则（沙箱未启用 / Redis 不可用 / 队列积压 / PEL 长期未 ACK）
 *   - 同一规则默认 15 分钟冷却，避免刷屏
 *   - 发送失败只记日志，绝不影响业务
 *
 * 配置：
 *   ALERT_WEBHOOK_URL      接收端（POST JSON）。留空 = 关闭
 *   ALERT_COOLDOWN_MS      同规则冷却，默认 15 分钟
 *   ALERT_LAG_THRESHOLD    待消费积压阈值，默认 50
 *   ALERT_PENDING_THRESHOLD PEL 未 ACK 阈值，默认 20
 *
 * payload 形如：
 *   { "text": "【大山OJ】[warning] 评测沙箱未启用 ...", "title": ..., "severity": ..., "details": {...}, "ts": "..." }
 * 其中 `text` 兼容飞书/Slack 的文本消息格式；其余字段供自建接收端使用。
 */
import 'server-only'
import * as http from 'http'
import * as https from 'https'
import { URL } from 'url'
import { logger } from '@/lib/logger'

export type AlertSeverity = 'warning' | 'critical'

export interface Alert {
  /** 规则键：同一 key 在冷却期内只发一次 */
  key: string
  severity: AlertSeverity
  title: string
  message: string
  details?: Record<string, unknown>
}

export type AlertSendResult = 'sent' | 'throttled' | 'disabled' | 'failed'

type Transport = (url: string, payload: unknown, timeoutMs: number) => Promise<number>

/** 进程内去重：key → 上次发送时间（测试可重置） */
const lastSentAt = new Map<string, number>()
let transport: Transport | null = null

export function resetAlertState(): void {
  lastSentAt.clear()
  transport = null
}

export function setAlertTransport(fn: Transport | null): void {
  transport = fn
}

export function isAlertingEnabled(): boolean {
  return Boolean((process.env.ALERT_WEBHOOK_URL || '').trim())
}

function cooldownMs(): number {
  const raw = Number(process.env.ALERT_COOLDOWN_MS || '')
  return Number.isFinite(raw) && raw > 0 ? raw : 15 * 60 * 1000
}

/** 默认 HTTP 发送：不用 safeFetch（告警地址可能是内网自建服务，不应被私网 IP 校验拦掉） */
const httpTransport: Transport = (url, payload, timeoutMs) =>
  new Promise((resolve, reject) => {
    let target: URL
    try {
      target = new URL(url)
    } catch {
      reject(new Error(`非法 webhook URL: ${url}`))
      return
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      reject(new Error(`不支持的协议: ${target.protocol}`))
      return
    }
    const body = Buffer.from(JSON.stringify(payload), 'utf8')
    const client = target.protocol === 'https:' ? https : http
    const req = client.request(
      {
        hostname: target.hostname,
        port: target.port || (target.protocol === 'https:' ? 443 : 80),
        path: target.pathname + target.search,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': body.length,
          'user-agent': 'dashan-oj-alert/1',
        },
        timeout: timeoutMs,
      },
      (res) => {
        res.resume()
        res.on('end', () => resolve(res.statusCode ?? 0))
      }
    )
    req.on('timeout', () => req.destroy(new Error('webhook 超时')))
    req.on('error', reject)
    req.write(body)
    req.end()
  })

/**
 * 发送一条告警（受冷却期限制）。
 * @param now 便于测试注入时间
 */
export async function dispatchAlert(
  alert: Alert,
  options: { now?: number; send?: Transport } = {}
): Promise<AlertSendResult> {
  const url = (process.env.ALERT_WEBHOOK_URL || '').trim()
  if (!url) return 'disabled'

  const now = options.now ?? Date.now()
  const last = lastSentAt.get(alert.key)
  if (last !== undefined && now - last < cooldownMs()) return 'throttled'

  const payload = {
    text: `【大山OJ】[${alert.severity}] ${alert.title}\n${alert.message}`,
    title: alert.title,
    severity: alert.severity,
    key: alert.key,
    message: alert.message,
    details: alert.details ?? {},
    ts: new Date(now).toISOString(),
  }

  const send = options.send ?? transport ?? httpTransport
  try {
    const status = await send(url, payload, 5000)
    // 先记录再判断状态码：避免接收端 500 时每分钟重试刷屏
    lastSentAt.set(alert.key, now)
    if (status < 200 || status >= 300) {
      logger.warn('[alert] webhook 返回非 2xx', { key: alert.key, status })
      return 'failed'
    }
    logger.info('[alert] 已发送告警', { key: alert.key, severity: alert.severity })
    return 'sent'
  } catch (err) {
    lastSentAt.set(alert.key, now)
    logger.warn('[alert] webhook 发送失败', {
      key: alert.key,
      error: err instanceof Error ? err.message : String(err),
    })
    return 'failed'
  }
}

/** 评估当前系统状态，返回需要告警的条目（不含冷却判断） */
export async function collectAlerts(): Promise<Alert[]> {
  const alerts: Alert[] = []

  // 1) 沙箱未启用（但配置上并没有显式关闭）
  try {
    const { getSandboxMode } = await import('@/lib/judge/sandbox')
    const configured = (process.env.JUDGE_SANDBOX || 'auto').trim().toLowerCase()
    if (configured !== 'none' && getSandboxMode() !== 'bwrap') {
      alerts.push({
        key: 'sandbox-disabled',
        severity: 'warning',
        title: '评测沙箱未启用',
        message:
          '当前选手程序只受 ulimit 限制（可读应用文件与网络）。请检查 bubblewrap 是否安装、内核是否允许非特权 user namespace。',
        details: { judgeSandbox: configured, mode: getSandboxMode() },
      })
    }
  } catch {
    /* 沙箱模块不可用时忽略 */
  }

  // 2) 数据库探活：与 /api/health/ready 同一判定（ping 失败即 critical）
  try {
    const { prisma } = await import('@/lib/prisma')
    const startedAt = Date.now()
    await prisma.$runCommandRaw({ ping: 1 })
    const pingMs = Date.now() - startedAt
    const slowMs = Number(process.env.ALERT_DB_PING_MS || '') || 3000
    if (pingMs > slowMs) {
      alerts.push({
        key: 'db-slow',
        severity: 'warning',
        title: '数据库响应缓慢',
        message: `MongoDB ping 耗时 ${pingMs}ms（阈值 ${slowMs}ms），页面与评测都可能超时。`,
        details: { pingMs },
      })
    }
  } catch (err) {
    alerts.push({
      key: 'db-unavailable',
      severity: 'critical',
      title: '数据库不可用',
      message: 'MongoDB ping 失败：/api/health/ready 会返回 503，页面与评测都会失败。',
      details: { error: err instanceof Error ? err.message : String(err) },
    })
  }

  // 3) Redis / 队列积压（仅 redis 驱动有意义）
  try {
    const { isRedisQueueDriver } = await import('@/lib/judge/queue-driver')
    if (isRedisQueueDriver()) {
      const { getStreamStats } = await import('@/lib/judge/stream-queue')
      const stats = await getStreamStats()
      if (!stats) {
        alerts.push({
          key: 'redis-unavailable',
          severity: 'critical',
          title: 'Redis 不可用（评测队列）',
          message: '无法读取 Redis Stream 统计：评测任务可能无法投递，提交会一直 PENDING。',
        })
      } else {
        const lagThreshold = Number(process.env.ALERT_LAG_THRESHOLD || '') || 50
        const pendingThreshold = Number(process.env.ALERT_PENDING_THRESHOLD || '') || 20
        if (stats.lag !== null && stats.lag > lagThreshold) {
          alerts.push({
            key: 'queue-lag',
            severity: 'warning',
            title: '评测队列积压',
            message: `待消费任务 ${stats.lag} 条（阈值 ${lagThreshold}）。请检查 worker 是否在运行、并发是否过低。`,
            details: { lag: stats.lag, consumers: stats.consumers },
          })
        }
        if (stats.pending > pendingThreshold) {
          alerts.push({
            key: 'queue-pending',
            severity: 'warning',
            title: '评测任务长期未 ACK',
            message: `PEL 中有 ${stats.pending} 条未确认（阈值 ${pendingThreshold}）：可能有 worker 卡在某个任务上。`,
            details: { pending: stats.pending, consumers: stats.consumers },
          })
        }
      }
    }
  } catch {
    /* Redis 模块异常时忽略，避免告警器自身抛错 */
  }

  return alerts
}

let monitorTimer: ReturnType<typeof setInterval> | null = null

/**
 * 启动告警巡检（默认 60s）。未配置 ALERT_WEBHOOK_URL 时直接返回。
 */
export function startAlertMonitor(intervalMs = 60_000): void {
  if (monitorTimer) return
  if (!isAlertingEnabled()) {
    logger.info('[alert] 未配置 ALERT_WEBHOOK_URL，告警巡检未启动')
    return
  }
  logger.info('[alert] 告警巡检已启动', { intervalMs })
  const tick = async () => {
    try {
      const alerts = await collectAlerts()
      for (const alert of alerts) {
        await dispatchAlert(alert)
      }
    } catch (err) {
      logger.warn('[alert] 巡检异常', { error: err instanceof Error ? err.message : String(err) })
    }
  }
  void tick()
  monitorTimer = setInterval(() => void tick(), intervalMs)
  // 不阻止进程退出
  monitorTimer.unref?.()
}

export function stopAlertMonitor(): void {
  if (monitorTimer) {
    clearInterval(monitorTimer)
    monitorTimer = null
  }
}
