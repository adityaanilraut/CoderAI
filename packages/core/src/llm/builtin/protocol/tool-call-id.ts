import { sanitizeToolCallId } from '#/llm/protocol/kit/ids';

export { sanitizeToolCallId } from '#/llm/protocol/kit/ids';

export function sanitizeOpenAIResponsesCallId(id: string, maxLength?: number): string {
  const [callId] = id.split('|', 1);
  return sanitizeToolCallId(callId ?? id, maxLength);
}
