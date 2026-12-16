import { _iterSSEMessages } from 'openai/core/streaming';
import {
  openAIResponsesProtocol, type OpenAIResponsesRequest, type OpenAIResponsesRawChunk,
  type OpenAIResponsesRawResponse,
} from '@coderai/core/llm/builtin/protocol/openai-responses/index';
import { createRequester } from '@coderai/core/llm/requester';
import { chatGPTRequest } from './chatgpt-auth';

// Plan sharing supports streamed Responses. Use the existing Responses codec
// for tool calls and history, leaving all execution to the CoderAI agent.
async function* stream(request: OpenAIResponsesRequest, cancel: AbortSignal): AsyncGenerator<OpenAIResponsesRawChunk> {
  const controller = new AbortController();
  const signal = AbortSignal.any([cancel, controller.signal, AbortSignal.timeout(600_000)]);
  const { model, input, instructions, tools, reasoning, include, text, prompt_cache_key } = request.params;
  const body = JSON.stringify({
    model, input, instructions, tools, reasoning, include, text, prompt_cache_key,
    store: false, stream: true,
  });
  const response = await chatGPTRequest('responses', signal, body);
  try {
    if (!response.body || (response.headers.has('content-type') &&
        !response.headers.get('content-type')?.toLowerCase().startsWith('text/event-stream'))) {
      throw new Error('ChatGPT did not return a response stream.');
    }
    for await (const event of _iterSSEMessages(response, controller)) {
      if (event.data === '[DONE]') break;
      let chunk: OpenAIResponsesRawChunk;
      try { chunk = JSON.parse(event.data); }
      catch { throw new Error('Invalid ChatGPT response stream.'); }
      if (!chunk || typeof chunk['type'] !== 'string') throw new Error('Invalid ChatGPT event.');
      const type = chunk['type'];
      if (type === 'error' || type === 'response.failed') throw new Error('ChatGPT could not complete this request. Check model access and plan usage.');
      yield chunk;
      if (type === 'response.completed' || type === 'response.incomplete') return;
    }
    signal.throwIfAborted();
    throw new Error('ChatGPT stream ended before the response finished.');
  } finally { controller.abort(); }
}

export const chatGPTRequester = createRequester().with({
  protocol: {
    base: {
      ...openAIResponsesProtocol,
      usesEndpointFetch: false,
      client: () => undefined,
      sendStream: async (_client: unknown, request: OpenAIResponsesRequest, signal: AbortSignal) => ({ body: stream(request, signal) }),
      async send(_client: unknown, request: OpenAIResponsesRequest, signal: AbortSignal) {
        for await (const chunk of stream(request, signal)) {
          if (chunk['type'] === 'response.completed' || chunk['type'] === 'response.incomplete') {
            return { body: chunk['response'] as OpenAIResponsesRawResponse };
          }
        }
        throw new Error('ChatGPT returned no response.');
      },
      decodeError: (error: unknown) => ({ kind: 'provider' as const, message: error instanceof Error ? error.message : 'ChatGPT request failed.', retryable: false }),
    },
  },
});
