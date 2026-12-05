/**
 * /rank - 排行榜（服务端取首屏数据）
 *
 * 改造要点（对照审查报告 P2-1）：
 *   - 之前整页是 client component：首屏要等 JS 下载 → hydrate → `/api/rankings` 往返才出榜单；
 *   - 现在服务端直接读 `listRankingByPeriod('total', 1, 50)`，把首屏 50 条交给客户端视图，
 *     首屏即可渲染真实排名；切周期 / 滚动加载 / socket 刷新仍走客户端。
 *
 * 为什么 force-dynamic：榜单随提交实时变化，且「我的排名」依赖登录态；
 * 同时避免 `next build` 预渲染阶段连库。
 */
import type { Metadata } from 'next'
import { listRankingByPeriod } from '@/lib/ranking/service'
import { logger } from '@/lib/logger'
import RankView, { type RankInitialData } from './RankView'

export const dynamic = 'force-dynamic'

const PAGE_SIZE = 50

export const metadata: Metadata = {
  title: '排行榜',
  description: '按解题数查看总榜、月榜、周榜与日榜排名。',
}

export default async function RankPage() {
  let initial: RankInitialData = { users: [], totalPages: 1, loaded: false }

  try {
    const data = await listRankingByPeriod('total', 1, PAGE_SIZE)
    initial = {
      users: data.users,
      totalPages: data.pagination.totalPages,
      loaded: true,
    }
  } catch (err) {
    // 取数失败不阻塞页面：交回客户端首屏自行请求（loaded=false）
    logger.error('排行榜服务端取数失败，降级为客户端加载', err)
  }

  return <RankView initial={initial} />
}
