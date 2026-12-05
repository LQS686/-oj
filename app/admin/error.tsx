'use client'

/**
 * 后台局部错误边界。
 *
 * 为什么必须有：app/admin 只有 loading.tsx 而没有 error.tsx，
 * 后台任一子组件抛错会一路冒泡到 app/error.tsx，把整个后台（含侧边导航）
 * 替换成全站错误页，管理员只能整页刷新重进。
 *
 * 这一层只替换内容区，保留布局与导航，并提供「重试」与「回后台首页」。
 */
import { useEffect } from 'react'
import Link from 'next/link'
import { AlertCircle, RefreshCw, LayoutDashboard } from 'lucide-react'
import { logger } from '@/lib/logger'

export default function AdminError({
  error,
  reset,
}: {
  error: Error & { digest?: string }
  reset: () => void
}) {
  useEffect(() => {
    logger.error('Admin section error caught', error)
  }, [error])

  return (
    <div className="flex items-center justify-center px-4 py-16">
      <div className="text-center max-w-md">
        <div className="w-16 h-16 rounded-lg bg-error/10 flex items-center justify-center mx-auto mb-5">
          <AlertCircle className="w-8 h-8 text-error" />
        </div>
        <h1 className="text-section-title text-foreground mb-3">后台页面出错了</h1>
        <p className="text-muted-foreground mb-6">
          这一块内容加载失败，其余功能不受影响。可以重试，或回到后台首页。
        </p>
        {error.digest && (
          <p className="text-xs text-muted-foreground/70 font-mono mb-6">
            错误编号：{error.digest}
          </p>
        )}
        <div className="flex flex-col sm:flex-row gap-3 justify-center">
          <button onClick={reset} className="btn btn-primary inline-flex items-center gap-2">
            <RefreshCw className="w-4 h-4" />
            重试
          </button>
          <Link href="/admin" className="btn btn-outline inline-flex items-center gap-2">
            <LayoutDashboard className="w-4 h-4" />
            后台首页
          </Link>
        </div>
      </div>
    </div>
  )
}
