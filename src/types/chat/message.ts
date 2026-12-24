import {
  Message as BedrockMessage,
  ConverseStreamMetadataEvent
} from '@aws-sdk/client-bedrock-runtime'

/** What a compaction summary message records about the compaction. */
export interface CompactionSummaryInfo {
  /** How many messages this summary replaced for the model. */
  compactedCount: number
  createdAt: number
  /** How many messages came after the summary at compaction time (kept verbatim). */
  keptCount?: number
  /** The id of the last of those, so the range survives messages that were never saved. */
  lastKeptId?: string
}

/**
 * IDを持つメッセージ型
 * AWS Bedrockのメッセージ型を拡張して、メッセージIDとメタデータを追加
 */
export interface IdentifiableMessage extends BedrockMessage {
  id?: string
  status?: 'idle' | 'streaming' | 'complete' | 'error'
  timestamp?: number
  metadata?: {
    converseMetadata?: ConverseStreamMetadataEvent | Record<string, any>
    sessionCost?: number
    // メッセージを生成したモデルのID（アシスタントメッセージのアイコン表示に使用）
    modelId?: string
    /** Summarized away by a compaction: still shown, no longer sent to the model. */
    compacted?: boolean
    /** This message is a compaction summary standing in for the compacted ones before it. */
    compactionSummary?: CompactionSummaryInfo
    // 将来的に他のメタデータタイプも追加可能
  }
}
