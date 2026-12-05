/**
 * /training - 题单列表（服务端取首屏数据）
 *
 * 改造要点（对照审查报告 P2-1 的「列表页 SSR」）：
 *   - 之前整页是 client component：首屏只有骨架，要等 JS 下载 → hydrate → fetch 才出卡片；
 *   - 现在服务端直接读业务层（listPublicTrainingsAdvanced），把首屏 24 条序列化后交给客户端视图，
 *     客户端首屏即可渲染真实卡片；切换分类/翻页仍走客户端请求。
 *
 * 为什么 force-dynamic：本页依赖登录态（收藏分类、私有题单可见性）与 cookies，
 * 同时避免 `next build` 预渲染阶段连库。
 */
import type { Metadata } from 'next'
import { listPublicTrainingsAdvanced } from '@/lib/training/public-list'
import { resolveViewerFromCookies } from '@/lib/api/handler'
import { logger } from '@/lib/logger'
import TrainingListView, { type TrainingListInitialData } from './TrainingListView'

export const dynamic = 'force-dynamic'

const PAGE_SIZE = 24

export const metadata: Metadata = {
  title: '题单',
  description: '按官方题单、竞赛真题与收藏分类浏览训练题单，跟踪每份题单的完成进度。',
}

export default async function TrainingPage() {
  let initial: TrainingListInitialData = { items: [], total: 0, totalPages: 1, loaded: false }

  try {
    // 登录用户额外可见自己创建的私有/草稿题单（与 /api/trainings 语义一致）
    const viewer = await resolveViewerFromCookies()
    const data = await listPublicTrainingsAdvanced(1, PAGE_SIZE, {
      categoryType: 'official',
      userId: viewer?.id ?? null,
    })

    // 业务层返回 Date 对象，这里对齐 /api/trainings 的 JSON 契约（ISO 字符串）
    initial = {
      items: data.items.map((t) => ({
        ...t,
        createdAt: new Date(t.createdAt).toISOString(),
        updatedAt: t.updatedAt ? new Date(t.updatedAt).toISOString() : undefined,
      })) as TrainingListInitialData['items'],
      total: data.total,
      totalPages: data.totalPages,
      loaded: true,
    }
  } catch (err) {
    // 服务端取数失败不阻塞页面：交回客户端首屏自行请求（loaded=false）
    logger.error('题单列表服务端取数失败，降级为客户端加载', err)
  }

  return <TrainingListView initial={initial} />
}
