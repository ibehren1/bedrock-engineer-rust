import { hasLocalKnowledgeBases, KNOWLEDGE_BASE_TOOL_NAMES } from '@/common/agents/knowledgeTools'
import type {
  ConversationRole,
  ContentBlock,
  Message,
  ToolUseBlockStart,
  ImageFormat
} from '@aws-sdk/client-bedrock-runtime'
import { ToolState } from '@/types/agent-chat'
import { generateMessageId } from '@/types/chat/metadata'
import { StreamChatCompletionProps, converse, streamChatCompletion } from '@renderer/lib/api'
import {
  applyCompaction,
  buildModelMessages,
  COMPACTION_SYSTEM_PROMPT,
  compactionRequestText,
  compactionSplit,
  makeSummaryMessage,
  transcriptForSummary
} from '@renderer/lib/compaction'
import type { UsageFeature } from '@/types/usage'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  abortRun,
  getAbortController,
  getLastAssistantMessageId,
  getLastCachePoint,
  getRunState,
  patchRunState,
  releaseRunner,
  seedRunMessages,
  setAbortController,
  setLastAssistantMessageId,
  setLastCachePoint,
  setRunMessages,
  subscribeToRunState,
  updateRunField
} from '../runners/sessionRunners'
import { generateSessionTitle } from '../utils/titleGenerator'
import { useSettings } from '@renderer/contexts/SettingsContext'
import { useKnowledgeBaseList } from '@renderer/contexts/KnowledgeBasesContext'
import { useChatHistory } from '@renderer/contexts/ChatHistoryContext'
import toast from 'react-hot-toast'
import { useTranslation } from 'react-i18next'
import { useLightProcessingModel } from '@renderer/lib/modelSelection'
import { useAgentTools } from './useAgentTools'
import { clampMaxTokensToModelLimit, getThinkingSupportedModelIds } from '@common/models/models'

import { AttachedImage } from '../components/InputForm/TextArea'
import { ChatMessage } from '@/types/chat/history'
import { isMcpTool } from '@/types/tools'
import { clearHostApproval, requestHostApproval } from '../lib/hostCommandApproval'
import { extractTouchedPaths } from '@renderer/lib/workspaceFiles/paths'
import { recordTouchedFiles, trackTurnFileChanges } from '@renderer/lib/workspaceFiles/touchedFiles'
import { injectAttachmentBlocks } from '../lib/attachmentContext'
import { notificationService } from '@renderer/services/NotificationService'
import { limitContextLength } from '@renderer/lib/contextLength'
import { IdentifiableMessage } from '@/types/chat/message'
import { PromptCacheManager } from '@common/models/promptCache'
import { PricingCalculator } from '@common/models/pricing'
import { useMentionGrants } from './useMentionGrants'
import {
  applyDelegationAllowlist,
  hasInvokeAgentTool,
  INVOKE_AGENT_TOOL_NAME
} from '../utils/agentMentions'
import {
  buildMentionedKnowledgeBasesPrompt,
  isMentionedKnowledgeBaseTool,
  parseMentions,
  runMentionedKnowledgeBaseTool,
  withMentionedKnowledgeBaseTools,
  type MentionableKnowledgeBase
} from '../utils/knowledgeMentions'
import { loadChatFolderPrompt } from '../utils/chatFolderPrompt'

/**
 * ターン単位のツール構成。
 * @メンションによる委譲許可はこのターン限りなので、State ではなく引数で引き回す
 * （中断と再送信が絡むと ref では所属ターンが曖昧になる）
 */
type TurnContext = {
  tools: ToolState[]
  allowedAgentIds: string[]
  /** Knowledgebases @mentioned this turn; the knowledgebase tools search only these. */
  mentionedKnowledgeBases: MentionableKnowledgeBase[]
  /**
   * このチャットの添付ファイルから組み立てたブロック。送信時に一度だけ作り、
   * ターン内の全リクエスト（ツール実行の再帰を含む）で使い回す。
   */
  attachments: ContentBlock[]
  /** The system prompt for this turn, when `prepareTurn` added to it. */
  systemPrompt?: string
}

import { previousUserPrompts } from '../utils/userPrompts'

export { previousUserPrompts }

// メッセージの送信時に、Trace を全て載せると InputToken が逼迫するので取り除く
function removeTraces(messages) {
  return messages.map((message) => {
    if (message.content && Array.isArray(message.content)) {
      return {
        ...message,
        content: message.content.map((item) => {
          if (item.toolResult) {
            return {
              ...item,
              toolResult: {
                ...item.toolResult,
                content: item.toolResult.content.map((c) => {
                  if (c?.json?.result?.completion) {
                    // eslint-disable-next-line @typescript-eslint/no-unused-vars
                    const { traces, ...restCompletion } = c.json.result.completion
                    return {
                      ...c,
                      json: {
                        ...c.json,
                        result: {
                          ...c.json.result,
                          completion: restCompletion
                        }
                      }
                    }
                  }
                  return c
                })
              }
            }
          }
          return item
        })
      }
    }
    return message
  })
}

// reasoningText も redactedContent も持たない reasoningContent ブロックを除外する関数。
// 以前のバージョンは署名のみの思考ブロック（新しい Claude モデルは思考テキストを省略して署名のみ返す）を
// 空の {} として保存しており、Bedrock が送信時に拒否するため、保存済み履歴を修復する。
function removeEmptyReasoningContent(messages: Message[]): Message[] {
  return messages.map((message) => {
    if (message.content && Array.isArray(message.content)) {
      return {
        ...message,
        content: message.content.filter(
          (block) =>
            !('reasoningContent' in block) ||
            !!block.reasoningContent?.reasoningText ||
            !!block.reasoningContent?.redactedContent
        )
      }
    }
    return message
  })
}

// reasoningContentを含むブロックを除外する関数
function removeReasoningContent(messages: Message[]): Message[] {
  return messages.map((message) => {
    if (message.content && Array.isArray(message.content)) {
      return {
        ...message,
        content: message.content.filter((block) => !('reasoningContent' in block))
      }
    }
    return message
  })
}

