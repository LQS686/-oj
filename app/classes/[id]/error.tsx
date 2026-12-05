'use client'

/**
 * 班级工作区局部错误边界。
 *
 * 班级详情页（成员 / 作业 / 笔记 / 统计）是单页多请求的结构，
 * 任一请求失败都可能连带整个 page 抛错。没有局部边界时会被 app/error.tsx
 * 整站替换，用户丢掉当前班级上下文；这里只替换工作区内容并保留导航。
 */
import { useEffect } from 'react'
import Link from 'next/link'
import { AlertCircle, RefreshCw, Users } from 'lucide-react'
import { logger } from '@/lib/logger'

export default function ClassError({
  error,
  reset,
}: {
  error: Error & { digest?: string }
  reset: () => void
}) {
  useEffect(() => {
    logger.error('Class workspace error caught', error)
  }, [error])

  return (
    <div className="flex items-center justify-center px-4 py-16">
      <div className="text-center max-w-md">
        <div className="w-16 h-16 rounded-lg bg-error/10 flex items-center justify-center mx-auto mb-5">
          <AlertCircle className="w-8 h-8 text-error" />
        </div>
        <h1 className="text-section-title text-foreground mb-3">班级页面出错了</h1>
        <p className="text-muted-foreground mb-6">
          可能是数据加载失败或权限刚发生变化。可以重试，或回到班级列表。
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
          <Link href="/classes" className="btn btn-outline inline-flex items-center gap-2">
            <Users className="w-4 h-4" />
            班级列表
          </Link>
        </div>
      </div>
    </div>
  )
}
