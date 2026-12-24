import React, { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { TbFold } from 'react-icons/tb'
import { Button } from '@renderer/components/ui'
import {
  CONTEXT_CRITICAL_AT,
  CONTEXT_WARN_AT,
  type ContextSendCost,
  type ContextUsage
} from '@renderer/lib/compaction'

export type ContextUsageIndicatorProps = {
  usage: ContextUsage
  /** Undefined when the model has no price. */
  cost?: ContextSendCost
  onCompact: () => void
  isCompacting: boolean
  /** A turn is running: compacting waits for it. */
  disabled: boolean
}

const formatTokens = (n: number) =>
  n >= 1_000_000
    ? `${+(n / 1_000_000).toFixed(2)}M`
    : n >= 1000
      ? `${Math.round(n / 1000)}K`
      : String(Math.round(n))

const formatUsd = (v: number) =>
  new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: v < 0.01 ? 4 : 2,
    maximumFractionDigits: v < 0.01 ? 4 : 2
  }).format(v)

const formatPercent = (fraction: number) =>
  `${fraction > 0 && fraction < 0.01 ? '<1' : Math.round(fraction * 100)}%`

/** Tone of the ring and label for a usage fraction. */
const toneClass = (fraction: number) =>
  fraction >= CONTEXT_CRITICAL_AT
    ? 'text-danger'
    : fraction >= CONTEXT_WARN_AT
      ? 'text-warning'
      : 'text-ink-muted'

/** The tooltip / popover lines: tokens, caveats, then the cost of sending the context. */
export function useContextUsageLines(usage: ContextUsage, cost?: ContextSendCost): string[] {
  const { t } = useTranslation()
  const approx = usage.estimated ? '~' : ''
  const percent = formatPercent(usage.fraction)
  const lines = [
    t('compaction.tooltipTokens', {
      used: approx + formatTokens(usage.usedTokens),
      window: formatTokens(usage.windowTokens),
      percent
    })
  ]
  if (usage.estimated) lines.push(t('compaction.tooltipEstimated'))
  if (!usage.windowKnown) {
    lines.push(t('compaction.tooltipWindowUnknown', { window: formatTokens(usage.windowTokens) }))
  }
  if (cost) {
    lines.push('', t('compaction.tooltipCostHeading'))
    const floor = usage.estimated ? '≥ ' : ''
    if (cost.cachedUsd !== undefined && usage.cachedTokens > 0) {
      lines.push(
        '• ' + t('compaction.tooltipCostCached', { cost: floor + formatUsd(cost.cachedUsd) })
      )
    }
    lines.push(
      '• ' + t('compaction.tooltipCostUncached', { cost: floor + formatUsd(cost.uncachedUsd) })
    )
    if (cost.longContext) lines.push(t('compaction.tooltipCostLongContext'))
    lines.push(t('compaction.tooltipCostNote'))
  }
  return lines
}

/** A small ring with the share of the context window in use; opens details and Compact. */
export const ContextUsageIndicator: React.FC<ContextUsageIndicatorProps> = ({
  usage,
  cost,
  onCompact,
  isCompacting,
  disabled
}) => {
  const { t } = useTranslation()
  const [isOpen, setIsOpen] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)
  const lines = useContextUsageLines(usage, cost)

  useEffect(() => {
    if (!isOpen) return
    const handleClickOutside = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setIsOpen(false)
      }
    }
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setIsOpen(false)
    }
    document.addEventListener('mousedown', handleClickOutside)
    document.addEventListener('keydown', handleKey)
    return () => {
      document.removeEventListener('mousedown', handleClickOutside)
      document.removeEventListener('keydown', handleKey)
    }
  }, [isOpen])

  const percent = formatPercent(usage.fraction)
  const shown = Math.min(1, usage.fraction)
  const r = 7
  const circumference = 2 * Math.PI * r
  const tone = toneClass(usage.fraction)

  return (
    <div className="relative" ref={containerRef}>
      <button
        type="button"
        onClick={() => setIsOpen((v) => !v)}
        aria-expanded={isOpen}
        aria-label={t('compaction.indicatorLabel', { percent })}
        title={isOpen ? undefined : lines.join('\n')}
        className={`flex items-center gap-1 px-2 py-1.5 rounded-full hover:bg-surface transition-colors duration-200 text-xs tabular-nums ${tone}`}
      >
        {isCompacting ? (
          <span className="inline-block w-4 h-4 border-2 border-current border-t-transparent rounded-full animate-spin" />
        ) : (
          <svg width="16" height="16" viewBox="0 0 18 18" aria-hidden="true">
            <circle
              cx="9"
              cy="9"
              r={r}
              fill="none"
              stroke="currentColor"
              strokeOpacity="0.25"
              strokeWidth="2.5"
            />
            <circle
              cx="9"
              cy="9"
              r={r}
              fill="none"
              stroke="currentColor"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeDasharray={`${circumference * shown} ${circumference}`}
              transform="rotate(-90 9 9)"
            />
          </svg>
        )}
        <span>
          {usage.estimated ? '~' : ''}
          {percent}
        </span>
      </button>

      {isOpen && (
        <div className="absolute right-0 z-20 w-80 bottom-full mb-1 bg-surface rounded-container shadow-lg border border-subtle p-3 text-xs text-ink">
          <div className="space-y-0.5">
            {lines.map((line, i) =>
              line ? (
                <p key={i} className={i === 0 ? 'text-sm font-medium' : 'text-ink-muted'}>
                  {line}
                </p>
              ) : (
                <div key={i} className="h-1.5" />
              )
            )}
          </div>
          <div className="mt-3 pt-2 border-t border-subtle">
            <p className="text-ink-muted mb-2">{t('compaction.compactHint')}</p>
            <Button
              variant={usage.fraction >= CONTEXT_WARN_AT ? 'primary' : 'secondary'}
              size="md"
              disabled={disabled || isCompacting}
              onClick={() => {
                setIsOpen(false)
                onCompact()
              }}
            >
              <TbFold />
              {isCompacting ? t('compaction.compacting') : t('compaction.compact')}
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}

/** The one-line notice above the text area once the context is nearly full. */
export const ContextNearlyFullNotice: React.FC<{
  usage: ContextUsage
  onCompact: () => void
  isCompacting: boolean
  disabled: boolean
}> = ({ usage, onCompact, isCompacting, disabled }) => {
  const { t } = useTranslation()
  if (usage.fraction < CONTEXT_CRITICAL_AT) return null
  return (
    <div className="flex items-center justify-between gap-2 mb-2 px-3 py-1.5 rounded-control bg-danger-soft text-danger text-xs">
      <span>{t('compaction.nearlyFull', { percent: formatPercent(usage.fraction) })}</span>
      <Button variant="danger" size="sm" disabled={disabled || isCompacting} onClick={onCompact}>
        <TbFold />
        {isCompacting ? t('compaction.compacting') : t('compaction.compact')}
      </Button>
    </div>
  )
}
