'use client'

/**
 * 竞赛列表视图（客户端）。
 *
 * 拆分原因：页面本身改成 server component，在服务端取好首屏数据传进来，
 * 客户端不再「先渲染骨架 → 再 fetch」。筛选/翻页仍然走客户端请求。
 *
 * 首屏不重复请求的关键：`skipFirstFetch` 在初次挂载时跳过 effect，
 * 只有筛选条件真的变化（activeTab / page / keyword）才发请求。
 */
import { useState, useMemo, useCallback, useEffect, useRef, Suspense } from 'react'
import { useDeferredEffect } from '@/hooks/useDeferredEffect'
import { Trophy, Plus, AlertCircle, ChevronLeft, ChevronRight } from 'lucide-react'
import { useRouter, useSearchParams } from 'next/navigation'
import { useUser } from '@/contexts/UserContext'
import { canCreateContest } from '@/lib/permissions'
import { fetchWithCookie } from '@/lib/api/base'
import { useWallClock } from '@/hooks/useWallClock'
import {
  EducationalPageShell,
  ListEmptyState,
  RouteSuspenseFallback,
  ListToolbar,
  ListToolbarTabs,
} from '@/components/common'
import CreateContestModal from '@/components/contest/CreateContestModal'
import ContestCard, { type ContestCardData } from '@/components/contest/ContestCard'

const PAGE_SIZE = 12

const CONTEST_GRID_CLASS = 'grid grid-cols-1 lg:grid-cols-2 gap-4 mb-6'

export interface ContestsInitialData {
  contests: ContestCardData[]
  pagination: { page: number; limit: number; total: number; totalPages: number }
}

