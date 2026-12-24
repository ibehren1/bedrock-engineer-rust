import { IdentifiableMessage } from '@/types/chat/message'
import React, { memo, useCallback, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { TbFold } from 'react-icons/tb'
import { ChatMessage } from './Message'
import { SelectionCopyToolbar } from './SelectionCopyToolbar'
import AILogo from '@renderer/assets/images/icons/bedrock-color.png'

type MessageListProps = {
  messages: IdentifiableMessage[]
  loading: boolean
  reasoning: boolean
  waitingForResponse?: boolean
  timeoutCountdown?: number
  heartbeatCount?: number
  deleteMessage?: (index: number) => void
}

const LoadingMessage = memo(function LoadingMessage({
  waiting,
  countdown,
  heartbeats
}: {
  waiting?: boolean
  countdown?: number
  heartbeats?: number
}) {
  const formatTime = (seconds: number) => {
    const mins = Math.floor(seconds / 60)
    const secs = seconds % 60
    return `${mins}:${secs.toString().padStart(2, '0')}`
  }

  const dots = heartbeats ? '..'.repeat(Math.min(heartbeats, 10)) : ''

  return (
    <div className="flex gap-4">
      <div className="flex items-center justify-center w-10 h-10">
        <div className="h-4 w-4 animate-pulse">
          <img src={AILogo} className="h-full w-full object-contain" alt="assistant" />
        </div>
      </div>
      <div className="flex flex-col gap-2 w-full min-w-0">
        <span className="animate-pulse h-2 w-12 bg-raised rounded-control"></span>
        {waiting && countdown !== undefined && (
          <div className="text-xs text-warning mb-2">
            Processing — {formatTime(countdown)} remaining{dots}
          </div>
        )}
        <div className="flex-1 space-y-3 py-1">
          <div className="space-y-3">
            <div className="grid grid-cols-3 gap-4">
              <div className="h-2 bg-raised rounded-control col-span-2"></div>
              <div className="h-2 bg-raised rounded-control col-span-1"></div>
            </div>
            <div className="h-2 bg-raised rounded-control"></div>
          </div>
        </div>
      </div>
    </div>
  )
})

/** A collapsible header over a run of compacted messages (shown dimmed when expanded). */
function CompactedGroupHeader({
  count,
  open,
  onToggle
}: {
  count: number
  open: boolean
  onToggle: () => void
}) {
  const { t } = useTranslation()
  return (
    <div className="flex items-center gap-2 text-xs text-ink-muted">
      <div className="flex-1 border-t border-dashed border-subtle" />
      <TbFold className="shrink-0" />
      <span title={t('compaction.compactedGroupHint')}>
        {t('compaction.compactedGroup', { count })}
      </span>
      <button type="button" onClick={onToggle} className="text-accent hover:underline">
        {open ? t('compaction.hide') : t('compaction.show')}
      </button>
      <div className="flex-1 border-t border-dashed border-subtle" />
    </div>
  )
}

/** The compaction summary: a card the model reads in place of the messages before it. */
function SummaryCard({ message, reasoning }: { message: IdentifiableMessage; reasoning: boolean }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const count = message.metadata?.compactionSummary?.compactedCount ?? 0
  return (
    <div className="rounded-container border border-subtle bg-surface px-3 py-2">
      <div className="flex items-center gap-2 text-sm">
        <TbFold className="text-accent shrink-0" />
        <span className="font-medium text-ink">{t('compaction.summaryTitle')}</span>
        <span className="text-xs text-ink-muted">{t('compaction.summarySubtitle', { count })}</span>
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="ml-auto text-xs text-accent hover:underline"
        >
          {open ? t('compaction.hide') : t('compaction.show')}
        </button>
      </div>
      {open && (
        <div className="mt-2">
          <ChatMessage message={message} reasoning={reasoning} isLast={false} />
        </div>
      )}
    </div>
  )
}

// MessageListコンポーネントを定義
const MessageListBase: React.FC<MessageListProps> = ({
  messages,
  loading,
  reasoning,
  waitingForResponse,
  timeoutCountdown,
  heartbeatCount,
  deleteMessage
}) => {
  const handleDeleteMessage = useCallback(
    (messageIndex: number) => () => {
      if (deleteMessage) {
        deleteMessage(messageIndex)
      }
    },
    [deleteMessage]
  )

  const listRef = useRef<HTMLDivElement>(null)

  // Expanded groups of compacted messages, keyed by the index of their first message.
  const [openGroups, setOpenGroups] = useState<Set<number>>(new Set())
  const groupStart = (index: number) => {
    let i = index
    while (i > 0 && messages[i - 1].metadata?.compacted) i--
    return i
  }
  const toggleGroup = (start: number) =>
    setOpenGroups((prev) => {
      const next = new Set(prev)
      if (next.has(start)) next.delete(start)
      else next.add(start)
      return next
    })

  return (
    <div className="flex flex-col gap-4" ref={listRef}>
      <SelectionCopyToolbar containerRef={listRef} />
      {messages.map((message, index) => {
        const compacted = message.metadata?.compacted === true
        const startsGroup = compacted && (index === 0 || !messages[index - 1].metadata?.compacted)
        let groupCount = 0
        if (startsGroup) {
          for (let i = index; i < messages.length && messages[i].metadata?.compacted; i++) {
            groupCount++
          }
        }
        // The first message of a group carries its header; hidden ones render nothing else.
        const groupOpen = compacted && openGroups.has(groupStart(index))
        if (message.metadata?.compactionSummary && !compacted) {
          return (
            <React.Fragment key={message.id || index}>
              <SummaryCard message={message} reasoning={reasoning} />
            </React.Fragment>
          )
        }
        // Divider at each user <-> assistant boundary (role changes from
        // the previous message).
        const showDivider =
          index > 0 &&
          messages[index - 1].role !== message.role &&
          !startsGroup &&
          !messages[index - 1].metadata?.compactionSummary
        return (
          <React.Fragment key={message.id || index}>
            {startsGroup && (
              <CompactedGroupHeader
                count={groupCount}
                open={groupOpen}
                onToggle={() => toggleGroup(index)}
              />
            )}
            {(!compacted || groupOpen) && (
              <div className={compacted ? 'opacity-60' : undefined}>
                {showDivider && <hr className="hr-accent my-2" />}
                <ChatMessage
                  message={message}
                  reasoning={reasoning}
                  isLast={index === messages.length - 1}
                  onDeleteMessage={deleteMessage ? handleDeleteMessage(index) : undefined}
                />
              </div>
            )}
          </React.Fragment>
        )
      })}
      {loading && (
        <LoadingMessage
          waiting={waitingForResponse}
          countdown={timeoutCountdown}
          heartbeats={heartbeatCount}
        />
      )}
    </div>
  )
}

// React.memoを使用してメモ化したコンポーネントをエクスポート
export const MessageList = memo(MessageListBase)
