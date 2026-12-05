/**
 * 端到端冒烟测试（默认跳过）
 *
 * 这些用例需要**已启动的真实服务**（含 MongoDB/Redis），因此不能在 CI 的纯单测阶段跑。
 * 旧实现有三个问题：
 *   1. 硬编码 baseURL 为 3000（注释却写 3001），且未导出任何跳过条件；
 *   2. 期待管理员专属的 `/api/health/db` 匿名返回 200（实际 401）；
 *   3. 期待 `/api/auth/register` 恒返回 201（站点关闭注册时会 403）。
 *
 * 现在改为「按环境变量启用」：
 *   API_TEST_BASE_URL=http://localhost:3000 npx vitest run tests/api.test.ts
 * 未设置该变量时整个文件被 skip，既不会误报失败，也保留了这份冒烟用例的价值。
 *
 * 注意：vitest.config.ts 默认把本文件排除在 `npm test` 之外，这里再加一层 skipIf，
 * 保证即使有人在本地直接跑本文件也不会因为服务未启动而「假红」。
 */
import { describe, it, expect } from 'vitest'
import request from 'supertest'

const baseURL = process.env.API_TEST_BASE_URL || 'http://localhost:3000'
const enabled = Boolean(process.env.API_TEST_BASE_URL)
const agent = request(baseURL)

describe.skipIf(!enabled)('API smoke (needs running server)', () => {
  describe('Health', () => {
    it('存活探针匿名返回 200', async () => {
      const response = await agent.get('/api/health')
      expect(response.status).toBe(200)
      expect(response.body?.success).toBe(true)
    })

    it('DB 健康检查需要管理员（匿名 401）', async () => {
      // 该路由是 withApi.admin：匿名访问必须 401，而不是 200
      const response = await agent.get('/api/health/db')
      expect(response.status).toBe(401)
    })
  })

  describe('Public read', () => {
    it('题库列表可匿名访问', async () => {
      const response = await agent.get('/api/problems')
      expect(response.status).toBe(200)
    })

    it('榜单可匿名访问', async () => {
      const response = await agent.get('/api/rankings')
      expect(response.status).toBe(200)
    })
  })

  describe('Auth baseline', () => {
    it('默认弱口令 admin/admin123 不存在（必须 401）', async () => {
      const response = await agent
        .post('/api/auth/login')
        .send({ email: 'admin@admin.com', password: 'admin123' })
      expect(response.status).toBe(401)
    })

    it('写接口缺少 CSRF 时被拒绝（403）', async () => {
      // 双提交 Cookie 缺失 → middleware 直接 403 CSRF_INVALID/REJECTED
      const response = await agent.post('/api/submissions').send({ problemId: 'x' })
      expect([403, 401]).toContain(response.status)
    })
  })
})
