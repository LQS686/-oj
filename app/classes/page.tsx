/**
 * /classes - 班级列表（服务端取首屏数据）
 *
 * 改造要点（对照审查报告 P2-1）：
 *   - 之前整页是 client component：首屏骨架 + 客户端 `/api/classes` 往返；
 *   - 现在服务端直接读 `listClasses`，把首屏 24 条交给客户端视图。
 *
 * 筛选语义整理：原页面默认 `showMyClasses=true`，未登录时接口直接 401，
 * 页面只能显示空态。现在按登录态决定首屏筛选：
 *   - 已登录 → 我的班级（`myClasses=true`）
 *   - 未登录 → 公开班级（`myClasses=false`），用户仍可手动切到「我的班级」触发登录跳转
 *
 * 为什么 force-dynamic：依赖登录态与 cookies，且避免 `next build` 预渲染时连库。
 */
import type { Metadata } from 'next'
import { listClasses } from '@/lib/class/service'
import { resolveViewerFromCookies } from '@/lib/api/handler'
import { logger } from '@/lib/logger'
import ClassesView, { type ClassesInitialData } from './ClassesView'

export const dynamic = 'force-dynamic'

const PAGE_SIZE = 24

export const metadata: Metadata = {
  title: '班级',
  description: '加入班级、查看班级公告与作业，和同学一起训练。',
}

export default async function ClassesPage() {
  let initial: ClassesInitialData = {
    classes: [],
    totalPages: 1,
    showMyClasses: false,
    loaded: false,
  }

  try {
    const viewer = await resolveViewerFromCookies()
    const myClasses = Boolean(viewer)
    const result = await listClasses({
      page: 1,
      pageSize: PAGE_SIZE,
      search: '',
      myClasses,
      userId: viewer?.id,
    })

    initial = {
      // 业务层返回 Date，这里对齐 /api/classes 的 JSON 契约（ISO 字符串）
      classes: (result.classes ?? []).map((c) => ({
        ...c,
        createdAt: new Date(c.createdAt).toISOString(),
      })) as ClassesInitialData['classes'],
      totalPages: result.totalPages ?? 1,
      showMyClasses: myClasses,
      loaded: true,
    }
  } catch (err) {
    logger.error('班级列表服务端取数失败，降级为客户端加载', err)
  }

  return <ClassesView initial={initial} />
}
