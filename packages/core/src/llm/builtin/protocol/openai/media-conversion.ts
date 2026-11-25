import type { ContentPart, Message, ThinkPart, ToolMessage, UserMessage } from '#/llm/message';
import { mediaUrlOf } from '#/llm/protocol/kit/media';
import { toolResultToPlainText } from '#/llm/protocol/patterns';
import type { Pattern } from '#/llm/protocol/pattern';
import type { ToolMessageConversion } from '#/llm/protocol/protocol';

export const TOOL_RESULT_MEDIA_PROMPT = 'Attached media from tool result:';
export const TOOL_RESULT_MEDIA_PLACEHOLDER = '(see attached media)';

function isExtractableMedia(part: ContentPart, extractAudio = false): boolean {
  if (part.type === 'image_url') return true;
  if (extractAudio && part.type === 'audio_url') return true;
  return part.type === 'video_url' && !mediaUrlOf(part).startsWith('data:');
}

export function createExtractToolMedia(extractAudio = false): Pattern<Message> {
  return {
    name: 'extractToolMedia',
    rewrite(items, index) {
      const first = items[index];
      if (first === undefined || first.role !== 'tool') return null;
      let end = index;
      while (end < items.length && items[end]?.role === 'tool') {
        end += 1;
      }
      const run = items.slice(index, end) as ToolMessage[];
      const media: ContentPart[] = [];
      for (const message of run) {
        for (const part of message.content) {
          if (isExtractableMedia(part, extractAudio)) {
            media.push(part);
          }
        }
      }
      if (media.length === 0) return null;
      const stripped = run.map((message) => {
        const content = message.content.filter((part) => !isExtractableMedia(part, extractAudio));
        const hadAttachment = message.content.some(
          (part) => part.type === 'image_url' || (extractAudio && part.type === 'audio_url'),
        );
        const hasText = content.some((part) => part.type === 'text' && part.text.length > 0);
        const hasAudio = content.some((part) => part.type === 'audio_url');
        const hasDataVideo = content.some((part) => part.type === 'video_url');
        if (!hasText && !hasAudio && !hasDataVideo && hadAttachment) {
          return {
            ...message,
            content: [
              { type: 'text', text: TOOL_RESULT_MEDIA_PLACEHOLDER } as ContentPart,
              ...message.content.filter((part): part is ThinkPart => part.type === 'think'),
            ],
          };
        }
        if (content.length === message.content.length) return message;
        return { ...message, content };
      });
      const mediaUser: UserMessage = {
        role: 'user',
        content: [{ type: 'text', text: TOOL_RESULT_MEDIA_PROMPT }, ...media],
      };
      return { consumed: run.length, replacement: [...stripped, mediaUser] };
    },
  };
}

export const extractToolMedia: Pattern<Message> = createExtractToolMedia();

export function openAIMediaConversionPatterns(
  conversion: ToolMessageConversion | undefined,
  extractAudio = false,
): readonly Pattern<Message>[] {
  if (conversion === 'keep_parts') return [];
  return [conversion === 'extract_text' ? toolResultToPlainText : createExtractToolMedia(extractAudio)];
}
