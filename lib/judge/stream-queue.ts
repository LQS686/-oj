/**
 * lib/judge/stream-queue.ts
 * 基于 Redis Stream 的持久化评测队列（生产拆分拓扑用）。
 *
 * 为什么是 Stream 而不是 List：
 *   - 消费组（XREADGROUP）天然支持多 worker 竞争消费与水平扩容；
 *   - PEL（pending entries list）+ XAUTOCLAIM 支持「worker 崩溃后任务被其它 worker 接管」；
 *   - 消息可显式 ACK，未 ACK 的一直留在 PEL 里，不会像 List 那样丢。
 *
 * 与内存队列的关系：
 *   worker 进程从 Stream 取到任务后，仍然交给进程内的 judgeQueue 执行——
 *   这样「执行/心跳/进度推送/终态写库」这条成熟的链路完全不用改，
 *   Stream 只负责「可靠投递」。
 *
 * 去重：
 *   - 投递时 SET judge:queued:<submissionId>（TTL 1h），供 PENDING 重投时判重；
 *   - 消费到消息即删除该标记（任务已进入执行队列）。
 */
import 'server-only'
import type Redis from 'ioredis'
import { logger } from '@/lib/logger'
import type { JudgeJob } from './queue'

export const JUDGE_STREAM_KEY = 'judge:queue'
export const JUDGE_STREAM_GROUP = 'judge-workers'
/** 消费者名：区分不同实例，便于排查「哪台机器卡住了」 */
const CONSUMER_NAME = `${process.env.HOSTNAME || 'host'}-${process.pid}`
/** 未 ACK 超过该时长视为「消费者已失联」，由其它 worker 接管 */
const CLAIM_MIN_IDLE_MS = 60_000
const QUEUED_MARKER_PREFIX = 'judge:queued:'
const QUEUED_MARKER_TTL_SEC = 3600

async function getClient(): Promise<Redis | null> {
  try {
    const { isRedisConfigured, getRedisClient } = await import('@/lib/redis')
    if (!isRedisConfigured()) return null
    const { waitForRedisReady } = await import('@/lib/redis-ready')
    const client = getRedisClient()
    return (await waitForRedisReady(client)) ? client : null
  } catch {
    return null
  }
}

/** 确保消费组存在（幂等；MKSTREAM 让 stream 不存在时也能直接创建） */
async function ensureGroup(client: Redis): Promise<void> {
  try {
    await client.xgroup('CREATE', JUDGE_STREAM_KEY, JUDGE_STREAM_GROUP, '0', 'MKSTREAM')
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (!msg.includes('BUSYGROUP')) throw err
  }
}

/**
 * 投递一个评测任务。
 * @returns stream entry id（可用于排查/取消）
 */
export async function enqueueToStream(job: JudgeJob): Promise<string> {
  const client = await getClient()
  if (!client) {
    throw new Error('评测队列（Redis Stream）不可用：REDIS_URL 缺失或连接未就绪')
  }
  const payload = JSON.stringify(job)
  const entryId = (await client.xadd(
    JUDGE_STREAM_KEY,
    'MAXLEN',
    '~',
    '100000',
    '*',
    'payload',
    payload
  )) as string
  try {
    await client.set(
      `${QUEUED_MARKER_PREFIX}${job.submissionId}`,
      entryId,
      'EX',
      QUEUED_MARKER_TTL_SEC
    )
  } catch {
    /* 去重标记失败不影响投递 */
  }
  logger.info('[judge-stream] 已投递', { submissionId: job.submissionId, entryId })
  return entryId
}

/** 该提交是否已在 Stream 中排队（用于 PENDING 重投去重） */
export async function isQueuedInStream(submissionId: string): Promise<boolean> {
  const client = await getClient()
  if (!client) return false
  try {
    const v = await client.get(`${QUEUED_MARKER_PREFIX}${submissionId}`)
    return Boolean(v)
  } catch {
    return false
  }
}

async function clearQueuedMarker(submissionId: string): Promise<void> {
  const client = await getClient()
  if (!client) return
  try {
    await client.del(`${QUEUED_MARKER_PREFIX}${submissionId}`)
  } catch {
    /* ignore */
  }
}

export interface ConsumedJudgeJob {
  job: JudgeJob
  entryId: string
  /** 是否为「接管」来的消息（原消费者失联） */
  claimed: boolean
}

export interface StreamConsumerHandle {
  stop: () => void
}

/**
 * 启动消费循环。
 *
 * onJob 必须**同步**把任务塞进本地执行队列（judgeQueue.add 是 async，但内部同步入队），
 * 随后由调用方在任务终态时调用 ack。
 */
