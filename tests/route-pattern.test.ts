import { describe, it, expect } from 'vitest'
import { apiRoutePattern } from '@/lib/http/route-pattern'

describe('apiRoutePattern', () => {
  it('ObjectId 段被归一到 :objectId（限流按路由模板分桶）', () => {
    expect(apiRoutePattern('/api/problems/0123456789abcdef01234567')).toBe(
      '/api/problems/:objectId'
    )
    expect(apiRoutePattern('/api/contests/0123456789abcdef01234567/submissions')).toBe(
      '/api/contests/:objectId/submissions'
    )
  })

  it('纯数字段被归一到 :number', () => {
    expect(apiRoutePattern('/api/submissions/123')).toBe('/api/submissions/:number')
  })

  it('固定路径保持不变（避免把静态段误伤成模板）', () => {
    expect(apiRoutePattern('/api/submissions')).toBe('/api/submissions')
    expect(apiRoutePattern('/api/admin/problems/import')).toBe('/api/admin/problems/import')
    expect(apiRoutePattern('/api/health/db')).toBe('/api/health/db')
  })

  it('非 ObjectId 的短十六进制字符串不被误判', () => {
    expect(apiRoutePattern('/api/tags/abc123')).toBe('/api/tags/abc123')
  })

  it('同一路由的不同 id 归一到同一个 key（原实现按真实 pathname 分桶会被枚举绕过）', () => {
    const a = apiRoutePattern('/api/problems/0123456789abcdef01234567')
    const b = apiRoutePattern('/api/problems/fedcba9876543210fedcba98')
    expect(a).toBe(b)
  })

  it('空路径回退为 /', () => {
    expect(apiRoutePattern('')).toBe('/')
  })
})
