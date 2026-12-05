/**
 * lib/judge/queue-driver.ts
 * 评测队列「驱动」与 worker 开关的单一判定入口。
 *
 * 两种拓扑：
 *  1) 单容器（默认，向后兼容）：JUDGE_QUEUE_DRIVER=memory + JUDGE_WORKER_ENABLED=true
 *     —— API 进程内直接执行评测，与改造前完全一致。
 *  2) 拆分（推荐生产）：JUDGE_QUEUE_DRIVER=redis + 独立 worker 进程
 *     —— API 只负责 XADD 投递；worker 进程 XREADGROUP 消费并执行。
 *        好处：评测与 Web 故障域/资源域隔离、队列持久化（重启不丢）、可水平扩容 worker。
 *
 * 注意：
 *  - redis 驱动必须同时配 REDIS_URL，否则投递会失败；启动时会显式校验并降级/报错。
 *  - API 进程在拆分模式下应设 JUDGE_WORKER_ENABLED=false，避免「双重消费」。
 */

export type JudgeQueueDriver = 'memory' | 'redis'

function envStr(name: string): string {
  return (process.env[name] || '').trim().toLowerCase()
}

export function getJudgeQueueDriver(): JudgeQueueDriver {
  const raw = envStr('JUDGE_QUEUE_DRIVER')
  if (raw === 'redis') return 'redis'
  return 'memory'
}

export function isRedisQueueDriver(): boolean {
  return getJudgeQueueDriver() === 'redis'
}

/**
 * 本进程是否要启动「评测 Worker」（队列消费 + 恢复巡检）。
 * 默认 true：单容器部署行为不变。
 */
export function isJudgeWorkerEnabled(): boolean {
  const raw = envStr('JUDGE_WORKER_ENABLED')
  if (!raw) return true
  return !['0', 'false', 'no', 'off'].includes(raw)
}

/**
 * 启动期一致性校验：返回需要打印的 warn / 致命错误描述。
 * 不做 throw，由调用方决定（server 启动期尽量只告警，不要因配置问题整站起不来）。
 */
export function validateJudgeTopology(): { errors: string[]; warnings: string[] } {
  const errors: string[] = []
  const warnings: string[] = []
  const driver = getJudgeQueueDriver()
  const workerEnabled = isJudgeWorkerEnabled()
  const hasRedis = Boolean(process.env.REDIS_URL?.trim())

  if (driver === 'redis' && !hasRedis) {
    errors.push('JUDGE_QUEUE_DRIVER=redis 需要配置 REDIS_URL（否则投递必然失败）')
  }
  if (driver === 'redis' && workerEnabled) {
    // API 进程也消费队列：多进程同时消费不会重复执行（XREADGROUP 是竞争消费），
    // 但会让「Web 进程」重新承担评测负载，失去拆分的意义，故提示而不是报错。
    warnings.push(
      'JUDGE_QUEUE_DRIVER=redis 且 JUDGE_WORKER_ENABLED=true：本进程也会消费评测队列。若已部署独立 worker，建议设为 false'
    )
  }
  if (driver === 'memory' && !workerEnabled) {
    warnings.push(
      'JUDGE_QUEUE_DRIVER=memory 且 JUDGE_WORKER_ENABLED=false：内存队列没有其它进程可消费，提交会一直停留在 PENDING'
    )
  }
  return { errors, warnings }
}
