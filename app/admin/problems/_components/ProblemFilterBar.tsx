'use client'

import { useState } from 'react'
import { Search, ChevronDown, Check, X, RotateCcw } from 'lucide-react'
import Dropdown from '@/components/common/Dropdown'
import { FilterBar } from '@/components/admin'
import { DIFFICULTIES } from '@/lib/constants'
import { getDifficultyClass } from '@/lib/status'
import { countActiveFilters, type ProblemFilters } from '../_utils'

interface ProblemFilterBarProps {
  filters: ProblemFilters
  onFiltersChange: (patch: Partial<ProblemFilters>) => void
  onReset: () => void
  allTags: string[]
  allSources: string[]
}

interface MultiSelectDropdownProps {
  label: string
  options: string[]
  selected: string[]
  onChange: (newSelected: string[]) => void
  placeholder?: string
}

/**
 * 多选下拉组件（内部组件，不导出）。
 *
 * - 触发器显示 "全部 X" 或 "已选 N 个"
 * - 下拉内支持实时搜索过滤
 * - 选项为开关按钮（aria-pressed 暴露选中态），点击切换选中但不关闭下拉
 * - 已选项以 chip 形式展示在触发器下方，chip 上 X 可移除
 *
 * 浮层复用共享 Dropdown（role="dialog"）：因为内含搜索输入框，
 * 所以不劫持 Tab / 方向键，点输入框或选项也不会关闭浮层。
 */