export const useAgentChat = (
  modelId: string,
  systemPrompt?: string,
  agentId?: string, // エージェントIDを受け取る
  sessionId?: string,
  options?: {
    enableHistory?: boolean
    tools?: ToolState[] // 明示的なツールリストを受け取るオプション
    /** Accounting label for this hook's model calls (default `chat`). */
    usageFeature?: UsageFeature
    /**
     * Extra system-prompt text for one turn, from the new prompt and the earlier ones (the Help
     * chat adds the guide sections that match the question). Failures are the caller's to
     * handle; a rejection sends the turn with the plain system prompt.
     */
    prepareTurn?: (userInput: string, earlierPrompts: string[]) => Promise<string | undefined>
  }
) => {
  const {
    enableHistory = true,
    tools: explicitTools,
    usageFeature = 'chat',
    prepareTurn
  } = options || {} // デフォルトで履歴保存は有効

  const [currentSessionId, setCurrentSessionId] = useState<string | undefined>(sessionId)
  // Bumped on every session switch, so a chat still loading doesn't open after a later switch.
  const switchSeq = useRef(0)

  // 実行中のターンの状態はセッション単位でReactの外（sessionRunners）に置く。
  // 別のチャットを開いてもターンは走り続け、戻ればその続きが表示される。
  //
  // Consumers without history (the diagram generator, prompt generation) have no session id,
  // so each hook instance falls back to a private key and stays isolated as before.
  const fallbackRunKey = useRef<string>(`local-${generateMessageId()}`)
  const runKey = currentSessionId ?? fallbackRunKey.current

  const runState = useSyncExternalStore(
    useCallback((onChange: () => void) => subscribeToRunState(runKey, onChange), [runKey]),
    useCallback(() => getRunState(runKey), [runKey])
  )
  const {
    messages,
    loading,
    waitingForResponse,
    timeoutCountdown,
    heartbeatCount,
    reasoning,
    executingTools,
    latestReasoningText
  } = runState

  // タイトル生成済みフラグ（同じセッションで複数回生成しないため）
  const titleGenerated = useRef<Set<string>>(new Set())
  // メッセージ数が閾値を超えたときにタイトル生成を実行
  const MESSAGE_THRESHOLD = 4 // タイトル生成のためのメッセージ数閾値
  const { t } = useTranslation()
  const {
    notification,
    contextLength,
    guardrailSettings,
    getAgentTools,
    agents,
    enablePromptCache,
    inferenceParams,
    requestTimeout
  } = useSettings()

  // エージェントIDからツール設定を取得
  const rawEnabledTools = useMemo(() => {
    // 明示的に渡されたツールがある場合はそちらを優先
    if (explicitTools) {
      return explicitTools.filter((tool) => tool.enabled)
    }
    // エージェントIDがある場合はエージェント設定から取得
    else if (agentId) {
      // エージェントオブジェクトを取得（MCPサーバー設定の確認用）
      const currentAgent = agents.find((a) => a.id === agentId)
      const hasMcpServers = currentAgent?.mcpServers && currentAgent.mcpServers.length > 0

      const agentTools = getAgentTools(agentId).filter((tool) => tool.enabled)

      // 有効なツールをフィルタリング
      return agentTools.filter((tool) => {
        const toolName = tool.toolSpec?.name
        if (!toolName) return false

        // Tavilyツールの場合は、API Keyが設定されていることを確認
        if (toolName === 'tavilySearch') {
          // API Keyが設定されていない場合は除外
          // The key itself stays in Rust; the renderer only sees whether one is saved.
          const tavily = window.store.get('tavilySearch')
          return !!tavily?.hasApikey || !!tavily?.apikey
        }

        // MCPツールの場合は、MCPサーバーが設定されていることを確認
        if (isMcpTool(toolName)) {
          // The built-in knowledgebase server is attached from localKnowledgeBases, not
          // mcpServers.
          const isKnowledgeBaseTool =
            KNOWLEDGE_BASE_TOOL_NAMES.includes(toolName) && hasLocalKnowledgeBases(currentAgent)
          // MCPサーバーが設定されていない場合は除外
          if (!hasMcpServers && !isKnowledgeBaseTool) {
            console.warn(
              `MCP tool "${toolName}" is enabled but no MCP servers are configured. Tool will be disabled.`
            )
            return false
          }
        }

        return true
      })
    }
    // どちらもない場合は空の配列を返す
    return []
  }, [agentId, getAgentTools, explicitTools, agents])

  // Plan/Act モードに基づいてツールをフィルタリング
  const enabledTools = useAgentTools(rawEnabledTools)

  // The agents and knowledge bases on for this chat
  const { knowledgeBases } = useKnowledgeBaseList()
  const { control: mentionGrants, applyPrompt: applyMentionGrants } = useMentionGrants(
    currentSessionId,
    agents,
    knowledgeBases,
    agentId
  )

  // ChatHistoryContext から操作関数を取得
  const {
    getSession,
    getSessionField,
    loadSession,
    createSession,
    addMessage,
    updateSessionTitle,
    setActiveSession,
    deleteMessage,
    compactMessages
  } = useChatHistory()

  // 通信を中断し、不完全なtoolUse/toolResultペアを削除する関数
  const stopGeneration = useCallback(() => {
    if (getAbortController(runKey)) {
      abortRun(runKey)

      if (messages.length > 0) {
        // メッセージのコピーを作成
        const updatedMessages = [...messages]

        // toolUseIdを収集して、完全なペアを特定する
        const toolUseIds = new Map<string, { useIndex: number; resultIndex: number }>()

        // すべてのメッセージをスキャンしてtoolUseIdを収集
        updatedMessages.forEach((msg, msgIndex) => {
          if (!msg.content) return

          msg.content.forEach((content) => {
            // toolUseを見つけた場合
            if ('toolUse' in content && content.toolUse?.toolUseId) {
              const toolUseId = content.toolUse.toolUseId
              const entry = toolUseIds.get(toolUseId) || { useIndex: -1, resultIndex: -1 }
              entry.useIndex = msgIndex
              toolUseIds.set(toolUseId, entry)
            }

            // toolResultを見つけた場合
            if ('toolResult' in content && content.toolResult?.toolUseId) {
              const toolUseId = content.toolResult.toolUseId
              const entry = toolUseIds.get(toolUseId) || { useIndex: -1, resultIndex: -1 }
              entry.resultIndex = msgIndex
              toolUseIds.set(toolUseId, entry)
            }
          })
        })

        // 削除するメッセージのインデックスを収集（後ろから削除するため降順でソート）
        const indicesToDelete = new Set<number>()

        // メッセージを削除する前に、不完全なペアの最新のメッセージを特定
        toolUseIds.forEach(({ useIndex, resultIndex }) => {
          // toolUseだけがある場合（toolResultがない）
          if (useIndex >= 0 && resultIndex === -1) {
            indicesToDelete.add(useIndex)
          }
        })

        // 削除するインデックスを降順にソートして、削除時のインデックスのずれを防ぐ
        const sortedIndicesToDelete = [...indicesToDelete].sort((a, b) => b - a)

        // 削除するメッセージがある場合のみ処理を実行
        if (sortedIndicesToDelete.length > 0) {
          // 特定したメッセージを削除
          for (const index of sortedIndicesToDelete) {
            updatedMessages.splice(index, 1)

            // メッセージ履歴からも削除
            if (currentSessionId) {
              deleteMessage(currentSessionId, index)
            }
          }

          // 更新されたメッセージ配列を設定
          setRunMessages(runKey, updatedMessages)

          toast.success(t('Generation stopped'))
        } else {
          // 不完全なペアがない場合は単に停止メッセージを表示
          toast.success(t('Generation stopped'))
        }
      }
    }

    patchRunState(runKey, { loading: false, executingTools: new Set() })
  }, [messages, currentSessionId, runKey, deleteMessage, t])

  // セッションの初期化。進行中のターンは中断せず、そのセッションのランナーに残す。
  useEffect(() => {
    const initSession = async () => {
      if (sessionId) {
        // Read the session without blocking the window (it can be tens of MB).
        const session = (await loadSession(sessionId)) ? getSession(sessionId) : null
        if (session) {
          // seedRunMessages は実行中のセッションでは何もしないので、
          // 走っているターンの新しいメッセージがストアの内容で上書きされることはない。
          seedRunMessages(sessionId, session.messages as IdentifiableMessage[])
          setCurrentSessionId(sessionId)
        }
      } else if (enableHistory) {
        // 履歴保存が有効な場合のみ新しいセッションを作成
        const newSessionId = await createSession('defaultAgent', modelId, systemPrompt)
        setCurrentSessionId(newSessionId)
      }
    }

    initSession()
  }, [sessionId, enableHistory, getSession, loadSession, createSession])

  // currentSessionId が変わった時の処理
  useEffect(() => {
    if (currentSessionId) {
      // Switching chats loads the session first (setSession), so this is usually a cache hit;
      // either way the read doesn't block the window.
      let cancelled = false
      void loadSession(currentSessionId).then((found) => {
        if (cancelled || !found) return
        const session = getSession(currentSessionId)
        if (session) {
          seedRunMessages(currentSessionId, session.messages as IdentifiableMessage[])
          setActiveSession(currentSessionId)
        }
      })
      // 表示をやめたセッションがアイドルなら、メッセージ配列を溜め込まないよう解放する。
      // Releasing only happens for idle sessions with no subscribers, so a run in flight
      // and the session currently on screen both survive. Queued as a microtask because
      // the store's own unsubscribe runs in the same cleanup pass and the order between
      // the two isn't defined — releasing an entry that still has listeners would leave
      // the mounted subscriber attached to an orphaned entry.
      return () => {
        cancelled = true
        // "Allow for this chat" must not outlive the chat it was granted in.
        clearHostApproval(currentSessionId)
        queueMicrotask(() => releaseRunner(currentSessionId))
      }
    }
    return undefined
  }, [currentSessionId, getSession, loadSession, setActiveSession])

  // メッセージの永続化を行うラッパー関数。
  // ターン開始時のセッションIDを引数で受け取るので、途中で別のチャットに切り替えても
  // 書き込み先がぶれない。
  //
  // targetSessionId は「省略可能」にしてはいけない。省略できるようにしていたため、
  // アシスタント応答を保存する呼び出しが引数を渡し忘れていても型エラーにならず、
  // 下の `if (targetSessionId && ...)` が常に false になって黙って保存されなかった。
  // undefined を渡すこと自体は正しい（履歴なしのセッション）ので、型は
  // `string | undefined` の必須引数にして、渡し忘れだけをコンパイルエラーにする。
  const persistMessage = useCallback(
    async (message: IdentifiableMessage, targetSessionId: string | undefined) => {
      if (!enableHistory) return

      if (targetSessionId && message.role && message.content) {
        // メッセージにIDがなければ生成する
        if (!message.id) {
          message.id = generateMessageId()
        }

        const chatMessage: ChatMessage = {
          id: message.id,
          role: message.role,
          content: message.content,
          timestamp: Date.now(),
          metadata: {
            modelId,
            tools: enabledTools,
            converseMetadata: message.metadata?.converseMetadata // メッセージ内のメタデータを使用
          }
        }
        await addMessage(targetSessionId, chatMessage)
      }

      return message
    },
    [modelId, enabledTools, enableHistory, addMessage]
  )

  /**
   * 1リクエスト分のストリーミング。`turnKey` はターン開始時に確定したセッションキーで、
   * 途中でユーザーが別のチャットを開いても状態の書き込み先は変わらない。
   */
  const streamChat = async (
    props: StreamChatCompletionProps,
    currentMessages: Message[],
    turnKey: string,
    turnSessionId: string | undefined,
    turnCtx: TurnContext
  ) => {
    // Track last data received time for timeout detection
    let lastDataTime = Date.now()
    let timedOut = false
    let requestCompleted = false
    const WAIT_THRESHOLD = 10000 // 10 seconds without data = waiting state
    const TIMEOUT_MS = requestTimeout * 60 * 1000 // Convert minutes to milliseconds
    const HEARTBEAT_INTERVAL = 30000 // 30 seconds heartbeat check

    // Only push state when a value actually changed: this ticks every second for
    // the whole request, and an unconditional setState re-rendered the entire
    // chat tree once a second even when nothing was different.
    let lastIsWaiting: boolean | null = null
    let lastCountdown: number | null = null

    const checkWaitingState = setInterval(() => {
      const timeSinceLastData = Date.now() - lastDataTime
      const isWaiting = timeSinceLastData > WAIT_THRESHOLD
      if (isWaiting !== lastIsWaiting) {
        lastIsWaiting = isWaiting
        patchRunState(turnKey, { waitingForResponse: isWaiting })
      }

      if (isWaiting) {
        const remainingTime = Math.max(0, TIMEOUT_MS - timeSinceLastData)
        const countdown = Math.floor(remainingTime / 1000)
        if (countdown !== lastCountdown) {
          lastCountdown = countdown
          patchRunState(turnKey, { timeoutCountdown: countdown })
        }

        // Abort when timeout is reached
        if (remainingTime === 0 && getAbortController(turnKey) && !timedOut) {
          timedOut = true
          console.log(`Request timed out after ${requestTimeout} minutes - aborting request`)

          // Add timeout message to chat immediately
          const timeoutMessage = t('Request timed out after {{timeout}} minutes', {
            timeout: requestTimeout
          })
          const timeoutChatMessage: IdentifiableMessage = {
            id: generateMessageId(),
            role: 'assistant' as ConversationRole,
            content: [{ text: timeoutMessage }]
          }
          setRunMessages(turnKey, (prev) => [...prev, timeoutChatMessage])

          getAbortController(turnKey)?.abort()
        }
      }
    }, 1000)

    // Heartbeat check every 30 seconds
    const heartbeatCheck = setInterval(() => {
      if (!requestCompleted && getAbortController(turnKey)) {
        const timeSinceLastData = Date.now() - lastDataTime
        // If no data for 30+ seconds, verify connection is still alive
        if (timeSinceLastData >= HEARTBEAT_INTERVAL) {
          updateRunField(turnKey, 'heartbeatCount', (prev) => prev + 1)
          console.log(`Heartbeat: ${Math.floor(timeSinceLastData / 1000)}s since last data`)
        }
      }
    }, HEARTBEAT_INTERVAL)

    try {
      // 同じセッションで走っている通信があれば中断（他セッションのターンには触らない）
      getAbortController(turnKey)?.abort()

      // 新しい AbortController を作成
      const controller = new AbortController()
      setAbortController(turnKey, controller)

      // モデルがthinkingをサポートしているか確認
      const thinkingSupportedModelIds = getThinkingSupportedModelIds()
      const supportsThinking = thinkingSupportedModelIds.some((id) => modelId.includes(id))

      // Context長に基づいてメッセージを制限
      // Compacted messages stay in the chat but the model gets their summary instead.
      let limitedMessages = removeTraces(
        limitContextLength(buildModelMessages(currentMessages), contextLength)
      )

      // モデルがthinkingをサポートしていない場合、reasoningContentを除外
      if (!supportsThinking) {
        limitedMessages = removeReasoningContent(limitedMessages)
      } else {
        limitedMessages = removeEmptyReasoningContent(limitedMessages)
      }

      // 添付ファイルはターン開始時に一度読み込み、リクエストごとに再適用する。
      // 純粋な変換なので、UI が描画し履歴に保存される配列にはブロックが入らない。
      // トリミングの後・キャッシュポイント付与の前に行うのが要点。
      limitedMessages = injectAttachmentBlocks(limitedMessages, turnCtx.attachments)

      // Prompt Cache適用（enablePromptCacheが有効な場合）
      if (enablePromptCache) {
        const cacheManager = new PromptCacheManager(modelId)
        props.messages = cacheManager.addCachePointsToMessages(
          limitedMessages,
          getLastCachePoint(turnKey)
        )

        // キャッシュポイントが更新された場合、次回の会話ためにキャッシュポイントのインデックスを更新
        if (props.messages[props.messages.length - 1].content?.some((b) => b.cachePoint?.type)) {
          // 次回の会話のために現在のキャッシュポイントを更新
          // 現在のメッセージ配列の最後のインデックスを次回の最初のキャッシュポイントとして設定
          setLastCachePoint(turnKey, props.messages.length - 1)
        }

        // システムプロンプトとツール設定にもキャッシュポイントを追加
        if (props.system) {
          props.system = cacheManager.addCachePointToSystem(props.system)
        }

        if (props.toolConfig) {
          props.toolConfig = cacheManager.addCachePointToTools(props.toolConfig) as any
        }
      } else {
        props.messages = limitedMessages
      }

      props.usageContext = { feature: usageFeature, agentId, sessionId: turnSessionId }
      const generator = streamChatCompletion(props, controller.signal)

      let s = ''
      let reasoningContentText = ''
      let reasoningContentSignature = ''
      let redactedContent
      let reasoningPushed = false
      let input = ''
      let role: ConversationRole = 'assistant' // デフォルト値を設定
      let toolUse: ToolUseBlockStart | undefined = undefined
      let stopReason
      const content: ContentBlock[] = []

      let messageStart = false
      try {
        for await (const json of generator) {
          lastDataTime = Date.now() // Update last data time on each chunk

          if (json.messageStart) {
            role = json.messageStart.role ?? 'assistant' // デフォルト値を設定
            messageStart = true
          } else if (json.messageStop) {
            if (!messageStart) {
              console.warn('messageStop without messageStart')
              console.log(getRunState(turnKey).messages)
              await streamChat(props, currentMessages, turnKey, turnSessionId, turnCtx)
              return
            }
            // 新しいメッセージIDを生成
            const messageId = generateMessageId()
            const newMessage: IdentifiableMessage = {
              role,
              content,
              id: messageId,
              metadata: { modelId }
            }

            // アシスタントメッセージの場合、最後のメッセージIDを保持
            if (role === 'assistant') {
              setLastAssistantMessageId(turnKey, messageId)
            }

            // UI表示のために即時メッセージを追加
            setRunMessages(turnKey, [...currentMessages, newMessage])
            currentMessages.push(newMessage)

            // メッセージ停止時点では永続化せず、後のメタデータ処理で永続化する
            // この時点ではまだメタデータが来ていない可能性があるため

            stopReason = json.messageStop.stopReason
          } else if (json.contentBlockStart) {
            toolUse = json.contentBlockStart.start?.toolUse
          } else if (json.contentBlockStop) {
            if (toolUse) {
              let parseInput: any
              // 空文字列の場合は空オブジェクトを使用（JSONパースエラーとしない）
              if (input === '' || input === '""' || input === "''") {
                parseInput = {}
              } else {
                try {
                  parseInput = JSON.parse(input)
                } catch (e) {
                  parseInput = {
                    __jsonParseError: true,
                    originalInput: input,
                    maxTokens: inferenceParams.maxTokens,
                    error:
                      (e instanceof Error ? e.message : 'JSON parse failed') +
                      '\n JSON parsing failed. This error might have occurred because the token limit (character count) was exceeded while the AI was trying to create the input JSON for tool use. \nThe output needs to fit within the maxTokens limit.'
                  }
                }
              }

              // 一部のモデル（例: Kimi K2.5）は、単一のassistantターン内で
              // インデックスベースのtoolUseId（例: "...:0"）を採番するため、同じ
              // ツールを並列実行すると重複IDが発生し、Bedrockが
              // "toolUse blocks ... contain duplicate Ids" として拒否する。
              // メッセージ内で一意になるよう調整する。後続のtoolResultは同じ
              // ブロックからtoolUseIdを読み取るため、自動的に整合が取れる。
              let uniqueToolUseId = toolUse?.toolUseId
              if (uniqueToolUseId) {
                const existingIds = new Set(
                  content
                    .map((b) => b.toolUse?.toolUseId)
                    .filter((id): id is string => typeof id === 'string')
                )
                if (existingIds.has(uniqueToolUseId)) {
                  let suffix = 1
                  while (existingIds.has(`${uniqueToolUseId}_${suffix}`)) suffix++
                  uniqueToolUseId = `${uniqueToolUseId}_${suffix}`
                }
              }

              content.push({
                toolUse: { name: toolUse?.name, toolUseId: uniqueToolUseId, input: parseInput }
              })
            } else {
              // 署名のみ（思考テキスト省略）の場合も reasoningText として保持する。
              // 署名は次のリクエストで思考ブロックを検証するために必要。
              const getReasoningBlock = () => {
                if (redactedContent) {
                  return { reasoningContent: { redactedContent: redactedContent } }
                } else if (
                  reasoningContentText.length > 0 ||
                  reasoningContentSignature.length > 0
                ) {
                  return {
                    reasoningContent: {
                      reasoningText: {
                        text: reasoningContentText,
                        signature: reasoningContentSignature
                      }
                    }
                  }
                } else {
                  return null
                }
              }

              // 思考ブロックは自身の contentBlockStop で追加する。テキストなしで
              // toolUse が続く場合でも失われないようにするため。
              const reasoningBlock = reasoningPushed ? null : getReasoningBlock()
              if (reasoningBlock) {
                content.push(reasoningBlock)
                reasoningPushed = true
              }
              if (s.length > 0) {
                content.push({ text: s })
              }
            }
            input = ''
            patchRunState(turnKey, { reasoning: false })
          } else if (json.contentBlockDelta) {
            const text = json.contentBlockDelta.delta?.text
            if (text) {
              s = s + text

              const getContentBlocks = () => {
                if (redactedContent) {
                  return [
                    {
                      reasoningContent: {
                        redactedContent: redactedContent
                      }
                    },
                    { text: s }
                  ]
                } else if (reasoningContentText.length > 0) {
                  return [
                    {
                      reasoningContent: {
                        reasoningText: {
                          text: reasoningContentText,
                          signature: reasoningContentSignature
                        }
                      }
                    },
                    { text: s }
                  ]
                } else {
                  return [{ text: s }]
                }
              }

              const contentBlocks = getContentBlocks()
              setRunMessages(turnKey, [...currentMessages, { role, content: contentBlocks }])
            }

            const reasoningContent = json.contentBlockDelta.delta?.reasoningContent
            if (reasoningContent && supportsThinking) {
              patchRunState(turnKey, { reasoning: true })
              if (reasoningContent?.text || reasoningContent?.signature) {
                reasoningContentText = reasoningContentText + (reasoningContent?.text || '')
                reasoningContentSignature = reasoningContent?.signature || ''

                // 最新のreasoningTextを状態として保持
                if (reasoningContent?.text) {
                  patchRunState(turnKey, { latestReasoningText: reasoningContentText })
                }

                setRunMessages(turnKey, [
                  ...currentMessages,
                  {
                    role: 'assistant',
                    content: [
                      {
                        reasoningContent: {
                          reasoningText: {
                            text: reasoningContentText,
                            signature: reasoningContentSignature
                          }
                        }
                      },
                      { text: s }
                    ]
                  }
                ])
              } else if (reasoningContent.redactedContent) {
                redactedContent = reasoningContent.redactedContent
                setRunMessages(turnKey, [
                  ...currentMessages,
                  {
                    role: 'assistant',
                    content: [
                      {
                        reasoningContent: {
                          redactedContent: reasoningContent.redactedContent
                        }
                      },
                      { text: s }
                    ]
                  }
                ])
              }
            }

            if (toolUse) {
              input = input + json.contentBlockDelta.delta?.toolUse?.input

              const getContentBlocks = () => {
                if (redactedContent) {
                  return [
                    {
                      reasoningContent: {
                        redactedContent: redactedContent
                      }
                    },
                    { text: s },
                    {
                      toolUse: { name: toolUse?.name, toolUseId: toolUse?.toolUseId, input: input }
                    }
                  ]
                } else if (reasoningContentText.length > 0) {
                  return [
                    {
                      reasoningContent: {
                        reasoningText: {
                          text: reasoningContentText,
                          signature: reasoningContentSignature
                        }
                      }
                    },
                    { text: s },
                    {
                      toolUse: { name: toolUse?.name, toolUseId: toolUse?.toolUseId, input: input }
                    }
                  ]
                } else {
                  return [
                    { text: s },
                    {
                      toolUse: { name: toolUse?.name, toolUseId: toolUse?.toolUseId, input: input }
                    }
                  ]
                }
              }

              setRunMessages(turnKey, [
                ...currentMessages,
                {
                  role,
                  content: getContentBlocks()
                }
              ])
            }
          } else if (json.metadata) {
            // Metadataを処理
            const metadata: IdentifiableMessage['metadata'] = {
              converseMetadata: {},
              sessionCost: undefined
            }
            metadata.converseMetadata = json.metadata

            let sessionCost: number
            // モデルIDがある場合、コストを計算
            if (
              modelId &&
              metadata.converseMetadata.usage &&
              metadata.converseMetadata.usage.inputTokens &&
              metadata.converseMetadata.usage.outputTokens
            ) {
              try {
                const pricingCalculator = new PricingCalculator(modelId)
                sessionCost = pricingCalculator.calculateTotalCost(
                  metadata.converseMetadata.usage.inputTokens,
                  metadata.converseMetadata.usage.outputTokens,
                  metadata.converseMetadata.usage.cacheReadInputTokens || 0,
                  metadata.converseMetadata.usage.cacheWriteInputTokens || 0
                )
                metadata.sessionCost = sessionCost
              } catch (error) {
                console.error('Error calculating cost:', error)
              }
            }

            // 直近のアシスタントメッセージにメタデータを関連付ける
            const metadataTargetId = getLastAssistantMessageId(turnKey)
            if (metadataTargetId) {
              // メッセージ配列からIDが一致するメッセージを見つけてメタデータを追加
              setRunMessages(turnKey, (prevMessages) => {
                return prevMessages.map((msg) => {
                  if (msg.id === metadataTargetId) {
                    return {
                      ...msg,
                      metadata: {
                        ...msg.metadata,
                        converseMetadata: metadata.converseMetadata,
                        sessionCost: metadata.sessionCost
                      }
                    }
                  }
                  return msg
                })
              })

              // currentMessagesの最後（直近のメッセージ）を永続化する
              const lastMessageIndex = currentMessages.length - 1
              const lastMessage = currentMessages[lastMessageIndex]

              if (lastMessage && 'id' in lastMessage && lastMessage.id === metadataTargetId) {
                // 型を明確にしてメタデータを追加
                const updatedMessage: IdentifiableMessage = {
                  ...(lastMessage as IdentifiableMessage),
                  metadata: {
                    ...(lastMessage as any).metadata,
                    converseMetadata: metadata.converseMetadata,
                    sessionCost: metadata.sessionCost
                  }
                }

                // 配列の最後のメッセージを更新
                currentMessages[lastMessageIndex] = updatedMessage

                // メタデータを受信した時点で永続化を行う。
                // turnSessionId はターン開始時に確定した書き込み先。これを渡し忘れて
                // いたため、アシスタントの応答だけが履歴に保存されていなかった。
                await persistMessage(updatedMessage, turnSessionId)
              }
            }
          } else {
            console.error('unexpected json:', json)
          }
        }

        return stopReason
      } catch (innerError: any) {
        // Handle streaming errors
        if (innerError.name === 'AbortError') {
          console.log('Chat stream aborted')
          return
        }
        throw innerError
      } finally {
        requestCompleted = true
      }
    } catch (error: any) {
      if (error.name === 'AbortError') {
        console.log('Chat stream aborted')
        if (timedOut) {
          toast.error(t('Request timed out after {{timeout}} minutes', { timeout: requestTimeout }))
        }
        return
      }
      console.error({ streamChatRequestError: error })
      // エラーメッセージをそのままトーストに表示
      toast.error(error.message || t('request error'))
      const messageId = generateMessageId()
      const errorMessage: IdentifiableMessage = {
        role: 'assistant' as const,
        content: [{ text: error.message }],
        id: messageId
      }

      // エラーメッセージIDを記録
      setLastAssistantMessageId(turnKey, messageId)
      setRunMessages(turnKey, [...currentMessages, errorMessage])
      await persistMessage(errorMessage, turnSessionId)
      throw error
    } finally {
      // Cleanup intervals
      clearInterval(checkWaitingState)
      clearInterval(heartbeatCheck)
      patchRunState(turnKey, { waitingForResponse: false, timeoutCountdown: 0, heartbeatCount: 0 })

      // 使用済みの AbortController をクリア
      if (getAbortController(turnKey)?.signal.aborted) {
        setAbortController(turnKey, null)
      }
    }
  }

  /**
   * 直近5回のassistantメッセージが全てJSONパースエラーを含むかチェック
   */
  const hasConsecutiveJsonParseErrors = (messages: Message[]): boolean => {
    const recentAssistantMessages = messages.filter((msg) => msg.role === 'assistant').slice(-3) // 最新の3つを取得

    return (
      recentAssistantMessages.length === 5 &&
      recentAssistantMessages.every((msg) =>
        msg.content?.some(
          (block) => block.toolUse?.input && (block.toolUse.input as any).__jsonParseError === true
        )
      )
    )
  }

  const recursivelyExecTool = async (
    contentBlocks: ContentBlock[],
    currentMessages: Message[],
    turnCtx: TurnContext,
    turnKey: string,
    turnSessionId?: string
  ) => {
    const contentBlock = contentBlocks.find((block) => block.toolUse)
    if (!contentBlock) {
      return
    }

    // ツールブロックのみを抽出
    const toolUseBlocks = contentBlocks.filter(
      (block) => Object.keys(block).includes('toolUse') && block.toolUse?.name
    )

    // 全てのツール実行をPromiseとして準備
    // Only tools offered this turn may run: the model can name any tool in a tool_use
    // (TOOLS-3; Rust checks the agent's enabled tools too).
    const offeredTools = new Set(
      turnCtx.tools.map((tool) => tool.toolSpec?.name).filter((name): name is string => !!name)
    )

    const toolExecutionPromises = toolUseBlocks.map(async (contentBlock) => {
      const toolUse = contentBlock.toolUse!
      const toolInput = {
        type: toolUse.name!,
        ...(toolUse.input as any)
      }

      if (!offeredTools.has(toolUse.name!)) {
        return {
          toolResult: {
            toolUseId: toolUse.toolUseId,
            content: [
              {
                text: `Tool "${toolUse.name}" is not available in this chat. Use only the tools you were given.`
              }
            ],
            status: 'error'
          }
        } as ContentBlock
      }

      // 委譲メタデータはモデル入力の後ろに注入し、上書きを防ぐ
      if (toolInput.type === INVOKE_AGENT_TOOL_NAME) {
        Object.assign(toolInput, {
          _agentId: agentId,
          _delegationDepth: 0,
          _delegationLineage: agentId ? [agentId] : [],
          _allowedAgentIds: turnCtx.allowedAgentIds,
          _modelId: modelId
        })
      }
      // The Tauri backend ignores `_`-prefixed keys in toolInput (the model can write them) and
      // reads the caller's metadata from the execution context instead.
      const callerContext = {
        sessionId: turnSessionId,
        agentId,
        delegationDepth: 0,
        delegationLineage: agentId ? [agentId] : [],
        allowedAgentIds: turnCtx.allowedAgentIds,
        modelId
      }

      // 実行中ツールセットに追加
      updateRunField(turnKey, 'executingTools', (prev) => new Set([...prev, toolInput.type]))

      try {
        // Commands aimed at the user's own machine need explicit consent. The sandbox
        // path is unrestricted precisely because it cannot touch the host.
        if (toolInput.type === 'executeCommand' && toolInput.target === 'host') {
          const decision = await requestHostApproval({
            sessionId: turnSessionId,
            command: String(toolInput.command ?? ''),
            cwd: String(toolInput.cwd ?? '')
          })

          if (decision === 'deny') {
            updateRunField(turnKey, 'executingTools', (prev) => {
              const next = new Set(prev)
              next.delete(toolInput.type)
              return next
            })

            return {
              toolResult: {
                toolUseId: toolUse.toolUseId,
                content: [
                  {
                    text: 'The user declined to run this command on the host machine. Run it in the Docker sandbox instead (omit the target parameter), or continue without it.'
                  }
                ],
                status: 'error'
              }
            } as ContentBlock
          }
        }

        // A turn that @mentions knowledgebases searches only those (any of them), with the
        // grants from the user's message rather than the model's input.
        const toolResult =
          turnCtx.mentionedKnowledgeBases.length > 0 && isMentionedKnowledgeBaseTool(toolInput.type)
            ? await runMentionedKnowledgeBaseTool(
                toolInput.type,
                toolInput,
                turnCtx.mentionedKnowledgeBases
              )
            : await window.api.bedrock.executeTool(toolInput, callerContext)

        // Files this chat created or changed, for the Files panel's "This chat" view.
        if (turnSessionId) {
          const touched = extractTouchedPaths(
            toolInput.type,
            toolInput,
            window.store.get('projectPath')
          )
          if (touched.length > 0) recordTouchedFiles(turnSessionId, touched)
        }

        // 実行中ツールセットから削除
        updateRunField(turnKey, 'executingTools', (prev) => {
          const next = new Set(prev)
          next.delete(toolInput.type)
          return next
        })

        // ツール実行結果用のContentBlockを作成
        let resultContentBlock: ContentBlock
        if (Object.prototype.hasOwnProperty.call(toolResult, 'name')) {
          resultContentBlock = {
            toolResult: {
              toolUseId: toolUse.toolUseId,
              content: [{ json: toolResult as any }],
              status: 'success'
            }
          }
        } else {
          resultContentBlock = {
            toolResult: {
              toolUseId: toolUse.toolUseId,
              content: [{ text: toolResult as any }],
              status: 'success'
            }
          }
        }

        // GuardrailがActive状態であればチェック実行
        if (
          guardrailSettings.enabled &&
          guardrailSettings.guardrailIdentifier &&
          guardrailSettings.guardrailVersion
        ) {
          try {
            console.log('Applying guardrail to tool result')
            // ツール結果をガードレールで検証
            const toolResultText =
              typeof toolResult === 'string' ? toolResult : JSON.stringify(toolResult)

            console.log({ toolResultText })
            // ツール結果をGuardrailで評価
            const guardrailResult = await window.api.bedrock.applyGuardrail({
              guardrailIdentifier: guardrailSettings.guardrailIdentifier,
              guardrailVersion: guardrailSettings.guardrailVersion,
              source: 'OUTPUT', // ツールからの出力をチェック
              content: [
                {
                  text: {
                    text: toolResultText
                  }
                }
              ]
            })
            console.log({ guardrailResult })

            // ガードレールが介入した場合は代わりにエラーメッセージを使用
            if (guardrailResult.action === 'GUARDRAIL_INTERVENED') {
              console.warn('Guardrail intervened for tool result', guardrailResult)
              let errorMessage = t('guardrail.toolResult.blocked')

              // もしガードレールが出力を提供していれば、それを使用
              if (guardrailResult.outputs && guardrailResult.outputs.length > 0) {
                const output = guardrailResult.outputs[0]
                if (output.text) {
                  errorMessage = output.text
                }
              }

              // エラーステータスのツール結果を作成
              resultContentBlock = {
                toolResult: {
                  toolUseId: toolUse.toolUseId,
                  content: [{ text: errorMessage }],
                  status: 'error'
                }
              }

              toast(t('guardrail.intervention'), {
                icon: '⚠️',
                style: {
                  backgroundColor: '#FEF3C7', // Light yellow background
                  color: '#92400E', // Amber text color
                  border: '1px solid #F59E0B' // Amber border
                }
              })
            }
          } catch (guardrailError) {
            console.error('Error applying guardrail to tool result:', guardrailError)
            // ガードレールエラー時は元のツール結果を使用し続ける
          }
        }

        return resultContentBlock
      } catch (e: any) {
        console.error(`Error executing tool ${toolInput.type}:`, e)

        // 実行中ツールセットから削除
        updateRunField(turnKey, 'executingTools', (prev) => {
          const next = new Set(prev)
          next.delete(toolInput.type)
          return next
        })

        // エラー結果を返す
        return {
          toolResult: {
            toolUseId: toolUse.toolUseId,
            content: [{ text: e.toString() }],
            status: 'error'
          }
        } as ContentBlock
      }
    })

    // 全てのツール実行を並列実行し、全ての結果を待つ
    const settledResults = await Promise.allSettled(toolExecutionPromises)

    // 結果を処理
    const toolResults: ContentBlock[] = settledResults.map((result, index) => {
      if (result.status === 'fulfilled') {
        return result.value
      } else {
        // Promise自体が reject された場合（ここには来ないはずだが念のため）
        const toolUse = toolUseBlocks[index].toolUse!
        return {
          toolResult: {
            toolUseId: toolUse.toolUseId,
            content: [{ text: `Promise rejection: ${result.reason}` }],
            status: 'error'
          }
        } as ContentBlock
      }
    })

    const toolResultMessage: IdentifiableMessage = {
      role: 'user',
      content: toolResults,
      id: generateMessageId()
    }
    currentMessages.push(toolResultMessage)
    setRunMessages(turnKey, (prev) => [...prev, toolResultMessage])
    await persistMessage(toolResultMessage, turnSessionId)

    const stopReason = await streamChat(
      {
        messages: currentMessages,
        modelId,
        system: turnSystem(turnCtx) ? [{ text: turnSystem(turnCtx)! }] : undefined,
        toolConfig: turnCtx.tools.length ? { tools: turnCtx.tools } : undefined
      },
      currentMessages,
      turnKey,
      turnSessionId,
      turnCtx
    )

    if (stopReason === 'tool_use' || stopReason === 'max_tokens') {
      const lastMessage = currentMessages[currentMessages.length - 1].content
      if (lastMessage) {
        // max_tokensで連続JSONパースエラーの場合は処理中断
        if (stopReason === 'max_tokens' && hasConsecutiveJsonParseErrors(currentMessages)) {
          toast.error('Max token limit reached repeatedly. Stopping generation.')

          // 最後のtoolUseIdを取得
          const lastToolUse = lastMessage.find((block) => block.toolUse)?.toolUse
          const toolUseId = lastToolUse?.toolUseId || 'error-tool-use'

          const toolResultMessage: IdentifiableMessage = {
            role: 'user',
            content: [
              {
                toolResult: {
                  toolUseId: toolUseId,
                  content: [{ text: 'Max token limit reached repeatedly. Stopping generation.' }],
                  status: 'error'
                }
              }
            ],
            id: generateMessageId()
          }

          currentMessages.push(toolResultMessage)
          setRunMessages(turnKey, (prev) => [...prev, toolResultMessage])
          await persistMessage(toolResultMessage, turnSessionId)

          patchRunState(turnKey, { loading: false })
          return
        }

        await recursivelyExecTool(lastMessage, currentMessages, turnCtx, turnKey, turnSessionId)
        return
      }
    }
  }

  /** This turn's system prompt: the hook's, plus whatever `prepareTurn` added. */
  const turnSystem = (turnCtx: TurnContext) => turnCtx.systemPrompt ?? systemPrompt

  const handleSubmit = async (userInput: string, attachedImages?: AttachedImage[]) => {
    if (!userInput && (!attachedImages || attachedImages.length === 0)) {
      return toast.error('Please enter a message or attach images')
    }

    if (!modelId) {
      return toast.error('Please select a model')
    }

    // The summary replaces the earlier messages when it lands; a turn now would race it.
    if (compactingKey !== null && compactingKey === runKey) {
      return toast.error(t('compaction.busy'))
    }

    // Fold this message's @mentions into the chat's grants: a mention turns its agent or
    // knowledge base on for the rest of the chat, `disable @Name` turns it off. enabledTools
    // stays the static spec, so this builds the turn's own tool config.
    const { resolved: granted, disabled } = applyMentionGrants(userInput)
    const mentionedAgents = parseMentions(userInput, agents, knowledgeBases, agentId).agents.filter(
      (agent) => !disabled.some((d) => d.kind === 'agent' && d.agent.id === agent.id)
    )
    const mentionedKnowledgeBases = granted.knowledgeBases
    const turnCtx: TurnContext = {
      tools: withMentionedKnowledgeBaseTools(
        applyDelegationAllowlist(enabledTools, granted.agents),
        mentionedKnowledgeBases
      ),
      allowedAgentIds: granted.agents.map((agent) => agent.id!),
      mentionedKnowledgeBases,
      attachments: []
    }

    for (const item of disabled) {
      toast(
        t('delegation.disabledForChat', {
          name: item.kind === 'agent' ? item.agent.name : item.kb.mention
        })
      )
    }

    if (mentionedAgents.length > 0 && !hasInvokeAgentTool(enabledTools)) {
      // メンションしても invokeAgent が無効なら委譲は起きないため明示的に伝える
      if (hasInvokeAgentTool(rawEnabledTools)) {
        // Plan モードでフィルタされた（invokeAgent は読み取り専用ではない）
        toast(t('delegation.unavailableInPlanMode'))
      } else {
        const currentAgentName = agents.find((a) => a.id === agentId)?.name || agentId
        toast(t('delegation.toolDisabled', { agent: currentAgentName }))
      }
    }

    // ターン開始時のセッションを固定する。この後ユーザーが別のチャットを開いても、
    // このターンの状態とメッセージはこのキーに書き込まれ続ける。
    const turnKey = runKey
    const turnSessionId = currentSessionId

    // 添付フォルダは送信ごとに読み直す。前回の送信以降の編集や削除がそのまま反映され、
    // かつツール実行の再帰ごとに PDF を再抽出することはない。
    if (turnSessionId) {
      try {
        const context = await window.api.chatAttachments.buildContext(turnSessionId)
        turnCtx.attachments = (context.blocks ?? []) as ContentBlock[]

        if (context.truncatedFiles?.length) {
          toast(t('attachments.toast.truncated', { files: context.truncatedFiles.join(', ') }))
        }
        for (const skipped of context.skippedFiles ?? []) {
          toast.error(
            t('attachments.toast.skipped', { name: skipped.name, reason: skipped.reason })
          )
        }
      } catch (error) {
        toast.error(
          t('attachments.toast.contextFailed', {
            error: error instanceof Error ? error.message : String(error)
          })
        )
      }
    }

    // Files that change in the project folder during this turn (e.g. written by a command)
    // count as touched by this chat.
    const turnProjectPath = window.store.get('projectPath')
    const stopTrackingFiles =
      turnSessionId && turnProjectPath
        ? trackTurnFileChanges(turnSessionId, turnProjectPath)
        : undefined

    let result
    try {
      patchRunState(turnKey, { loading: true })
      const currentMessages = [...getRunState(turnKey).messages]

      if (prepareTurn) {
        const extra = await prepareTurn(userInput, previousUserPrompts(currentMessages)).catch(
          () => undefined
        )
        if (extra) turnCtx.systemPrompt = systemPrompt ? `${systemPrompt}\n${extra}` : extra
      }
      const kbBlock = buildMentionedKnowledgeBasesPrompt(mentionedKnowledgeBases)
      if (kbBlock) {
        const base = turnSystem(turnCtx)
        turnCtx.systemPrompt = base ? `${base}\n\n${kbBlock}` : kbBlock
      }
      // Where this chat's files belong, so new files land in the chat's folder.
      const folderBlock = await loadChatFolderPrompt(turnSessionId)
      if (folderBlock) {
        const base = turnSystem(turnCtx)
        turnCtx.systemPrompt = base ? `${base}\n\n${folderBlock}` : folderBlock
      }

      const imageContents: any =
        attachedImages?.map((image) => ({
          image: {
            format: image.file.type.split('/')[1] as ImageFormat,
            source: {
              bytes: image.base64
            }
          }
        })) ?? []

      // GuardRails形式のメッセージを構築
      const textContent = guardrailSettings.enabled
        ? {
            guardContent: {
              text: {
                text: userInput
              }
            }
          }
        : {
            text: userInput
          }

      const content = imageContents.length > 0 ? [...imageContents, textContent] : [textContent]

      const userMessage: IdentifiableMessage = {
        role: 'user',
        content,
        id: generateMessageId()
      }

      currentMessages.push(userMessage)
      setRunMessages(turnKey, (prev) => [...prev, userMessage])
      await persistMessage(userMessage, turnSessionId)

      // ユーザーが2つ目のプロンプトを送信したタイミングでタイトル生成を前倒しで実行する。
      // role === 'user' のメッセージにはツール実行結果（toolResult）も含まれるため、
      // text / image / guardContent を持つ「実際のプロンプト」のみをカウントする。
      const userPromptCount = currentMessages.filter(
        (m) =>
          m.role === 'user' &&
          m.content?.some((c) => 'text' in c || 'image' in c || 'guardContent' in c)
      ).length
      if (userPromptCount === 2) {
        // 応答のストリーミングをブロックしないよう、await せずに実行する。
        // 既存のガード（カスタムタイトルはスキップ・セッションごとに1回のみ）は関数内で維持される。
        generateTitleForCurrentSession()
      }

      await streamChat(
        {
          messages: currentMessages,
          modelId,
          system: turnSystem(turnCtx) ? [{ text: turnSystem(turnCtx)! }] : undefined,
          toolConfig: turnCtx.tools.length ? { tools: turnCtx.tools } : undefined
        },
        currentMessages,
        turnKey,
        turnSessionId,
        turnCtx
      )

      const lastMessage = currentMessages[currentMessages.length - 1]
      if (lastMessage.content?.find((v) => v.toolUse)) {
        if (!lastMessage.content) {
          console.warn(lastMessage)
          result = null
        } else {
          result = await recursivelyExecTool(
            lastMessage.content,
            currentMessages,
            turnCtx,
            turnKey,
            turnSessionId
          )
        }
      }

      // チャット完了時に通知を表示（設定が有効な場合のみ）
      if (notification) {
        // 最新のアシスタントメッセージを取得
        const lastAssistantMessage = currentMessages.filter((msg) => msg.role === 'assistant').pop()

        // テキストコンテンツを抽出
        let notificationBody = ''
        if (lastAssistantMessage?.content) {
          const textContent = lastAssistantMessage.content
            .filter((content) => 'text' in content)
            .map((content) => (content as { text: string }).text)
            .join(' ')

          // 最初の1-2文を抽出（または最初の100文字程度）
          notificationBody = textContent
            .split(/[.。]/)
            .filter((sentence) => sentence.trim().length > 0)
            .slice(0, 2)
            .join('. ')
            .trim()

          // 長すぎる場合は切り詰める
          if (notificationBody.length > 100) {
            notificationBody = notificationBody.substring(0, 100) + '...'
          }
        }

        // 応答が空の場合はデフォルトメッセージを使用
        if (!notificationBody) {
          notificationBody = t('notification.messages.chatComplete.body')
        }

        await notificationService.showNotification(t('notification.messages.chatComplete.title'), {
          body: notificationBody,
          silent: false // 通知音を有効化
        })
      }
    } catch (error: any) {
      console.error('Error in handleSubmit:', error)
      toast.error(error.message || 'An error occurred')
    } finally {
      patchRunState(turnKey, { loading: false, executingTools: new Set() })
      // The watcher is debounced; give the last writes of the turn a moment to arrive.
      if (stopTrackingFiles) setTimeout(stopTrackingFiles, 1500)
    }
    return result
  }

  // チャットをクリアする機能
  const clearChat = useCallback(async () => {
    // 進行中のターンは中断しない。新しいセッションに移るだけで、
    // 前のチャットの応答はそのまま続き、戻れば結果が見られる。
    const seq = ++switchSeq.current
    const newSessionId = await createSession('defaultAgent', modelId, systemPrompt)
    if (seq !== switchSeq.current) return
    seedRunMessages(newSessionId, [])
    setCurrentSessionId(newSessionId)
  }, [modelId, systemPrompt, createSession])

  // The chat whose compaction is running (one at a time per hook).
  const [compactingKey, setCompactingKey] = useState<string | null>(null)

  /**
   * Summarize the earlier part of the chat and swap it for the summary, for the model only:
   * the earlier messages stay in the chat and its history, marked compacted. Uses the chat's
   * own model, which already holds this context. Returns whether it compacted.
   */
  const compactChat = useCallback(async (): Promise<boolean> => {
    const key = runKey
    const sessionAtStart = currentSessionId
    if (getRunState(key).loading || compactingKey) return false
    const current = getRunState(key).messages
    const cut = compactionSplit(current)
    if (cut < 0) {
      toast(t('compaction.nothingToCompact'))
      return false
    }
    setCompactingKey(key)
    try {
      const toSummarize = removeTraces(buildModelMessages(current.slice(0, cut)))
      const response = await converse({
        modelId,
        system: [{ text: COMPACTION_SYSTEM_PROMPT }],
        disableThinking: true,
        usageContext: { feature: 'compact', agentId, sessionId: sessionAtStart },
        inferenceConfig: {
          maxTokens: clampMaxTokensToModelLimit(modelId, 16000),
          temperature: 0.2
        },
        messages: [
          {
            role: 'user',
            content: [{ text: compactionRequestText(transcriptForSummary(toSummarize)) }]
          }
        ]
      })
      const content = response?.output?.message?.content
      const summaryText = Array.isArray(content)
        ? content
            .map((b: ContentBlock) => b.text ?? '')
            .join('')
            .trim()
        : ''
      if (!summaryText) {
        const reason = typeof response?.message === 'string' ? response.message : undefined
        throw new Error(reason || t('compaction.emptySummary'))
      }
      // The chat may have changed while the summary was written (a message deleted, say):
      // apply the cut to what is there now, by message identity.
      const latest = getRunState(key).messages
      const boundary = current[cut]
      let latestCut = boundary ? latest.indexOf(boundary) : current.length
      if (latestCut < 0) latestCut = Math.min(cut, latest.length)
      const compactedCount = latest.slice(0, latestCut).filter((m) => !m.metadata?.compacted).length
      const summary = makeSummaryMessage(
        generateMessageId(),
        summaryText,
        compactedCount,
        latest.slice(latestCut)
      )
      setRunMessages(key, applyCompaction(latest, latestCut, summary))
      // The cache point index pointed into the old message list.
      setLastCachePoint(key, undefined)
      if (enableHistory && sessionAtStart) {
        const compactedIds = latest
          .slice(0, latestCut)
          .map((m) => m.id)
          .filter((id): id is string => !!id)
        await compactMessages(
          sessionAtStart,
          compactedIds,
          {
            id: summary.id!,
            role: 'user',
            content: summary.content!,
            timestamp: summary.timestamp!,
            metadata: { modelId, compactionSummary: summary.metadata!.compactionSummary }
          },
          latest[latestCut]?.id
        )
      }
      toast.success(t('compaction.done', { count: compactedCount }))
      return true
    } catch (error: any) {
      console.error('Compaction failed:', error)
      toast.error(t('compaction.failed', { error: error?.message ?? String(error) }))
      return false
    } finally {
      setCompactingKey(null)
    }
  }, [runKey, currentSessionId, compactingKey, modelId, agentId, enableHistory, compactMessages, t])

  // 軽量処理用モデルIDを取得
  const { getLightModelId } = useLightProcessingModel()

  // 現在のセッションにタイトルを生成する関数
  const generateTitleForCurrentSession = useCallback(async () => {
    if (!currentSessionId || !enableHistory) return

    // このセッションIDをタイトル生成済みとしてマーク
    titleGenerated.current.add(currentSessionId)

    try {
      // セッションのタイトルが既にカスタマイズされている場合は生成しない
      // "Chat "で始まるデフォルトタイトルのみ置き換える
      // (checked on the title alone, so a titled chat never copies its whole session)
      if (!getSessionField(currentSessionId, 'title')?.startsWith('Chat ')) return

      // セッションの詳細を取得
      const session = (await loadSession(currentSessionId)) ? getSession(currentSessionId) : null
      if (!session) return

      // 軽量処理用モデルIDを取得
      const lightModelId = getLightModelId()

      // 軽量モデルでタイトルを生成
      const newTitle = await generateSessionTitle(session, lightModelId, t)
      if (newTitle) {
        await updateSessionTitle(currentSessionId, newTitle)
      }
    } catch (error) {
      console.error('Error generating title for current session:', error)
    }
  }, [
    currentSessionId,
    modelId,
    t,
    enableHistory,
    getSession,
    getSessionField,
    loadSession,
    updateSessionTitle
  ])

  // メッセージ数を監視してタイトル生成を実行
  useEffect(() => {
    // メッセージが閾値を超え、まだタイトルが生成されていない場合に実行
    if (
      messages.length > MESSAGE_THRESHOLD &&
      currentSessionId &&
      !titleGenerated.current.has(currentSessionId) &&
      enableHistory
    ) {
      generateTitleForCurrentSession()
    }
  }, [messages.length, currentSessionId, generateTitleForCurrentSession, enableHistory])

  const setSession = useCallback(
    (newSessionId: string) => {
      // 既存のセッションにタイトルを生成
      if (
        currentSessionId &&
        messages.length > MESSAGE_THRESHOLD &&
        !titleGenerated.current.has(currentSessionId) &&
        enableHistory
      ) {
        generateTitleForCurrentSession()
      }

      // 進行中のターンは中断しない。切り替え先を表示するだけで、
      // 元のチャットの応答は裏で続き、戻ればその続きが見られる。
      // Load the chat before showing it: a session not in the startup cache can be tens of MB,
      // and reading it synchronously would freeze the window. The latest switch wins.
      const seq = ++switchSeq.current
      void loadSession(newSessionId).then(() => {
        if (seq === switchSeq.current) setCurrentSessionId(newSessionId)
      })
    },
    [
      messages.length,
      currentSessionId,
      MESSAGE_THRESHOLD,
      generateTitleForCurrentSession,
      enableHistory,
      loadSession
    ]
  )

  return {
    messages,
    loading,
    reasoning,
    waitingForResponse,
    timeoutCountdown,
    heartbeatCount,
    executingTools,
    latestReasoningText, // 最新のreasoningTextを外部に公開
    handleSubmit,
    /** Replace the visible session's messages (used when a message is edited or deleted). */
    setMessages: useCallback(
      (next: IdentifiableMessage[] | ((prev: IdentifiableMessage[]) => IdentifiableMessage[])) =>
        setRunMessages(runKey, next),
      [runKey]
    ),
    currentSessionId,
    /** The agents and knowledge bases on for this chat, and the switch for the grant buttons. */
    mentionGrants,
    /** The chat's agent can hand work to the granted agents (it has `invokeAgent`). */
    delegationAvailable: hasInvokeAgentTool(enabledTools),
    setCurrentSessionId: setSession, // 中断処理付きのセッション切り替え関数を返す
    clearChat,
    /** Summarize the earlier messages for the model (they stay visible, marked compacted). */
    compactChat,
    /** A compaction of the visible chat is running. */
    isCompacting: compactingKey !== null && compactingKey === runKey,
    stopGeneration // 停止ボタン用の関数をエクスポート
  }
}
