import { describe, it, expect } from 'vitest'
import { reportCreateSchema } from '@/lib/schemas/report'

const valid = {
  targetType: 'SOLUTION' as const,
  targetId: '0123456789abcdef01234567',
  reason: '垃圾广告' as const,
}

describe('reportCreateSchema', () => {
  it('接受合法请求体', () => {
    const r = reportCreateSchema.safeParse(valid)
    expect(r.success).toBe(true)
  })

  it('detail 传数字时拒绝（否则服务层 trim() 会抛 TypeError，进而触发全站熔断）', () => {
    const r = reportCreateSchema.safeParse({ ...valid, detail: 123 })
    expect(r.success).toBe(false)
  })

  it('detail 超长时拒绝', () => {
    const r = reportCreateSchema.safeParse({ ...valid, detail: 'x'.repeat(501) })
    expect(r.success).toBe(false)
  })

  it('targetId 非 ObjectId 时拒绝', () => {
    const r = reportCreateSchema.safeParse({ ...valid, targetId: '../../etc/passwd' })
    expect(r.success).toBe(false)
  })

  it('targetType / reason 必须在白名单内', () => {
    expect(reportCreateSchema.safeParse({ ...valid, targetType: 'USER' }).success).toBe(false)
    expect(reportCreateSchema.safeParse({ ...valid, reason: '随便写' }).success).toBe(false)
  })

  it('拒绝未知字段（strict），避免 mass assignment', () => {
    const r = reportCreateSchema.safeParse({ ...valid, status: 'approved' })
    expect(r.success).toBe(false)
  })

  it('detail 为空字符串时按可选处理', () => {
    const r = reportCreateSchema.safeParse({ ...valid, detail: '' })
    expect(r.success).toBe(true)
  })
})