function ContestsPageContent({ initialData }: { initialData?: ContestsInitialData }) {
  const router = useRouter()
  const searchParams = useSearchParams()
  const { user } = useUser()
  const [contests, setContests] = useState<ContestCardData[]>(initialData?.contests ?? [])
  const [loading, setLoading] = useState(!initialData)
  const [error, setError] = useState<string | null>(null)
  const [activeTab, setActiveTab] = useState<'all' | 'ongoing' | 'upcoming' | 'ended'>('all')
  const [keywordInput, setKeywordInput] = useState('')
  const [keyword, setKeyword] = useState('')
  const [page, setPage] = useState(initialData?.pagination.page ?? 1)
  const [totalPages, setTotalPages] = useState(initialData?.pagination.totalPages ?? 1)
  const [total, setTotal] = useState(initialData?.pagination.total ?? 0)
  const [createOpen, setCreateOpen] = useState(false)
  const [editContestId, setEditContestId] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null
    return new URLSearchParams(window.location.search).get('edit')
  })
  /** 首屏已有服务端数据：跳过第一次 effect 请求 */
  const skipFirstFetch = useRef(Boolean(initialData))

  const canCreate = canCreateContest(user)

  // 纯派生：不在 render/useMemo 里调 Date.now；列表非「已结束」且有赛程则开墙钟
  const needsLiveClock = useMemo(
    () =>
      activeTab !== 'ended' && contests.some((c) => Number.isFinite(new Date(c.endTime).getTime())),
    [contests, activeTab]
  )
  const nowMs = useWallClock(needsLiveClock)

  const fetchContests = useCallback(async () => {
    try {
      setLoading(true)
      setError(null)

      const statusParam = activeTab === 'all' ? '' : `&status=${activeTab}`
      const keywordParam = keyword ? `&keyword=${encodeURIComponent(keyword)}` : ''
      const response = await fetchWithCookie(
        `/api/contests?page=${page}&limit=${PAGE_SIZE}${statusParam}${keywordParam}`,
        {
          cache: 'no-store',
          headers: {
            Pragma: 'no-cache',
            'Cache-Control': 'no-cache',
          },
        }
      )
      const data = await response.json()

      if (data.success) {
        setContests(data.data.contests || [])
        setTotal(data.data.pagination?.total || 0)
        setTotalPages(
          data.data.pagination?.totalPages ||
            Math.ceil((data.data.pagination?.total || 0) / PAGE_SIZE) ||
            1
        )
      } else {
        setError(data.error || '获取竞赛列表失败')
        setContests([])
        setTotal(0)
        setTotalPages(1)
      }
    } catch (err) {
      console.error('获取竞赛列表失败:', err)
      setError('网络错误，获取竞赛列表失败')
      setContests([])
      setTotal(0)
      setTotalPages(1)
    } finally {
      setLoading(false)
    }
  }, [activeTab, page, keyword])

  useDeferredEffect(() => {
    if (skipFirstFetch.current) {
      skipFirstFetch.current = false
      return
    }
    void fetchContests()
  }, [fetchContests])

  // 搜索防抖：避免每个按键都触发一次列表请求
  useEffect(() => {
    const timer = setTimeout(() => {
      setKeyword(keywordInput.trim())
      setPage(1)
    }, 300)
    return () => clearTimeout(timer)
  }, [keywordInput])

  useDeferredEffect(() => {
    if (searchParams.get('create') === '1' && user && canCreate) {
      setCreateOpen(true)
      setEditContestId(null)
    }
    const editId = searchParams.get('edit')
    if (editId && user && canCreate) {
      setEditContestId(editId)
      setCreateOpen(false)
    }
    if ((searchParams.get('create') === '1' || editId) && user && canCreate) {
      router.replace('/contests', { scroll: false })
    }
  }, [searchParams, user, router, canCreate])

  const handleTabChange = (tab: typeof activeTab) => {
    setActiveTab(tab)
    setPage(1)
  }

  const renderContent = () => {
    if (loading) {
      return (
        <div className={CONTEST_GRID_CLASS}>
          {Array.from({ length: 4 }).map((_, i) => (
            <div
              key={i}
              className="card-static border border-border animate-pulse min-h-[11.5rem] p-4"
            >
              <div className="flex gap-2 mb-3">
                <div className="w-4 h-4 rounded bg-muted" />
                <div className="w-12 h-5 rounded-full bg-muted" />
                <div className="w-14 h-5 rounded-full bg-muted" />
              </div>
              <div className="h-5 w-2/3 rounded bg-muted mb-2" />
              <div className="h-3 w-full rounded bg-muted mb-1" />
              <div className="h-3 w-4/5 rounded bg-muted mb-4" />
              <div className="h-3 w-1/2 rounded bg-muted mb-2" />
              <div className="h-1 w-full rounded bg-muted mb-3" />
              <div className="flex gap-3">
                <div className="h-3 w-16 rounded bg-muted" />
                <div className="h-3 w-12 rounded bg-muted" />
                <div className="h-3 w-12 rounded bg-muted" />
              </div>
            </div>
          ))}
        </div>
      )
    }

    if (error) {
      return (
        <ListEmptyState
          icon={AlertCircle}
          tone="error"
          title={error}
          action={
            <button
              type="button"
              onClick={() => void fetchContests()}
              className="btn-primary btn btn-sm"
            >
              重试
            </button>
          }
        />
      )
    }

    if (contests.length === 0) {
      return (
        <ListEmptyState
          icon={Trophy}
          title="暂无竞赛"
          description={
            keyword
              ? '没有匹配的竞赛，试试其他关键词'
              : activeTab === 'all'
                ? '还没有公开竞赛'
                : '当前筛选条件下没有竞赛'
          }
          action={
            canCreate && activeTab === 'all' && !keyword ? (
              <button
                type="button"
                onClick={() => setCreateOpen(true)}
                className="btn-primary btn btn-sm"
              >
                <Plus className="w-4 h-4" />
                创建竞赛
              </button>
            ) : undefined
          }
        />
      )
    }

    return (
      <>
        <div className={`${CONTEST_GRID_CLASS} animate-fadeIn`}>
          {contests.map((contest) => (
            <ContestCard key={contest.id} contest={contest} nowMs={nowMs} />
          ))}
        </div>

        {totalPages > 1 && (
          <div className="flex items-center justify-center gap-2 pb-2">
            <button
              type="button"
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              disabled={page === 1}
              className="btn-ghost btn btn-sm disabled:opacity-40"
              aria-label="上一页"
            >
              <ChevronLeft className="w-5 h-5" />
            </button>
            <span className="text-sm text-muted-foreground tabular-nums px-2">
              {page} / {totalPages}
              {total > 0 ? (
                <span className="ml-2 text-muted-foreground/70">共 {total} 场</span>
              ) : null}
            </span>
            <button
              type="button"
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              disabled={page === totalPages}
              className="btn-ghost btn btn-sm disabled:opacity-40"
              aria-label="下一页"
            >
              <ChevronRight className="w-5 h-5" />
            </button>
          </div>
        )}
      </>
    )
  }

  return (
    <EducationalPageShell
      title="竞赛"
      icon={Trophy}
      iconClassName="bg-accent text-white"
      actions={
        canCreate ? (
          <button type="button" onClick={() => setCreateOpen(true)} className="btn-primary btn">
            <Plus className="w-5 h-5" />
            创建竞赛
          </button>
        ) : undefined
      }
      toolbar={
        <ListToolbar
          search={{
            value: keywordInput,
            onChange: setKeywordInput,
            placeholder: '搜索竞赛标题或简介...',
          }}
          trailing={
            <ListToolbarTabs
              ariaLabel="竞赛状态"
              value={activeTab}
              onChange={(key) => handleTabChange(key as typeof activeTab)}
              items={[
                { key: 'all', label: '全部' },
                { key: 'ongoing', label: '进行中' },
                { key: 'upcoming', label: '即将开始' },
                { key: 'ended', label: '已结束' },
              ]}
            />
          }
        />
      }
    >
      {renderContent()}
      <CreateContestModal
        open={createOpen || !!editContestId}
        contestId={editContestId}
        onClose={() => {
          setCreateOpen(false)
          setEditContestId(null)
        }}
        onCreated={() => {
          setPage(1)
          void fetchContests()
        }}
        onSaved={() => void fetchContests()}
      />
    </EducationalPageShell>
  )
}

export default function ContestsView({ initialData }: { initialData?: ContestsInitialData }) {
  return (
    <Suspense fallback={<RouteSuspenseFallback label="加载中..." />}>
      <ContestsPageContent initialData={initialData} />
    </Suspense>
  )
}
