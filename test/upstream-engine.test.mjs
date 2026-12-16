import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { build } from 'esbuild';
import { engineBundlePlugins } from '../scripts/bundle-options.mjs';
import { fixture } from './fixture.mjs';

const dir = await mkdtemp(resolve('node_modules/.upstream-engine-'));
after(() => rm(dir, { recursive: true, force: true }));
const entry = join(dir, 'engine.mjs');
await build({
  stdin: { resolveDir: process.cwd(), contents: `
    export { AppendLogStore } from './packages/core/src/store/append-log.ts';
    export { InMemoryStorageService } from './packages/core/src/store/backend/memory.ts';
    export { createRequester } from './packages/core/src/llm/requester.ts';
    export { googleGenAIProtocol } from './packages/core/src/llm/builtin/protocol/google-genai/index.ts';
    export { normalizeKimiToolSchema } from './packages/core/src/llm/builtin/provider/kimi/schema.ts';
    export { prepareSystemPromptContext } from './packages/agent-core-v2/src/agent/profile/context.ts';
    export { mcpEnvBindings } from './packages/agent-core-v2/src/app/mcpConfig/configSection.ts';
    export { StdioReadBuffer, StdioMessageTooLargeError } from './packages/agent-core-v2/src/mcpCore/stdio-read-buffer.ts';
  ` },
  outfile: entry, bundle: true, platform: 'node', format: 'esm', target: 'node24',
  tsconfigRaw: { compilerOptions: { experimentalDecorators: true } },
  plugins: engineBundlePlugins(),
});
const api = await import(entry);

test('session journal replays fragmented Unicode and recognizes its own concurrent append', async () => {
  const storage = new api.InMemoryStorageService();
  const log = new api.AppendLogStore(storage);
  const raw = Buffer.from('{"text":"東京🙂"}\r\n');
  await storage.write('agent', 'wire.jsonl', raw);
  storage.readStream = async function* () {
    for (const byte of raw) yield Uint8Array.of(byte);
    log.append('agent', 'wire.jsonl', { text: 'next' });
    await log.flush();
  };

  assert.deepEqual(await Array.fromAsync(log.read('agent', 'wire.jsonl')), [{ text: '東京🙂' }]);
  assert.equal(log.externallyModified('agent', 'wire.jsonl'), false);
  await storage.append('agent', 'wire.jsonl', Buffer.from('{"text":"external"}\n'));
  assert.equal(log.externallyModified('agent', 'wire.jsonl'), true);
  log.dispose();
});

test('Kimi tool schemas keep an object root and expand references in union branches', () => {
  const input = {
    type: ['object', 'null'],
    oneOf: [
      { $ref: '#/$defs/File' },
      { properties: { pattern: { type: 'string' } }, required: ['pattern'] },
    ],
    $defs: {
      File: { properties: { path: { const: 'README.md' } }, required: ['path'] },
    },
  };
  const schema = api.normalizeKimiToolSchema(input);
  assert.equal(schema.type, 'object');
  assert.deepEqual(schema.anyOf, [
    { type: 'object', properties: { path: { type: 'string', const: 'README.md' } }, required: ['path'] },
    { type: 'object', properties: { pattern: { type: 'string' } }, required: ['pattern'] },
  ]);
  assert.equal(schema.oneOf, undefined);
  assert.equal(schema.$defs, undefined);
  assert.equal(input.oneOf[0].$ref, '#/$defs/File');
});

