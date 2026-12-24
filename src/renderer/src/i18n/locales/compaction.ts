export const compaction = {
  en: {
    compaction: {
      indicatorLabel: 'Context in use: {{percent}}',
      tooltipTokens: 'Context: {{used}} of {{window}} tokens ({{percent}})',
      tooltipEstimated: 'Estimated from the text until the next reply',
      tooltipWindowUnknown: "This model's context window isn't known; {{window}} assumed",
      tooltipCostHeading: 'Sending this context with your next message costs about:',
      tooltipCostCached: '{{cost}} with the prompt cache (within 5 minutes of the last reply)',
      tooltipCostUncached: '{{cost}} without the cache',
      tooltipCostLongContext:
        "Over this model's long-context threshold, so the higher rate applies",
      tooltipCostNote: 'Input only; the reply is billed on top.',
      compact: 'Compact',
      compacting: 'Compacting…',
      compactHint:
        'Summarize the earlier messages so the model gets a short summary instead of the full transcript.',
      nearlyFull: 'The context is almost full ({{percent}}). Compact the chat to keep going.',
      confirmTitle: 'Compact this chat?',
      confirmBody:
        'The model writes a summary of the earlier messages, and from then on it gets that summary instead of them. The messages stay in the chat (collapsed) and in its history, but the model no longer sees their details. Your latest message and what followed it are kept as they are.',
      confirmButton: 'Compact',
      cancel: 'Cancel',
      nothingToCompact: 'Nothing to compact yet',
      busy: 'Wait for the compaction to finish',
      emptySummary: 'The model returned an empty summary',
      done_one: 'Compacted {{count}} message',
      done_other: 'Compacted {{count}} messages',
      failed: 'Compaction failed: {{error}}',
      compactedGroup_one: '{{count}} earlier message compacted',
      compactedGroup_other: '{{count}} earlier messages compacted',
      compactedGroupHint: 'The model sees the summary below instead of these.',
      show: 'Show',
      hide: 'Hide',
      summaryTitle: 'Conversation summary',
      summarySubtitle_one: 'Stands in for {{count}} earlier message',
      summarySubtitle_other: 'Stands in for {{count}} earlier messages'
    }
  },
  ja: {
    compaction: {
      indicatorLabel: '使用中のコンテキスト: {{percent}}',
      tooltipTokens: 'コンテキスト: {{window}} トークン中 {{used}}（{{percent}}）',
      tooltipEstimated: '次の応答までは本文からの概算です',
      tooltipWindowUnknown: 'このモデルのコンテキスト長は不明のため {{window}} と仮定しています',
      tooltipCostHeading: '次のメッセージでこのコンテキストを送るコストの目安:',
      tooltipCostCached: 'プロンプトキャッシュありで {{cost}}（前回の応答から 5 分以内）',
      tooltipCostUncached: 'キャッシュなしで {{cost}}',
      tooltipCostLongContext:
        'このモデルの長文コンテキストのしきい値を超えているため、高い料金が適用されます',
      tooltipCostNote: '入力分のみです。応答の料金は別にかかります。',
      compact: '圧縮',
      compacting: '圧縮中…',
      compactHint: '以前のメッセージを要約し、モデルには全文の代わりに短い要約を渡します。',
      nearlyFull:
        'コンテキストがほぼ一杯です（{{percent}}）。続けるにはチャットを圧縮してください。',
      confirmTitle: 'このチャットを圧縮しますか？',
      confirmBody:
        'モデルが以前のメッセージの要約を書き、以降はそれらの代わりに要約を受け取ります。メッセージはチャット（折りたたみ表示）と履歴に残りますが、モデルはその詳細を参照しなくなります。最新のメッセージとそれ以降はそのまま残ります。',
      confirmButton: '圧縮',
      cancel: 'キャンセル',
      nothingToCompact: '圧縮できるメッセージがまだありません',
      busy: '圧縮が終わるまでお待ちください',
      emptySummary: 'モデルが空の要約を返しました',
      done_one: '{{count}} 件のメッセージを圧縮しました',
      done_other: '{{count}} 件のメッセージを圧縮しました',
      failed: '圧縮に失敗しました: {{error}}',
      compactedGroup_one: '圧縮済みの以前のメッセージ {{count}} 件',
      compactedGroup_other: '圧縮済みの以前のメッセージ {{count}} 件',
      compactedGroupHint: 'モデルにはこれらの代わりに下の要約が渡されます。',
      show: '表示',
      hide: '隠す',
      summaryTitle: '会話の要約',
      summarySubtitle_one: '以前のメッセージ {{count}} 件の代わり',
      summarySubtitle_other: '以前のメッセージ {{count}} 件の代わり'
    }
  }
}
