import {
  openAIResponsesProtocol, type OpenAIResponsesRequest, type OpenAIResponsesNativeMessage,
  type OpenAIResponsesRawChunk,
} from '@coderai/core/llm/builtin/protocol/openai-responses/index';
import { createRequester } from '@coderai/core/llm/requester';
import { openCodex } from './codex-client';

interface EventParams {
  threadId: string;
  turnId: string;
  delta?: string;
  itemId?: string;
  item?: { type: string; id: string; text?: string };
  tokenUsage?: { total: { inputTokens: number; outputTokens: number; cachedInputTokens: number } };
  turn?: { id: string; status: string; error?: { codexErrorInfo?: string } };
  callId?: string;
  tool?: string;
  arguments?: unknown;
}

// Codex reserves mcp and mcp__* for servers it manages itself. Allocate
// aliases across the active tools and replayed calls, including removed tools.
function codexToolAliases(names: Set<string>) {
  const aliases = new Map<string, string>();
  for (const name of [...names]) {
    if (name !== 'mcp' && !name.startsWith('mcp__')) continue;
    const base = 'ext' + name.slice(3);
    let alias = base;
    for (let index = 1; names.has(alias); index++) {
      const suffix = '_' + index;
      alias = base.slice(0, 64 - suffix.length) + suffix;
    }
    names.add(alias);
    aliases.set(name, alias);
  }
  return aliases;
}

// Reuse the Responses encoder and decoder, but keep execution and permissions in
// CoderAI. Each inference step replays its history into a fresh ephemeral thread.
async function* stream(request: OpenAIResponsesRequest, signal: AbortSignal): AsyncGenerator<OpenAIResponsesRawChunk> {
  const { model, instructions, input, tools, reasoning, text } = request.params;
  const history = [...(input as OpenAIResponsesNativeMessage[])].filter(item => item.type !== 'reasoning');
  // CoderAI appends system reminders as subsequent user messages.
  const boundary = history.findLastIndex(item => item.type !== 'message' || item.role !== 'user');
  const prompt: object[] = [];
  for (const message of history.splice(boundary + 1)) {
    if (message.type !== 'message') continue;
    for (const part of message.content) {
      if (part.type === 'input_text') prompt.push({ type: 'text', text: part.text, text_elements: [] });
      else if (part.type === 'input_image') prompt.push({ type: 'image', url: part.image_url });
      else throw new Error('Unsupported ChatGPT attachment.');
    }
  }
  if (!prompt.length) prompt.push({ type: 'text', text: 'Continue from the preceding conversation and tool results.', text_elements: [] });
  const dynamicTools = (tools ?? []).flatMap(tool => tool.type === 'function' ? [{
    type: 'function', name: tool.name, description: tool.description ?? '', inputSchema: tool.parameters,
  }] : []);
  const names = new Set(dynamicTools.map(tool => tool.name));
  for (const item of history) if (item.type === 'function_call') names.add(item.name);
  const aliases = codexToolAliases(names);
  // Only advertised tools may be dispatched, even if history mentions others.
  const hostNames = new Map<string, string>();
  for (const tool of dynamicTools) {
    const hostName = tool.name;
    tool.name = aliases.get(hostName) ?? hostName;
    hostNames.set(tool.name, hostName);
  }
  const client = await openCodex(AbortSignal.any([signal, AbortSignal.timeout(600_000)]));
  try {
    await client.requireChatGPT();
    const start = await client.call<{ thread: { id: string }; modelProvider: string; model: string }>('thread/start', {
      model, modelProvider: 'openai', allowProviderModelFallback: false,
      ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never', environments: [],
      baseInstructions: instructions || 'You are a coding assistant.',
      developerInstructions: 'Use only the host-provided dynamic tools for actions. The host manages permissions.',
      dynamicTools,
    });
    if (start.modelProvider !== 'openai' || start.model !== model) throw new Error('Codex did not select the requested OpenAI model. Refresh your model list.');
    const threadId = start.thread.id;
    if (history.length) {
      const items = history.map(item => item.type === 'function_call'
        ? { ...item, name: aliases.get(item.name) ?? item.name } : item);
      await client.call('thread/inject_items', { threadId, items });
    }
    const { turn } = await client.call<{ turn: { id: string } }>('turn/start', {
      threadId, input: prompt, effort: reasoning?.effort,
      outputSchema: text?.format?.type === 'json_schema' ? text.format.schema : undefined,
    });
    const streamed = new Set<string>();
    let usage;
    for (;;) {
      const event = await client.next();
      const data = event.params as EventParams | undefined;
      if (event.id !== undefined && event.method !== 'item/tool/call') throw new Error('Unexpected request from Codex. No action was approved.');
      if (!data || data.threadId !== threadId || (data.turnId ?? data.turn?.id) !== turn.id) continue;
      if (event.method === 'item/agentMessage/delta' && data.delta) {
        if (data.itemId) streamed.add(data.itemId);
        yield { type: 'response.output_text.delta', delta: data.delta };
      } else if (event.method === 'item/completed' && data.item?.type === 'agentMessage' && !streamed.has(data.item.id) && data.item.text) {
        yield { type: 'response.output_text.delta', delta: data.item.text };
      } else if (event.method === 'thread/tokenUsage/updated' && data.tokenUsage) {
        const total = data.tokenUsage.total;
        usage = { input_tokens: total.inputTokens, output_tokens: total.outputTokens, input_tokens_details: { cached_tokens: total.cachedInputTokens } };
      } else if (event.method === 'item/tool/call') {
        const name = data.tool && hostNames.get(data.tool);
        if (!data.callId || !name) throw new Error('Unknown tool requested by Codex.');
        // End this step at the first tool call. The host executes it through
        // its normal approval flow and supplies the result on the next step.
        const item = { type: 'function_call', call_id: data.callId, name, arguments: JSON.stringify(data.arguments) };
        yield { type: 'response.output_item.added', output_index: 0, item };
        yield { type: 'response.output_item.done', output_index: 0, item };
        break;
      } else if (event.method === 'turn/completed') {
        if (data.turn?.status !== 'completed') {
          const code = data.turn?.error?.codexErrorInfo;
          if (code === 'usageLimitExceeded') throw new Error('ChatGPT Codex usage limit reached. Check your plan and reset time.');
          throw new Error('ChatGPT turn failed. Check your sign-in, model access and Codex usage limits.');
        }
        break;
      }
    }
    yield { type: 'response.completed', response: { id: turn.id, status: 'completed', usage } };
  } finally { client.close(); }
}

export const codexRequester = createRequester().with({
  protocol: {
    base: {
      ...openAIResponsesProtocol,
      usesEndpointFetch: false,
      client: () => undefined,
      sendStream: async (_client: unknown, request: OpenAIResponsesRequest, signal: AbortSignal) => ({ body: stream(request, signal) }),
      async send(_client: unknown, request: OpenAIResponsesRequest, signal: AbortSignal) {
        const output: unknown[] = [];
        for await (const chunk of stream(request, signal)) {
          if (chunk['type'] === 'response.output_text.delta') output.push({ type: 'message', content: [{ type: 'output_text', text: chunk['delta'] }] });
          if (chunk['type'] === 'response.output_item.done') output.push(chunk['item']);
          if (chunk['type'] === 'response.completed') return { body: { ...chunk['response'] as object, output } };
        }
        throw new Error('Codex returned no response.');
      },
      decodeError: (error: unknown) => ({ kind: 'provider' as const, message: error instanceof Error ? error.message : 'Codex failed.', retryable: false }),
    },
  },
});
