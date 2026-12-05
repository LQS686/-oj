/**
 * judge-worker.ts
 * 独立评测 worker 进程入口（拆分拓扑）。
 *
 * 与 server.ts 的区别：不启动 HTTP / WebSocket，只做三件事
 *   1) 消费 Redis Stream 中的评测任务（JUDGE_QUEUE_DRIVER=redis）
 *   2) 执行评测（复用 lib/judge 既有链路：编译、执行、比对、进度推送、终态写库）
 *   3) 崩溃恢复巡检（未 ACK 消息由 XAUTOCLAIM 接管；中间态按心跳+宽限期判定）
 *
 * 启动：
 *   npm run start:worker
 *   # 或容器里： npx tsx --conditions=react-server judge-worker.ts
 *
 * 注意：API 进程此时应设 JUDGE_WORKER_ENABLED=false，避免重复承担评测负载
 *      （重复消费不会重复执行——XREADGROUP 是竞争消费——但会削弱隔离收益）。
 */
// 必须最先导入：与 server.ts 一致，确保 ALS 在加载其它模块前可用
import './lib/node-als-polyfill'

import dotenv from 'dotenv'
import { logger } from './lib/logger'
import { formatStartupBanner } from './lib/build-info'

dotenv.config()

async function main(): Promise<void> {
  const { validateEnvironment } = await import('./lib/env')
  const { validateJudgeTopology, getJudgeQueueDriver, isJudgeWorkerEnabled } =
    await import('./lib/judge/queue-driver')

  validateEnvironment()

  const topology = validateJudgeTopology()
  for (const warning of topology.warnings) logger.warn(`[judge-worker] ${warning}`)
  if (topology.errors.length > 0) {
    for (const error of topology.errors) logger.error(`[judge-worker] ${error}`)
    // 配置错误直接退出：worker 空转比崩溃更难排查
    process.exit(1)
  }

  logger.info(formatStartupBanner())
  logger.info('[judge-worker] 启动', {
    driver: getJudgeQueueDriver(),
    workerEnabled: isJudgeWorkerEnabled(),
  })

  // 复用与 Web 进程完全相同的初始化链路（队列配置预热 / dsoj-watch 预编译 / worker 注册）
  await import('./lib/judge/init')
  logger.info('[judge-worker] 就绪，等待任务')

  let shuttingDown = false
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      process.exit(1)
      return
    }
    shuttingDown = true
    logger.info(`[judge-worker] 收到 ${signal}，开始优雅关闭`)
    const timer = setTimeout(() => {
      logger.error('[judge-worker] 关闭超时（10s），强制退出')
      process.exit(1)
    }, 10_000)
    timer.unref?.()
    try {
      const [{ disposeWorker }, { judgeQueue }] = await Promise.all([
        import('./lib/judge/worker'),
        import('./lib/judge/queue'),
      ])
      judgeQueue.dispose()
      // 先等 ACK 冲出去，再退出（否则已完成的任务会留在 PEL 被重复投递）
      await disposeWorker()
    } catch (err) {
      logger.error('[judge-worker] 关闭时出错', err)
    }
    clearTimeout(timer)
    logger.info('[judge-worker] 已退出')
    process.exit(0)
  }

  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('unhandledRejection', (reason) => {
    logger.error(
      '[judge-worker] Unhandled Promise Rejection',
      reason instanceof Error ? reason : new Error(String(reason))
    )
  })
}

void main().catch((err) => {
  logger.error(
    '[judge-worker] 启动失败，进程退出',
    err instanceof Error ? err : new Error(String(err))
  )
  process.exit(1)
})
