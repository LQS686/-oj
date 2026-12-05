/**
 * /contests - 竞赛列表（服务端取首屏数据）
 *
 * 改造要点（对照审查报告 §六 P2-1）：
 *   - 之前整页是 client component：首屏只有骨架，数据要等 JS 下载 → hydrate → fetch；
 *   - 现在在服务端直接读业务层并把结果序列化后交给客户端视图，
 *     客户端首屏即可渲染真实卡片，筛选/翻页仍走客户端请求。
 *
 * 为什么 force-dynamic：本页依赖登录态（isRegistered 标记）与 cookies，
 * 同时必须避免 `next build` 阶段尝试预渲染时连数据库。
 */
import type { Metadata } from 'next'
import { listPublicContests } from '@/lib/contest/service'
import { resolveViewerFromCookies } from '@/lib/api/handler'
import { logger } from '@/lib/logger'
import ContestsView, { type ContestsInitialData } from './ContestsView'

export const dynamic = 'force-dynamic'

const PAGE_SIZE = 12

export const metadata: Metadata = {
  title: '竞赛',
  description: '查看进行中、即将开始与已结束的编程竞赛，报名参赛并查看实时榜单。',
}

export default async function ContestsPage() {
  let initialData: ContestsInitialData | undefined

  try {
    // 登录用户附带 isRegistered；未登录也能拿到公开列表
    const viewer = await resolveViewerFromCookies()
    const data = await listPublicContests({ page: 1, limit: PAGE_SIZE }, viewer?.id)

    // 业务层返回 Date 对象，这里对齐 /api/contests 的 JSON 契约（ISO 字符串）
    initialData = {
      contests: data.contests.map((c) => ({
        ...c,
        startTime: new Date(c.startTime).toISOString(),
        endTime: new Date(c.endTime).toISOString(),
      })),
      pagination: {
        page: data.pagination.page,
        limit: data.pagination.limit,
        total: data.pagination.total,
        totalPages: data.pagination.totalPages,
      },
    }
  } catch (err) {
    // 首屏取数失败不阻断页面：降级为客户端请求（视图会自己再拉一次并展示错误/重试）
    logger.warn('竞赛列表服务端预取失败，降级为客户端拉取', {
      error: err instanceof Error ? err.message : String(err),
    })
  }

  return <ContestsView initialData={initialData} />
}
