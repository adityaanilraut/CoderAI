import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
const { browseModelCatalog, browseProviderModels, discoverProviderModels } = await import('../apps/coderai/src/model-catalog.ts');

async function serverFixture(t, handler) {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ url: req.url, headers: req.headers });
    res.setHeader('Content-Type', 'application/json');
    handler(req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, requests };
}

test('OpenAI-compatible discovery uses the exact configured prefix and reads DeepSeek metadata', async t => {
  const f = await serverFixture(t, (_req, res) => res.end(JSON.stringify({ data: [
    { id: 'zeta' },
    { id: 'alpha', name: 'Alpha model', context_window: 128000, input_modalities: ['text', 'image'], effort: { supported_levels: ['high'] } },
    { id: 'alpha', context_window: 256000, input_modalities: ['text', 'image'], effort: { supported_levels: ['high'] } },
    { id: 'escape\u001b[2J' }, { id: '' }, null,
  ] })));
  const models = await discoverProviderModels({ type: 'openai', baseUrl: `${f.baseUrl}/v1/`, apiKey: 'secret-value', customHeaders: { 'x-test': 'present' } });
  assert.deepEqual(models.map(model => model.id), ['alpha', 'zeta']);
  assert.equal(models[0].context, 256000);
  assert.deepEqual(models[0].capabilities, ['image_in', 'thinking']);
  assert.equal(models[1].context, undefined);
  assert.equal(f.requests[0].url, '/v1/models');
  assert.equal(f.requests[0].headers.authorization, 'Bearer secret-value');
  assert.equal(f.requests[0].headers['x-test'], 'present');
});

test('Anthropic discovery adds /v1 once, paginates, and reads token limits', async t => {
  const f = await serverFixture(t, (req, res) => res.end(JSON.stringify(req.url.includes('after_id') ? {
    data: [{ id: 'second', display_name: 'Second', max_input_tokens: 100000, capabilities: { image_input: { supported: true }, thinking: { supported: true } } }], has_more: false,
  } : { data: [{ id: 'first' }], has_more: true, last_id: 'first' })));
  for (const path of ['', '/v1/']) {
    const models = await discoverProviderModels({ type: 'anthropic', baseUrl: f.baseUrl + path, apiKey: 'test-key' });
    assert.deepEqual(models.map(model => model.id), ['first', 'second']);
    assert.equal(models[1].context, 100000);
    assert.deepEqual(models[1].capabilities, ['image_in', 'thinking']);
  }
  assert.ok(f.requests.every(req => req.url.startsWith('/v1/models?')));
  assert.equal(f.requests[0].headers['x-api-key'], 'test-key');
  assert.equal(f.requests[0].headers['anthropic-version'], '2023-06-01');
  assert.match(f.requests[1].url, /after_id=first/);
});

test('Google discovery strips models prefix, filters embedding models, and follows page tokens', async t => {
  const f = await serverFixture(t, (req, res) => res.end(JSON.stringify(req.url.includes('pageToken') ? {
    models: [{ name: 'models/second', supportedGenerationMethods: ['generateContent'], inputTokenLimit: 200000 }],
  } : { models: [
    { name: 'models/first', displayName: 'First', supportedGenerationMethods: ['generateContent'], inputTokenLimit: 100000 },
    { name: 'models/embedding', supportedGenerationMethods: ['embedContent'] },
  ], nextPageToken: 'next-page' })));
  for (const path of ['', '/v1beta/']) {
    const models = await discoverProviderModels({ type: 'google-genai', baseUrl: f.baseUrl + path, apiKey: 'google-secret' });
    assert.deepEqual(models.map(model => model.id), ['first', 'second']);
    assert.equal(models[0].context, 100000);
  }
  assert.ok(f.requests.every(req => req.url.startsWith('/v1beta/models?') && !req.url.includes('google-secret')));
  assert.equal(f.requests[0].headers['x-goog-api-key'], 'google-secret');
});

test('HTTP errors, malformed responses and redirects expose no credential or response text', async t => {
  for (const status of [401, 403, 404, 500, 302, 200]) {
    const f = await serverFixture(t, (_req, res) => {
      res.statusCode = status;
      if (status === 302) res.setHeader('Location', 'https://example.com?key=LEAKED_SECRET');
      res.end('LEAKED_SECRET');
    });
    await assert.rejects(discoverProviderModels({ type: 'openai', baseUrl: f.baseUrl, apiKey: 'LEAKED_SECRET' }), error => {
      assert.doesNotMatch(error.message, /LEAKED_SECRET|127\.0\.0\.1|example\.com/);
      return true;
    });
  }
});

