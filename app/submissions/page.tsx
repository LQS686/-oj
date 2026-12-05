/**
 * /submissions - 提交记录（服务端取首屏数据）
 *
 * 改造要点（对照审查报告 P2-1）：
 *   - 之前整页是 client component：首屏要等 hydration + `/api/submissions` 往返；
 *   - 现在服务端直接读 `listSubmissionsAdvanced`，把首屏 20 条交给客户端视图。
 *
 * 三种首屏语义（本页最容易出错的地方）：
 *   1. 未登录访问通用列表 → 服务端直接 `redirect` 到登录页（与原客户端行为一致，且少一次闪烁）
 *   2. 普通用户 → 首屏只取自己的提交（`userId = viewer.id`，不能靠客户端参数）
 *   3. 管理员 → 首屏取全站提交（不带 userId）
 *   另外 `?assignmentId=&classId=`（班级作业视图）允许未登录访问，且数据口径不同，
 *   这种情况不预取，交回客户端（`loaded: false`），避免两套口径混在一起。
 */
import type { Metadata } from 'next'
import { redirect } from 'next/navigation'
import { listSubmissionsAdvanced } from '@/lib/submission/service'
import { resolveViewerFromCookies } from '@/lib/api/handler'
import { canAccessAdmin } from '@/lib/permissions'
import { loginPath } from '@/lib/navigation'
import { logger } from '@/lib/logger'
import SubmissionsView, { type SubmissionsInitialData } from './SubmissionsView'

export const dynamic = 'force-dynamic'

const PAGE_SIZE = 20

export const metadata: Metadata = {
  title: '提交记录',
  description: '查看自己的评测记录与代码，管理员可查看全站提交并检索。',
}

type SearchParams = Record<string, string | string[] | undefined>

function first(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? ''
  return value ?? ''
}

export default async function SubmissionsPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>
}) {
  const sp = await searchParams
  const assignmentId = first(sp.assignmentId)
  const classId = first(sp.classId)
  const problemId = first(sp.problemId)
  const status = first(sp.status)

  // 班级作业视图：允许未登录，数据口径不同 → 交回客户端
  if (assignmentId && classId) {
    return <SubmissionsView initial={{ submissions: [], total: 0, totalPages: 1, loaded: false }} />
  }

  const viewer = await resolveViewerFromCookies()
  if (!viewer) {
    // 与原客户端 useEffect 里的跳转保持一致（保留回跳地址）
    const qs = new URLSearchParams()
    for (const [k, v] of Object.entries(sp)) {
      if (typeof v === 'string' && v) qs.set(k, v)
    }
    const suffix = qs.toString() ? `?${qs.toString()}` : ''
    redirect(loginPath(`/submissions${suffix}`))
  }

  let initial: SubmissionsInitialData = { submissions: [], total: 0, totalPages: 1, loaded: false }

  try {
    const isAdmin = canAccessAdmin(viewer)
    const data = await listSubmissionsAdvanced(1, PAGE_SIZE, {
      problemId: problemId || undefined,
      // 普通用户强制只看自己：服务端必须自己定这个参数，不能信任客户端
      userId: isAdmin ? undefined : viewer.id,
      status: status || undefined,
    })

    initial = {
      // 业务层返回 Date，这里对齐 /api/submissions 的 JSON 契约（ISO 字符串）
      submissions: (data.submissions ?? []).map((s) => ({
        ...s,
        submittedAt: new Date(s.submittedAt).toISOString(),
      })) as SubmissionsInitialData['submissions'],
      total: data.pagination?.total ?? 0,
      totalPages: data.pagination?.totalPages ?? 1,
      loaded: true,
    }
  } catch (err) {
    logger.error('提交记录服务端取数失败，降级为客户端加载', err)
  }

  return <SubmissionsView initial={initial} />
}
