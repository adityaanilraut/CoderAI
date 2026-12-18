import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { fixture } from './fixture.mjs';

test('provider and model commands preserve existing configuration and never expose keys', { timeout: 45000 }, async t => {
  const f = await fixture(); t.after(f.cleanup);
  const base = f.env.CODERAI_MODEL_BASE_URL;
  for (const key of Object.keys(f.env)) if (key.startsWith('CODERAI_MODEL_')) delete f.env[key];
  f.env.TEST_KEY_A = 'secret-value-a'; f.env.TEST_KEY_B = 'secret-value-b';
  const run = async (...args) => {
    const result = await f.run(args);
    assert.equal(result.code, 0, `${args.join(' ')}: ${result.stderr}`);
    assert.doesNotMatch(result.stdout + result.stderr, /secret-value-/);
    return result;
  };
  await run('providers', 'add', 'first', 'openai', base, 'TEST_KEY_A');
  await run('models', 'add', 'first-model', 'first', 'one', '100000', 'image_in');
  await run('models', 'default', 'first-model');
  await run('providers', 'add', 'second', 'openai', base, 'TEST_KEY_B');
  await run('models', 'add', 'second-model', 'second', 'two', '100000', 'thinking');
  await run('models', 'secondary', 'second-model');
  await run('models', 'add', 'fallback-model', 'second', 'three');
  await run('permission-default', 'manual');
  const providers = await run('providers', 'list');
  assert.match(providers.stdout, /first\s+openai/); assert.match(providers.stdout, /second\s+openai/);
  const models = await run('models', 'list');
  assert.match(models.stdout, /first-model\s+first\s+one\s+default/);
  assert.match(models.stdout, /second-model\s+second\s+two/);
  const config = await readFile(join(f.home, 'config.toml'), 'utf8');
  assert.match(config, /first-model/); assert.match(config, /second-model/);
  assert.equal(parse(config).models['fallback-model'].max_context_size, 300000);
  assert.doesNotMatch(config, /secret-value-/);
  await run('doctor');
  const duplicate = await f.run(['providers', 'add', 'first', 'openai', base, 'TEST_KEY_A']);
  assert.equal(duplicate.code, 1); assert.match(duplicate.stderr, /already exists/);
});

test('saving configuration keeps credentials private after an atomic rewrite', { timeout: 20000, skip: process.platform === 'win32' }, async t => {
  const f = await fixture(); t.after(f.cleanup);
  const path = join(f.home, 'config.toml');
  const first = await f.run(['permission-default', 'manual']);
  assert.equal(first.code, 0, first.stderr);
  await chmod(path, 0o600);
  const second = await f.run(['providers', 'add', 'fixture', 'openai', f.env.CODERAI_MODEL_BASE_URL, 'TEST_KEY']);
  assert.equal(second.code, 0, second.stderr);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
});

test('provider and model updates preserve aliases and defaults', { timeout: 30000 }, async t => {
  const f = await fixture(); t.after(f.cleanup);
  for (const key of Object.keys(f.env)) if (key.startsWith('CODERAI_MODEL_')) delete f.env[key];
  for (const args of [
    ['providers', 'add', 'example', 'openai', 'https://example.test/v1', 'OLD_KEY'],
    ['models', 'add', 'coding', 'example', 'old-model', '100000', 'image_in'],
    ['models', 'default', 'coding'],
    ['providers', 'update', 'example', 'openai', 'https://new.example.test/v1', 'NEW_KEY'],
    ['models', 'update', 'coding', 'example', 'new-model', '200000'],
  ]) { const result = await f.run(args); assert.equal(result.code, 0, result.stderr); }
  const config = await readFile(join(f.home, 'config.toml'), 'utf8');
  assert.match(config, /NEW_KEY/); assert.doesNotMatch(config, /OLD_KEY/);
  assert.match(config, /new-model/); assert.match(config, /image_in/);
  assert.match(config, /default_model = "coding"/);
});

