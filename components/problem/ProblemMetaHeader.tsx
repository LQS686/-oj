'use client'

/**
 * 题目元信息头部（作业详情页：渲染于代码编辑器顶部）
 * 默认紧凑单行：时限 / 内存 / 难度；标签始终完整展开，超出自动换行。
 */
import { Timer, MemoryStick } from 'lucide-react'
import { getDifficultyClass } from '@/lib/status'

export interface ProblemMetaHeaderProps {
  timeLimit: number
  memoryLimit: number
  tags?: string[]
  difficulty?: string
  /** 竞赛等场景：仅展示时限/内存 */
  hideDifficultyAndTags?: boolean
}

export default function ProblemMetaHeader({
  timeLimit,
  memoryLimit,
  tags,
  difficulty,
  hideDifficultyAndTags = false,
}: ProblemMetaHeaderProps) {
  const showDifficulty = !hideDifficultyAndTags && !!difficulty
  const hasTags = !hideDifficultyAndTags && Array.isArray(tags) && tags.length > 0

  return (
    <div className="px-4 py-2.5 space-y-1.5 bg-muted/30">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1">
          <Timer className="w-3.5 h-3.5" />
          {timeLimit}ms
        </span>
        <span className="inline-flex items-center gap-1">
          <MemoryStick className="w-3.5 h-3.5" />
          {memoryLimit}MB
        </span>
        {showDifficulty && (
          <span className={`difficulty-tag ${getDifficultyClass(difficulty!)}`}>{difficulty}</span>
        )}
      </div>

      {hasTags && (
        <div className="flex flex-wrap items-center gap-1">
          {tags!.map((tag) => (
            <span
              key={tag}
              className="inline-flex items-center px-1.5 py-0.5 rounded text-xs bg-muted/60 text-muted-foreground"
            >
              {tag}
            </span>
          ))}
        </div>
      )}
    </div>
  )
}
