import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import {
  getJudgeQueueDriver,
  isRedisQueueDriver,
  isJudgeWorkerEnabled,
  validateJudgeTopology,
} from '@/lib/judge/queue-driver'

const ORIGINAL = { ...process.env }

function reset() {
  delete process.env.JUDGE_QUEUE_DRIVER
  delete process.env.JUDGE_WORKER_ENABLED
  delete process.env.REDIS_URL
}

beforeEach(reset)
afterEach(() => {
  process.env = { ...ORIGINAL }
})

describe('getJudgeQueueDriver', () => {
  it('缺省为 memory（保持单容器行为不变）', () => {
    expect(getJudgeQueueDriver()).toBe('memory')
    expect(isRedisQueueDriver()).toBe(false)
  })

  it('显式 redis（大小写/空格不敏感）', () => {
    process.env.JUDGE_QUEUE_DRIVER = ' REDIS '
    expect(getJudgeQueueDriver()).toBe('redis')
    expect(isRedisQueueDriver()).toBe(true)
  })

  it('未知值回落 memory（不因拼错把评价队列切到不可用状态）', () => {
    process.env.JUDGE_QUEUE_DRIVER = 'redsi'
    expect(getJudgeQueueDriver()).toBe('memory')
  })
})

describe('isJudgeWorkerEnabled', () => {
  it('缺省为 true', () => {
    expect(isJudgeWorkerEnabled()).toBe(true)
  })

  it.each(['0', 'false', 'no', 'off', 'FALSE'])('%s 视为关闭', (v) => {
    process.env.JUDGE_WORKER_ENABLED = v
    expect(isJudgeWorkerEnabled()).toBe(false)
  })

  it('其它值视为开启', () => {
    process.env.JUDGE_WORKER_ENABLED = '1'
    expect(isJudgeWorkerEnabled()).toBe(true)
  })
})

describe('validateJudgeTopology', () => {
  it('默认 memory + worker：无错误无告警', () => {
    const r = validateJudgeTopology()
    expect(r.errors).toEqual([])
    expect(r.warnings).toEqual([])
  })

  it('redis 驱动但缺 REDIS_URL → error', () => {
    process.env.JUDGE_QUEUE_DRIVER = 'redis'
    const r = validateJudgeTopology()
    expect(r.errors.join()).toContain('REDIS_URL')
  })

  it('redis 驱动 + API 也开 worker → warning（拆分收益被削弱）', () => {
    process.env.JUDGE_QUEUE_DRIVER = 'redis'
    process.env.REDIS_URL = 'redis://127.0.0.1:6379'
    const r = validateJudgeTopology()
    expect(r.errors).toEqual([])
    expect(r.warnings.join()).toContain('JUDGE_WORKER_ENABLED')
  })

  it('memory 驱动 + 关闭 worker → warning（提交会永远 PENDING）', () => {
    process.env.JUDGE_WORKER_ENABLED = 'false'
    const r = validateJudgeTopology()
    expect(r.warnings.join()).toContain('PENDING')
  })

  it('推荐的拆分拓扑：redis + 关闭 worker 在 API 侧无告警', () => {
    process.env.JUDGE_QUEUE_DRIVER = 'redis'
    process.env.JUDGE_WORKER_ENABLED = 'false'
    process.env.REDIS_URL = 'redis://127.0.0.1:6379'
    const r = validateJudgeTopology()
    expect(r.errors).toEqual([])
    expect(r.warnings).toEqual([])
  })
})
