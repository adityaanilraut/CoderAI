import { test } from 'node:test';
import assert from 'node:assert/strict';
const { chooseModel } = await import('../apps/coderai/src/tui/model-picker.ts');

function setup(answers) {
  const choices = [], messages = [], validated = [], selected = [];
  const runtime = {
    harness: { getConfig: async () => ({ providers: { openai: { type: 'openai' }, deepseek: { type: 'openai' } }, models: {
      fast: { provider: 'openai', model: 'gpt-fast', displayName: 'GPT Fast' },
      reason: { provider: 'deepseek', model: 'deepseek-reasoner' },
    } }) },
    session: { getStatus: async () => ({ model: 'fast' }), setModel: async alias => selected.push(alias) },
    validateModel: async alias => validated.push(alias),
  };
  const choose = async (title, items) => { choices.push({ title, items }); return answers.shift() ?? ''; };
  const view = { choose, chooseSearchable: choose, message: text => messages.push(text) };
  return { runtime, view, choices, messages, validated, selected };
}

test('model picker groups configured models by provider and selects the alias', async () => {
  const f = setup(['openai', 'fast']);
  await chooseModel(f.runtime, f.view);
  assert.deepEqual(f.choices[0].items.map(item => item.label), ['DeepSeek', 'OpenAI', 'Add provider or model…']);
  assert.equal(f.choices[1].items[0].label, '[current] GPT Fast');
  assert.match(f.choices[1].items[0].description, /Current/);
  assert.deepEqual(f.validated, ['fast']);
  assert.deepEqual(f.selected, ['fast']);
});

test('model picker can return to providers and cancel without changing model', async () => {
  const f = setup(['openai', '\0back', 'deepseek', '']);
  await chooseModel(f.runtime, f.view);
  assert.equal(f.choices.length, 4);
  assert.equal(f.choices[3].items[0].label, 'deepseek-reasoner');
  assert.deepEqual(f.selected, []);
});


test('model picker exposes context and capabilities and keeps setup available for providers without models', async () => {
  const f = setup(['empty', '\0back', 'openai', 'fast']);
  f.runtime.harness.getConfig = async () => ({ providers: { openai: { type: 'openai' }, empty: { type: 'anthropic' } }, models: {
    fast: { provider: 'openai', model: 'fast-id', displayName: 'Fast', maxContextSize: 128000, capabilities: ['image_in', 'thinking'] },
  } });
  await chooseModel(f.runtime, f.view);
  assert.match(f.choices[0].items.find(item => item.value === 'empty').description, /0 configured models/);
  assert.ok(f.choices[1].items.some(item => item.value === '\0setup' && item.pinned));
  assert.match(f.choices[3].items[0].description, /Context: 128,000.*Images.*Thinking/);
});

test('model picker refreshes the configuration after setup and selects a newly added model', async () => {
  const f = setup(['\0setup', 'openai', 'fresh']);
  let configured = false, reloaded = false;
  f.runtime.harness.getConfig = async () => ({ providers: { openai: { type: 'openai' } }, models: configured ? { fresh: { provider: 'openai', model: 'fresh-model' } } : {} });
  f.view.suspend = async () => { configured = true; };
  f.runtime.session.reloadSession = async () => { reloaded = true; };
  await chooseModel(f.runtime, f.view);
  assert.ok(reloaded); assert.deepEqual(f.selected, ['fresh']);
  assert.deepEqual(f.messages, ['Model: fresh-model']);
});

test('model picker shows video, audio and dynamic tool capability badges', async () => {
  const f = setup(['openai', 'media']);
  f.runtime.harness.getConfig = async () => ({ providers: { openai: { type: 'openai' } }, models: {
    media: { provider: 'openai', model: 'media-model', capabilities: ['video_in', 'audio_in', 'dynamically_loaded_tools'] },
  } });
  await chooseModel(f.runtime, f.view);
  assert.match(f.choices[1].items[0].description, /Video.*Audio.*Tool Select/);
});

test('each visit discovers fresh IDs and only a confirmed selection creates an alias', async t => {
  const { createServer } = await import('node:http');
  let requests = 0;
  const server = createServer((req, res) => {
    assert.equal(req.url, '/v1/models');
    assert.equal(req.headers.authorization, 'Bearer example-only');
    res.end(JSON.stringify({ data: [{ id: 'existing' }, { id: 'new.' + ++requests, context_window: 120000, input_modalities: ['image'] }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const f = setup(['api', '\0back', 'api', '\0live:0']);
  const config = {
    providers: { api: { type: 'openai_responses', apiKey: 'example-only', baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1' } },
    models: { 'new-2': { provider: 'api', model: 'existing', maxContextSize: 10000 } }, defaultModel: 'new-2',
  };
  let writes = 0, reloads = 0;
  f.runtime.harness.getConfig = async () => config;
  f.runtime.harness.setConfig = async patch => { writes++; Object.assign(config.models, patch.models); };
  f.runtime.session.reloadSession = async () => { reloads++; };
  f.view.ask = async (question, status, value) => {
    assert.equal(writes, 0);
    assert.equal(value, '120000');
    return '100k';
  };
  await chooseModel(f.runtime, f.view);
  assert.equal(requests, 2);
  assert.equal(f.choices[1].items[1].label, 'new.1');
  assert.equal(f.choices[3].items[1].label, 'new.2');
  assert.equal(writes, 1);
  assert.equal(reloads, 1);
  assert.deepEqual(f.selected, ['new-2-2']);
  assert.deepEqual(config.models['new-2-2'], { provider: 'api', model: 'new.2', capabilities: ['image_in'], maxContextSize: 100000 });
  assert.equal(config.defaultModel, 'new-2');
});

test('subagent picker keeps saved aliases available when discovery fails', async () => {
  const { chooseSecondaryAlias } = await import('../apps/coderai/src/tui/model-picker.ts');
  const f = setup(['fast']);
  const warnings = [];
  f.view.notice = message => warnings.push(message);
  f.runtime.harness.getConfig = async () => ({
    providers: { api: { type: 'openai', baseUrl: 'https://example.test', apiKeyEnv: 'CODERAI_UNUSED_SUBAGENT_KEY_902' } },
    models: { fast: { model: 'saved', provider: 'api' } },
  });
  assert.equal(await chooseSecondaryAlias(f.runtime, f.view), 'fast');
  assert.match(warnings[0], /CODERAI_UNUSED_SUBAGENT_KEY_902/);
  assert.equal(f.choices[0].title, 'Default subagent model');
  assert.deepEqual(f.selected, []);
});