test('Google requests keep HTTP request IDs separate from response IDs and release abort listeners', async () => {
  const { signal } = new AbortController();
  const initialListeners = getEventListeners(signal, 'abort');
  const payload = {
    responseId: 'provider-response',
    candidates: [{ content: { role: 'model', parts: [{ text: 'hello' }] }, finishReason: 'STOP' }],
  };
  for (const stream of [true, false]) {
    const headers = {
      'content-type': stream ? 'text/event-stream' : 'application/json',
      'x-provider-tier': 'standard',
      ...(stream ? { 'x-request-id': 'transport-request' } : {}),
    };
    const outcome = await api.createRequester().generate({
      protocol: { base: api.googleGenAIProtocol, stream },
      endpoint: {
        baseUrl: 'https://provider.example.test',
        credentials: { resolve: () => ({ apiKey: 'fixture' }) },
        fetch: async () => new Response(stream ? `data: ${JSON.stringify(payload)}\n\n` : JSON.stringify(payload), { headers }),
      },
      model: { spec: { provider: 'google-genai', name: 'gemini-fixture' } },
      content: { messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] },
    }, { signal });
    assert.equal(outcome.type, 'done', JSON.stringify(outcome));
    assert.equal(outcome.messageId, 'provider-response');
    assert.equal(outcome.requestId, stream ? 'transport-request' : undefined);
    assert.equal(outcome.headers['x-provider-tier'], 'standard');
  }
  assert.deepEqual(getEventListeners(signal, 'abort'), initialListeners);
});

test('system prompt listings collapse VCS and dependencies and keep ordinary hidden directories', async () => {
  const entries = new Map([
    ['/work', [['.DS_Store', false], ['node_modules', true], ['src', true]]],
    ['/work/src', [['.DS_Store', false], ['index.ts', false]]],
    ['/extras', [['.git', true], ['.github', true]]],
    ['/extras/.github', [['workflows', true]]],
  ]);
  const readdir = async (path) => {
    assert.ok(entries.has(path), path);
    return entries.get(path).map(([name, isDirectory]) => ({ name, isDirectory }));
  };
  const context = await api.prepareSystemPromptContext({ fs: { readdir }, homeDir: '/home' }, '/work', undefined, {
    additionalDirs: ['/extras'],
    preloadedAgentsMd: { content: '', paths: [], files: new Map() },
  });
  assert.match(context.cwdListing, /node_modules\/\n/);
  assert.match(context.cwdListing, /index\.ts/);
  assert.doesNotMatch(context.cwdListing, /\.DS_Store/);
  assert.match(context.additionalDirsInfo, /\.git\/\n/);
  assert.match(context.additionalDirsInfo, /workflows\//);
});

test('stdio MCP decodes split frames and clears an oversized unfinished frame', () => {
  const frame = Buffer.from('{"jsonrpc":"2.0","method":"notifications/message","params":{"data":"東京"}}\r\n');
  const reader = new api.StdioReadBuffer(frame.length);
  for (const byte of frame.subarray(0, -1)) {
    reader.append(Buffer.from([byte]));
    assert.equal(reader.readMessage(), null);
  }
  reader.append(frame.subarray(-1));
  assert.equal(reader.readMessage().params.data, '東京');
  reader.append(Buffer.alloc(frame.length + 1, 32));
  assert.throws(() => reader.readMessage(), api.StdioMessageTooLargeError);
  assert.equal(reader.bufferedBytes, 0);
  const limitEnv = api.mcpEnvBindings.maxStdioMessageBytes;
  assert.equal(limitEnv.env, 'KIMI_MCP_MAX_STDIO_MESSAGE_BYTES');
  assert.equal(limitEnv.parse('1024'), 1024);
  assert.equal(limitEnv.parse('0'), undefined);
});

test('the MCP probe closes oversized servers at the configured frame limit', { timeout: 30000 }, async t => {
  const f = await fixture();
  t.after(f.cleanup);
  const serverPath = join(f.root, 'frame-server.mjs');
  await writeFile(serverPath, `
    import { createInterface } from 'node:readline';
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined) continue;
      let result = {};
      if (method === 'initialize') {
        result = {
          protocolVersion: params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'fixture'.repeat(45), version: '1' },
        };
      } else if (method === 'tools/list') {
        result = { tools: [] };
      }
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
    }
  `);
  await writeFile(join(f.home, 'mcp.json'), JSON.stringify({
    mcpServers: { fixture: { command: process.execPath, args: [serverPath] } },
  }));
  await writeFile(join(f.home, 'config.toml'), '[mcp]\nmax_stdio_message_bytes = 256\nstartup_timeout_ms = 5000\n');
  const limited = await f.run(['--trust', 'mcp', 'test', 'fixture']);
  assert.equal(limited.code, 1, limited.stdout);
  assert.match(limited.stderr, /MCP stdio message exceeds the 256 bytes limit/);

});