test('cloud provider commands accept optional endpoints and ambient credentials', { timeout: 30000 }, async t => {
  const f = await fixture(); t.after(f.cleanup);
  for (const key of Object.keys(f.env)) if (key.startsWith('CODERAI_MODEL_')) delete f.env[key];
  const run = async (...args) => {
    const result = await f.run(args);
    assert.equal(result.code, 0, result.stderr);
    return result.stdout;
  };
  assert.match(await run('providers', 'add', 'bedrock', 'bedrock', '--region', 'us-west-2'), /AWS default credential chain/);
  await run('models', 'add', 'amazon', 'bedrock', 'anthropic.claude-sonnet-4-5-20250929-v1:0', '100000');
  await run('models', 'default', 'amazon');
  await run('doctor');
  await run('providers', 'update', 'bedrock', 'bedrock', '--profile', 'developer');
  assert.match(await run('providers', 'add', 'vertex', 'vertexai', '--project', 'example-project', '--location', 'global'), /Application Default Credentials/);
  await run('models', 'add', 'gemini', 'vertex', 'gemini-2.5-flash', '100000');
  await run('models', 'default', 'gemini');
  await run('doctor');
  const invalid = await f.run(['providers', 'update', 'bedrock', 'bedrock', '--base-url', 'file:///tmp/provider']);
  assert.equal(invalid.code, 1);
  assert.match(invalid.stderr, /HTTP/);
  const invalidKey = await f.run(['providers', 'update', 'vertex', 'vertexai', '--key-env', 'bad-key']);
  assert.equal(invalidKey.code, 1);
  assert.match(invalidKey.stderr, /environment variable name is invalid/);
  const config = await readFile(join(f.home, 'config.toml'), 'utf8');
  assert.match(config, /AWS_REGION = "us-west-2"/);
  assert.match(config, /AWS_PROFILE = "developer"/);
  assert.match(config, /project = "example-project"/);
  assert.match(config, /location = "global"/);
  assert.doesNotMatch(config, /api_key_env = "[^"]+/);
  assert.equal(f.requests.length, 0);
});

test('models.dev catalog lists and imports through a local HTTP fixture without sending credentials', { timeout: 30000 }, async t => {
  const { createServer } = await import('node:http');
  const { writeFile } = await import('node:fs/promises');
  const f = await fixture(); t.after(f.cleanup);
  const requests = [];
  const catalog = {
    example: {
      id: 'example', name: 'Example Catalog Provider', type: 'openai', api: f.env.CODERAI_MODEL_BASE_URL,
      env: ['CATALOG_SUGGESTED_KEY'],
      models: {
        'test-model': { id: 'test-model', name: 'Catalog Test', limit: { context: 64000, output: 4096 } },
        'z-output-only': { id: 'z-output-only', name: 'Output Only', limit: { output: 4096 } },
      },
    },
  };
  const registry = createServer((req, res) => {
    requests.push({ url: req.url, authorization: req.headers.authorization });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(catalog));
  });
  await new Promise(resolve => registry.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { registry.close(resolve); registry.closeAllConnections(); }));
  const preload = join(f.cwd, 'local-catalog.mjs');
  await writeFile(preload, `
    const original = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      if (String(input) !== 'https://models.dev/api.json') throw new Error('Unexpected network request in catalog fixture');
      return original('http://127.0.0.1:${registry.address().port}/api.json', init);
    };
  `);
  f.env.BUN_OPTIONS = '--preload=./local-catalog.mjs';
  f.env.CATALOG_SUGGESTED_KEY = 'must-not-be-copied';
  f.env.TEST_INFERENCE_KEY = 'test-inference-only';
  const run = async (...args) => {
    const result = await f.run(['providers', 'catalog', ...args]);
    assert.equal(result.code, 0, result.stderr);
    return result.stdout;
  };
  assert.match(await run('list'), /example\s+Example Catalog Provider\s+2 models/);
  const detail = await run('list', 'example');
  assert.match(detail, /CATALOG_SUGGESTED_KEY/);
  assert.match(detail, /test-model\s+Catalog Test\s+64000 context tokens/);
  assert.match(detail, /z-output-only\s+Output Only\s+300000 context tokens/);

  const configPath = join(f.home, 'config.toml');
  await run('add', 'example');
  let config = parse(await readFile(configPath, 'utf8'));
  assert.equal(config.providers.example.api_key, undefined);
  assert.equal(config.providers.example.api_key_env, undefined);
  assert.equal(config.providers.example.source, undefined);
  assert.equal(config.models['example/test-model'].max_context_size, 64000);
  assert.equal(config.models['example/z-output-only'].max_context_size, 300000);
  assert.equal(config.default_model, 'example/test-model');
  const conflict = await f.run(['providers', 'catalog', 'add', 'example']);
  assert.equal(conflict.code, 1);
  assert.match(conflict.stderr, /already exists/);

  const removed = await f.run(['providers', 'remove', 'example']); assert.equal(removed.code, 0, removed.stderr);
  await run('add', 'example', '--key-env', 'TEST_INFERENCE_KEY');
  const contents = await readFile(configPath, 'utf8');
  config = parse(contents);
  assert.equal(config.providers.example.api_key_env, 'TEST_INFERENCE_KEY');
  assert.doesNotMatch(contents, /must-not-be-copied|test-inference-only/);
  assert.deepEqual(requests, Array.from({ length: 5 }, () => ({ url: '/api.json', authorization: undefined })));
  assert.equal(f.requests.length, 0);
});