test('discovery rejects malformed and repeating pages and honors cancellation', async t => {
  const malformed = await serverFixture(t, (_req, res) => res.end(JSON.stringify({ unexpected: [] })));
  await assert.rejects(discoverProviderModels({ type: 'openai', baseUrl: malformed.baseUrl, apiKey: 'key' }), /unsupported model list/);
  const repeating = await serverFixture(t, (_req, res) => res.end(JSON.stringify({ data: [{ id: 'same' }], has_more: true, last_id: 'same' })));
  await assert.rejects(discoverProviderModels({ type: 'anthropic', baseUrl: repeating.baseUrl, apiKey: 'key' }), /too many model pages/);
  const pending = await serverFixture(t, () => {});
  const controller = new AbortController();
  const result = discoverProviderModels({ type: 'openai', baseUrl: pending.baseUrl, apiKey: 'key' }, controller.signal);
  controller.abort();
  await assert.rejects(result, { name: 'AbortError' });
});

test('missing environment credentials and Vertex AI offer manual model entry', async () => {
  await assert.rejects(discoverProviderModels({ type: 'openai', baseUrl: 'https://example.com', apiKeyEnv: 'CODERAI_TEST_UNSET_KEY_746125' }), /Set CODERAI_TEST_UNSET_KEY_746125/);
  await assert.rejects(discoverProviderModels({ type: 'vertexai', baseUrl: 'https://example.com' }), /Enter a model ID manually/);
});

test('automatic discovery does not send ambient OpenAI credentials to compatible gateways', async t => {
  const f = await serverFixture(t, (_req, res) => res.end('{}'));
  const previous = process.env.OPENAI_API_KEY;
  try {
    process.env.OPENAI_API_KEY = 'private-openai-test-key';
    await assert.rejects(discoverProviderModels({ type: 'openai', baseUrl: f.baseUrl }), /explicit key/);
    assert.equal(f.requests.length, 0);
  } finally {
    if (previous === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previous;
  }
});

test('individual and bulk discovery share registry model metadata and deduplicate each browse', async t => {
  const api = 'https://inference.example.test/v1';
  const entry = id => ({ id, name: id, api, type: 'openai', models: {
    model: { id: `${id}-model`, name: 'Test model', limit: { context: 64000 }, modalities: { input: ['text', 'image'] } },
  } });
  const f = await serverFixture(t, (_req, res) => res.end(JSON.stringify({ first: entry('first'), second: entry('second') })));
  const provider = { type: 'openai', baseUrl: api, source: { kind: 'apiJson', url: `${f.baseUrl}/api.json` } };
  const direct = await browseProviderModels('first', provider);
  const bulk = await browseModelCatalog({ first: provider, second: provider, static: { ...provider, modelSource: 'static' } });
  assert.deepEqual(bulk.map(item => item.provider), ['first', 'second']);
  assert.deepEqual(bulk[0].models, direct);
  assert.equal(direct[0].context, 64000);
  assert.deepEqual(direct[0].capabilities, ['image_in']);
  assert.deepEqual(f.requests.map(item => item.url), ['/api.json', '/api.json']);
});

test('model listing and refresh check live providers without editing aliases, with an offline option', { timeout: 35000 }, async t => {
  const { fixture } = await import('./fixture.mjs');
  const { readFile, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const f = await fixture();
  t.after(f.cleanup);
  for (const name of Object.keys(f.env)) if (name.startsWith('CODERAI_MODEL_')) delete f.env[name];
  const api = await serverFixture(t, (_req, res) => {
    if (api.requests.length === 3) { res.statusCode = 401; res.end('hidden'); return; }
    res.end(JSON.stringify({ data: [{ id: 'saved' }, { id: 'fresh-' + api.requests.length }] }));
  });
  const path = join(f.home, 'config.toml');
  const original = `default_model = "mine"
[providers.test]
type = "openai_responses"
base_url = "${api.baseUrl}/v1"
api_key = "hidden"
[models.mine]
provider = "test"
model = "saved"
max_context_size = 50000
`;
  await writeFile(path, original);
  const saved = await f.run(['models', 'list', '--saved']);
  assert.equal(saved.code, 0, saved.stderr);
  assert.equal(api.requests.length, 0);
  const listed = await f.run(['models', 'list']);
  assert.match(listed.stdout, /mine\s+test\s+saved\s+default/);
  assert.match(listed.stdout, /available\s+test\s+fresh-1/);
  assert.doesNotMatch(listed.stdout, /available\s+test\s+saved/);
  const refreshed = await f.run(['providers', 'refresh']);
  assert.equal(refreshed.code, 0, refreshed.stderr);
  assert.match(refreshed.stdout, /2 listed, 1 available/);
  const offline = await f.run(['models', 'list']);
  assert.match(offline.stdout, /mine\s+test\s+saved/);
  assert.match(offline.stderr, /401/);
  assert.doesNotMatch(offline.stdout + offline.stderr, /hidden/);
  assert.equal(await readFile(path, 'utf8'), original);
  assert.equal(api.requests.length, 3);
});
