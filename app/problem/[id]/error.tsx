'use client'

/**
 * 题目详情局部错误边界。
 *
 * 题目页会并发请求题面、提交记录、题解、统计；任一失败都会让整页抛错。
 * 没有局部边界时会被 app/error.tsx 整站替换（连题库导航都没了）。
 */
import { useEffect } from 'react'
import Link from 'next/link'
import { AlertCircle, RefreshCw, ListChecks } from 'lucide-react'
import { logger } from '@/lib/logger'

export default function ProblemError({
  error,
  reset,
}: {
  error: Error & { digest?: string }
  reset: () => void
}) {
  useEffect(() => {
    logger.error('Problem page error caught', error)
  }, [error])

  return (
    <div className="flex items-center justify-center px-4 py-16">
      <div className="text-center max-w-md">
        <div className="w-16 h-16 rounded-lg bg-error/10 flex items-center justify-center mx-auto mb-5">
          <AlertCircle className="w-8 h-8 text-error" />
        </div>
        <h1 className="text-section-title text-foreground mb-3">题目页面出错了</h1>
        <p className="text-muted-foreground mb-6">
          题目可能已被删除、设为不可见，或数据加载失败。可以重试，或回到题库。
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
          <Link href="/problems" className="btn btn-outline inline-flex items-center gap-2">
            <ListChecks className="w-4 h-4" />
            返回题库
          </Link>
        </div>
      </div>
    </div>
  )
}