export function startStreamConsumer(
  onJob: (item: ConsumedJudgeJob) => void,
  options: { blockMs?: number } = {}
): StreamConsumerHandle {
  const blockMs = options.blockMs ?? 2000
  let stopped = false
  let loopPromise: Promise<void> | null = null

  const run = async () => {
    const client = await getClient()
    if (!client) {
      logger.error('[judge-stream] Redis 不可用，无法启动消费者')
      return
    }
    await ensureGroup(client)
    logger.info('[judge-stream] 消费者已启动', {
      stream: JUDGE_STREAM_KEY,
      group: JUDGE_STREAM_GROUP,
      consumer: CONSUMER_NAME,
    })

    while (!stopped) {
      try {
        // 1) 先接管「长时间未 ACK」的消息（原消费者可能已崩溃）
        const claimed = (await client.xautoclaim(
          JUDGE_STREAM_KEY,
          JUDGE_STREAM_GROUP,
          CONSUMER_NAME,
          CLAIM_MIN_IDLE_MS,
          '0-0',
          'COUNT',
          '5'
        )) as [string, Array<[string, string[]]>]
        const claimedEntries = claimed?.[1] ?? []
        for (const [entryId, fields] of claimedEntries) {
          dispatch(entryId, fields, true)
        }

        // 2) 再读新消息
        const res = (await client.xreadgroup(
          'GROUP',
          JUDGE_STREAM_GROUP,
          CONSUMER_NAME,
          'COUNT',
          '5',
          'BLOCK',
          String(blockMs),
          'STREAMS',
          JUDGE_STREAM_KEY,
          '>'
        )) as Array<[string, Array<[string, string[]]>]> | null

        if (!res) continue
        for (const [, entries] of res) {
          for (const [entryId, fields] of entries) {
            dispatch(entryId, fields, false)
          }
        }
      } catch (err) {
        if (stopped) break
        logger.error('[judge-stream] 消费循环异常，1s 后重试', err)
        await new Promise((r) => setTimeout(r, 1000))
      }
    }

    try {
      await client.xgroup('DELCONSUMER', JUDGE_STREAM_KEY, JUDGE_STREAM_GROUP, CONSUMER_NAME)
    } catch {
      /* ignore */
    }
    logger.info('[judge-stream] 消费者已停止')
  }

  function dispatch(entryId: string, fields: string[], claimed: boolean): void {
    try {
      // fields 形如 ['payload', '<json>']
      const idx = fields.indexOf('payload')
      const raw = idx >= 0 ? fields[idx + 1] : fields[1]
      if (!raw) throw new Error('消息缺少 payload 字段')
      const job = JSON.parse(raw) as JudgeJob
      void clearQueuedMarker(job.submissionId)
      logger.info('[judge-stream] 取到任务', { submissionId: job.submissionId, entryId, claimed })
      onJob({ job, entryId, claimed })
    } catch (err) {
      logger.error('[judge-stream] 消息解析失败，直接 ACK 丢弃（避免卡住 PEL）', {
        entryId,
        error: err instanceof Error ? err.message : String(err),
      })
      void getClient().then((c) =>
        c?.xack(JUDGE_STREAM_KEY, JUDGE_STREAM_GROUP, entryId).catch(() => undefined)
      )
    }
  }

  loopPromise = run()
  void loopPromise

  return {
    stop: () => {
      stopped = true
    },
  }
}

/** 任务终态后 ACK，把消息从 PEL 移除 */
export async function ackStreamEntry(entryId: string): Promise<void> {
  const client = await getClient()
  if (!client) return
  try {
    await client.xack(JUDGE_STREAM_KEY, JUDGE_STREAM_GROUP, entryId)
  } catch (err) {
    logger.warn('[judge-stream] ACK 失败', {
      entryId,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

/** 供 /api/metrics 与就绪探针使用：队列积压与待接管数量 */
export async function getStreamStats(): Promise<{
  /** Stream 中保留的条目总数（含已消费、等待 MAXLEN 裁剪的历史） */
  length: number
  /** 已投递但未 ACK 的条目数（PEL） */
  pending: number
  /** 组内消费者数 */
  consumers: number
  /** 真正待消费的积压（Redis 7 的 lag）；拿不到时为 null */
  lag: number | null
} | null> {
  const client = await getClient()
  if (!client) return null
  try {
    const length = Number(await client.xlen(JUDGE_STREAM_KEY))
    let pending = 0
    let consumers = 0
    let lag: number | null = null
    try {
      // XINFO GROUPS 返回嵌套数组 [name, group, consumers, n, pending, n, last-delivered-id, id, entries-read, n, lag, n]
      const raw = (await client.call('XINFO', 'GROUPS', JUDGE_STREAM_KEY)) as Array<Array<unknown>>
      const groups = Array.isArray(raw) ? raw : []
      for (const group of groups) {
        if (!Array.isArray(group)) continue
        // 两两成对转对象，避免依赖位置下标
        const info: Record<string, unknown> = {}
        for (let i = 0; i + 1 < group.length; i += 2) {
          info[String(group[i])] = group[i + 1]
        }
        if (String(info.name) !== JUDGE_STREAM_GROUP) continue
        consumers = Number(info.consumers ?? 0)
        pending = Number(info.pending ?? 0)
        // lag 可能不存在（老版本 Redis）或为 -1（无法计算）
        const rawLag = info.lag
        lag = typeof rawLag === 'number' && rawLag >= 0 ? rawLag : null
        break
      }
    } catch {
      /* stream/group 尚未创建 */
    }
    return { length, pending, consumers, lag }
  } catch {
    return null
  }
}