function MultiSelectDropdown({
  label,
  options,
  selected,
  onChange,
  placeholder,
}: MultiSelectDropdownProps) {
  const [query, setQuery] = useState('')

  const filteredOptions = options.filter((o) => o.toLowerCase().includes(query.toLowerCase()))

  const toggleOption = (opt: string) => {
    if (selected.includes(opt)) {
      onChange(selected.filter((s) => s !== opt))
    } else {
      onChange([...selected, opt])
    }
  }

  const removeOption = (_opt: string, e: React.MouseEvent) => {
    e.stopPropagation()
    onChange([])
  }

  return (
    <Dropdown
      role="dialog"
      label={label}
      className="w-64 max-w-[calc(100vw-2rem)] max-h-72 p-0 z-[60]"
      onOpenChange={(next) => {
        // 关闭时清空搜索词，下次打开是完整列表
        if (!next) setQuery('')
      }}
      trigger={(triggerProps) => (
        <button
          {...triggerProps}
          type="button"
          className={`btn btn-sm flex h-9 min-w-[7.5rem] items-center gap-1.5 border bg-background px-3 transition-colors hover:bg-muted ${
            selected.length > 0
              ? 'border-primary/40 text-primary'
              : 'border-border text-muted-foreground'
          }`}
        >
          <span className="truncate">
            {selected.length === 0 ? label : `已选 ${selected.length} 个`}
          </span>
          {selected.length > 0 ? (
            <X
              className="h-3.5 w-3.5 shrink-0"
              aria-label={`清空${label}`}
              onClick={(e) => removeOption('', e)}
            />
          ) : (
            <ChevronDown className="h-4 w-4 shrink-0" />
          )}
        </button>
      )}
    >
      <div className="p-2 border-b border-border">
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={placeholder || '搜索...'}
          className="input text-sm py-1.5"
          aria-label={`搜索${label}`}
        />
      </div>
      <div className="max-h-56 overflow-y-auto py-1">
        {filteredOptions.length === 0 ? (
          <div className="px-3 py-2 text-sm text-muted-foreground text-center">无匹配项</div>
        ) : (
          filteredOptions.map((opt) => {
            const isSelected = selected.includes(opt)
            return (
              <button
                key={opt}
                type="button"
                aria-pressed={isSelected}
                onClick={() => toggleOption(opt)}
                className={`w-full px-3 py-2 text-left text-sm hover:bg-muted flex items-center gap-2 ${
                  isSelected ? 'text-primary' : 'text-foreground'
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`w-4 h-4 border rounded flex items-center justify-center ${
                    isSelected
                      ? 'border-primary bg-primary text-primary-foreground'
                      : 'border-border'
                  }`}
                >
                  {isSelected && <Check className="w-3 h-3" />}
                </span>
                <span className="truncate">{opt}</span>
              </button>
            )
          })
        )}
      </div>
    </Dropdown>
  )
}

/**
 * 题目列表筛选栏：多维度组合筛选。
 *
 * 维度：关键字搜索 / 难度多选 / 可见性 / 标签多选 / 来源多选 / 数据完整度。
 * 所有筛选实时生效，不需要"应用"按钮。
 */
export function ProblemFilterBar({
  filters,
  onFiltersChange,
  onReset,
  allTags,
  allSources,
}: ProblemFilterBarProps) {
  const activeCount = countActiveFilters(filters)

  // 难度 chip 切换：已选则移除，未选则添加
  const toggleDifficulty = (d: string) => {
    const selected = filters.difficultyFilter.includes(d)
    const next = selected
      ? filters.difficultyFilter.filter((x) => x !== d)
      : [...filters.difficultyFilter, d]
    onFiltersChange({ difficultyFilter: next })
  }

  return (
    <FilterBar activeCount={activeCount} onReset={onReset}>
      <div className="w-full space-y-3">
        {/* 第一行：关键词、标签、来源、可见性、重置 */}
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="relative min-w-[220px] flex-1">
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <input
              type="text"
              placeholder="搜索题号 / 标题 / 来源..."
              value={filters.searchQuery}
              onChange={(e) => onFiltersChange({ searchQuery: e.target.value })}
              className="input h-9 py-0 pl-9 pr-3 text-sm"
            />
          </div>

          <MultiSelectDropdown
            label="全部标签"
            options={allTags}
            selected={filters.tags}
            onChange={(newTags) => onFiltersChange({ tags: newTags })}
            placeholder="搜索标签..."
          />
          <MultiSelectDropdown
            label="全部来源"
            options={allSources}
            selected={filters.sources}
            onChange={(newSources) => onFiltersChange({ sources: newSources })}
            placeholder="搜索来源..."
          />

          <div className="flex items-center gap-2">
            <span className="whitespace-nowrap text-xs text-muted-foreground">可见性</span>
            <div className="inline-flex h-9 items-center overflow-hidden rounded-lg border border-border">
              {(
                [
                  { v: 'all', l: '全部' },
                  { v: 'public', l: '公开' },
                  { v: 'private', l: '隐藏' },
                  { v: 'contest', l: '竞赛' },
                ] as const
              ).map((opt) => {
                const selected = filters.visibility === opt.v
                return (
                  <button
                    key={opt.v}
                    type="button"
                    onClick={() => onFiltersChange({ visibility: opt.v })}
                    className={`h-full px-3 text-xs transition-colors ${
                      selected
                        ? 'bg-primary text-primary-foreground'
                        : 'bg-background text-muted-foreground hover:bg-muted'
                    }`}
                  >
                    {opt.l}
                  </button>
                )
              })}
            </div>
          </div>

          {activeCount > 0 && (
            <button
              type="button"
              onClick={onReset}
              className="btn btn-ghost btn-sm flex h-9 items-center gap-1 text-sm"
            >
              <RotateCcw className="h-4 w-4" />
              重置
            </button>
          )}
        </div>

        {/* 第二行：难度 + 数据完整度 */}
        <div className="flex flex-wrap items-center gap-x-6 gap-y-2 border-t border-border/60 pt-3">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="shrink-0 text-xs text-muted-foreground">难度</span>
            <div className="flex flex-wrap gap-1">
              {DIFFICULTIES.map((d) => {
                const selected = filters.difficultyFilter.includes(d)
                return (
                  <button
                    key={d}
                    type="button"
                    onClick={() => toggleDifficulty(d)}
                    className={`btn btn-sm flex h-8 items-center gap-1.5 border px-2.5 text-xs transition-colors ${
                      selected
                        ? 'border-primary bg-primary/10 font-medium text-primary'
                        : 'border-border bg-background text-muted-foreground hover:bg-muted'
                    }`}
                  >
                    <span
                      className="h-2 w-2 rounded-full"
                      style={{ background: `var(--${getDifficultyClass(d)})` }}
                    />
                    {d}
                  </button>
                )
              })}
            </div>
          </div>

          <div className="ml-auto flex items-center gap-2">
            <span className="whitespace-nowrap text-xs text-muted-foreground">数据完整度</span>
            <div className="inline-flex h-8 items-center overflow-hidden rounded-lg border border-border">
              {(
                [
                  { v: 'all', l: '全部' },
                  { v: 'hasStd', l: '有标程' },
                  { v: 'noStd', l: '无标程' },
                  { v: 'hasTests', l: '有测试点' },
                  { v: 'noTests', l: '无测试点' },
                ] as const
              ).map((opt) => {
                const selected = filters.completeness === opt.v
                return (
                  <button
                    key={opt.v}
                    type="button"
                    onClick={() => onFiltersChange({ completeness: opt.v })}
                    className={`h-full px-3 text-xs transition-colors ${
                      selected
                        ? 'bg-primary text-primary-foreground'
                        : 'bg-background text-muted-foreground hover:bg-muted'
                    }`}
                  >
                    {opt.l}
                  </button>
                )
              })}
            </div>
          </div>
        </div>
      </div>
    </FilterBar>
  )
}
