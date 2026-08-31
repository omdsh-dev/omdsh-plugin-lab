import type { MessageId } from '@deepseek-ai/dsh-client-connection/client'
import type { AssistantChatData, ChatSnapshot } from '@deepseek-ai/dsh-client-ui-chat/client'

export interface AssistantAnchor {
  readonly messageId: MessageId
  readonly time: number
}

/**
 * Reads only the finalized message identity and timestamp needed to place the
 * receipt controls. It never reads message blocks, tool arguments or results.
 */
export function latestAssistantAnchor(
  snapshot: Pick<ChatSnapshot, 'order' | 'nodes'>,
): AssistantAnchor | undefined {
  for (let index = snapshot.order.length - 1; index >= 0; index -= 1) {
    const key = snapshot.order[index]
    if (key === undefined) continue
    const node = snapshot.nodes.get(key)
    if (node?.kind !== 'assistant-step') continue
    const finalNode = (node.data as AssistantChatData).finalNode
    if (finalNode?.messageId !== undefined) return { messageId: finalNode.messageId, time: finalNode.time }
  }
  return undefined
}
