/**
 * tests/alerting.test.ts
 * 告警器的冷却、开关与 payload 形状（不依赖网络：注入假 transport）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import {
  dispatchAlert,
  isAlertingEnabled,
  resetAlertState,
  setAlertTransport,
  type Alert,
} from '@/lib/observability/alerts'

const ALERT: Alert = {
  key: 'sandbox-disabled',
  severity: 'warning',
  title: '评测沙箱未启用',
  message: '仅 ulimit',
  details: { mode: 'none' },
}

describe('告警 webhook', () => {
  const originalUrl = process.env.ALERT_WEBHOOK_URL
  const originalCooldown = process.env.ALERT_COOLDOWN_MS

  beforeEach(() => {
    resetAlertState()
    process.env.ALERT_WEBHOOK_URL = 'http://127.0.0.1:9/hook'
    delete process.env.ALERT_COOLDOWN_MS
  })

  afterEach(() => {
    resetAlertState()
    if (originalUrl === undefined) delete process.env.ALERT_WEBHOOK_URL
    else process.env.ALERT_WEBHOOK_URL = originalUrl
    if (originalCooldown === undefined) delete process.env.ALERT_COOLDOWN_MS
    else process.env.ALERT_COOLDOWN_MS = originalCooldown
  })

  it('未配置 URL 时不发送', async () => {
    delete process.env.ALERT_WEBHOOK_URL
    expect(isAlertingEnabled()).toBe(false)
    let called = 0
    const result = await dispatchAlert(ALERT, {
      send: async () => {
        called++
        return 200
      },
    })
    expect(result).toBe('disabled')
    expect(called).toBe(0)
  })

  it('发送成功时返回 sent，payload 含 text/title/severity', async () => {
    let captured: unknown = null
    const result = await dispatchAlert(ALERT, {
      send: async (_url, payload) => {
        captured = payload
        return 200
      },
    })
    expect(result).toBe('sent')
    const p = captured as { text: string; title: string; severity: string; key: string }
    expect(p.text).toContain('【大山OJ】')
    expect(p.text).toContain('评测沙箱未启用')
    expect(p.title).toBe(ALERT.title)
    expect(p.severity).toBe('warning')
    expect(p.key).toBe(ALERT.key)
  })

  it('冷却期内同一 key 只发一次，不同 key 不受影响', async () => {
    let sent = 0
    const send = async () => {
      sent++
      return 200
    }
    expect(await dispatchAlert(ALERT, { send, now: 1_000_000 })).toBe('sent')
    expect(await dispatchAlert(ALERT, { send, now: 1_000_000 + 60_000 })).toBe('throttled')
    expect(sent).toBe(1)

    const other: Alert = { ...ALERT, key: 'queue-lag' }
    expect(await dispatchAlert(other, { send, now: 1_000_000 + 60_000 })).toBe('sent')
    expect(sent).toBe(2)
  })

  it('冷却期满后再次发送', async () => {
    let sent = 0
    const send = async () => {
      sent++
      return 200
    }
    const now = 2_000_000
    expect(await dispatchAlert(ALERT, { send, now })).toBe('sent')
    expect(await dispatchAlert(ALERT, { send, now: now + 16 * 60_000 })).toBe('sent')
    expect(sent).toBe(2)
  })

  it('接收端返回 5xx 记为 failed，且仍进入冷却（避免刷屏）', async () => {
    const result = await dispatchAlert(ALERT, { send: async () => 500, now: 3_000_000 })
    expect(result).toBe('failed')
    const again = await dispatchAlert(ALERT, { send: async () => 200, now: 3_000_001 })
    expect(again).toBe('throttled')
  })

  it('transport 抛错不向外传播', async () => {
    const result = await dispatchAlert(ALERT, {
      send: async () => {
        throw new Error('connection refused')
      },
      now: 4_000_000,
    })
    expect(result).toBe('failed')
  })

  it('setAlertTransport 生效，且 reset 后清空', async () => {
    let called = 0
    setAlertTransport(async () => {
      called++
      return 204
    })
    expect(await dispatchAlert(ALERT, { now: 5_000_000 })).toBe('sent')
    expect(called).toBe(1)

    resetAlertState()
    let calledAfterReset = 0
    setAlertTransport(async () => {
      calledAfterReset++
      return 200
    })
    expect(await dispatchAlert(ALERT, { now: 6_000_000 })).toBe('sent')
    expect(calledAfterReset).toBe(1)
  })
})
