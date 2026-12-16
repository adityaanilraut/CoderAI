// Test-only preload for a built CLI child. No endpoint overrides exist in production.
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const home = process.env.CODERAI_HOME;
const record = action => appendFileSync(join(home, 'requests'), action + '\n');
const scenario = process.env.TEST_SHARING;
const issuer = 'https://auth.openai.com';
const resource = 'https://api.openai.com/v1';
const realFetch = globalThis.fetch;
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
let auth;

if (process.platform === 'darwin') {
  const path = join(home, 'mock-keychain');
  Object.defineProperty(Bun, 'secrets', { value: {
    async get() { return existsSync(path) ? readFileSync(path, 'utf8') : null; },
    async set({ value }) { writeFileSync(path, value); },
  } });
}

// Simulate the browser using the real one-time loopback callback.
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = function (chunk, ...args) {
  const link = String(chunk).trim();
  if (link.startsWith(issuer + '/authorize?')) {
    auth = new URL(link).searchParams;
    void (async () => {
      assert.equal(auth.get('resource'), resource);
      assert.equal(auth.get('code_challenge_method'), 'S256');
      assert.match(auth.get('scope'), /chatgpt\.tokens\.use\.direct/);
      assert.equal(auth.get('client_id'), 'dynamic_agent_client');
      const url = new URL(auth.get('redirect_uri'));
      assert.equal(url.hostname, '127.0.0.1');
      url.search = new URLSearchParams({ state: 'wrong', code: 'one-time-code', client_id: 'fixture_id' });
      assert.equal((await realFetch(url)).status, 400);
      url.searchParams.set('state', auth.get('state'));
      assert.equal((await realFetch(url)).status, 200);
    })().catch(e => { console.error(e); process.exit(1); });
  }
  return write(chunk, ...args);
};

globalThis.fetch = async (url, init) => {
  assert.equal(init.redirect, 'error');
  record(url);
  const json = value => Response.json(value);
  if (url === issuer + '/.well-known/openid-configuration') return json({
    issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token',
    jwks_uri: scenario === 'unsafe' ? 'https://example.invalid/keys' : issuer + '/keys', revocation_endpoint: issuer + '/revoke',
  });
  if (url === issuer + '/keys') return json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'test' }] });
  if (url === issuer + '/revoke') {
    assert.match(init.body.get('token'), /^fixture-refresh/);
    return json({});
  }
  if (url === issuer + '/token') {
    const form = init.body;
    assert.equal(form.get('resource'), resource);
    assert.equal(form.get('client_id'), 'fixture_id');
    const scope = scenario === 'identity' ? 'openid' : 'openid chatgpt.tokens.use.direct offline_access';
    if (form.get('grant_type') === 'refresh_token') {
      record('refresh');
      assert.match(form.get('refresh_token'), /^fixture-refresh/);
      return json({ scope, token_type: 'Bearer', access_token: 'fixture-new', refresh_token: 'fixture-refresh-2', expires_in: 3600 });
    }
    assert.equal(form.get('code'), 'one-time-code');
    assert.equal(form.get('redirect_uri'), auth.get('redirect_uri'));
    assert.equal(createHash('sha256').update(form.get('code_verifier')).digest('base64url'), auth.get('code_challenge'));
    const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: issuer, sub: 'subject', aud: 'fixture_id', exp: now + 3600, iat: now, nonce: scenario === 'nonce' ? 'invalid' : auth.get('nonce') };
    const jwt = encode({ alg: 'RS256', kid: 'test' }) + '.' + encode(claims);
    const signed = scenario === 'signature' ? jwt + '-modified' : jwt;
    const id_token = jwt + '.' + sign('RSA-SHA256', Buffer.from(signed), privateKey).toString('base64url');
    return json({ scope, id_token, token_type: 'Bearer', access_token: 'fixture-access', refresh_token: 'fixture-refresh', expires_in: 3600 });
  }
  const headers = new Headers(init.headers);
  assert.equal(headers.get('openai-organization'), null);
  assert.equal(headers.get('openai-project'), null);
  assert.match(headers.get('authorization'), /^Bearer fixture-(access|new)$/);
  if (url === resource + '/models') {
    if (scenario === 'rotate' && headers.get('authorization') !== 'Bearer fixture-new') return new Response(null, { status: 401 });
    return json({ models: [
      { slug: 'hidden', visibility: 'hide' },
      { slug: 'gpt-new', display_name: 'New', visibility: 'list', input_modalities: ['text', 'image'], context_window: 128000 },
      { slug: 'gpt-other', visibility: 'list' },
    ] });
  }
  assert.equal(url, resource + '/responses');
  const request = JSON.parse(init.body);
  assert.equal(request.model, 'gpt-new');
  assert.equal(request.stream, true);
  assert.equal(request.store, false);
  assert.equal(request.max_output_tokens, undefined);
  if (scenario === 'limit') return new Response('private response', { status: 429 });
  const events = [];
  const add = (type, fields) => events.push('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n');
  const output = [];
  const history = request.input;
  const reply = history.find(m => m.type === 'function_call_output');
  if (!reply && JSON.stringify(history).includes('Echo the fixture')) {
    const name = 'mcp__mac-control__echo';
    assert.ok(request.tools.some(tool => tool.name === name));
    const item = { type: 'function_call', name, id: 'fc_1', call_id: 'call_1', arguments: '{"text":"direct"}' };
    add('response.output_item.added', { item: { ...item, arguments: '' }, output_index: 0 });
    add('response.output_item.done', { item, output_index: 0 });
    output.push(item);
  } else {
    if (reply) {
      assert.equal(reply.call_id, 'call_1');
      assert.match(JSON.stringify(reply), /MCP_REPLY_direct/);
      assert.ok(history.some(m => m.name === 'mcp__mac-control__echo'));
    }
    const text = reply ? 'Saw MCP output' : 'Hello ChatGPT';
    add('response.output_text.delta', { delta: text });
    output.push({ type: 'message', content: [{ type: 'output_text', text }] });
  }
  if (scenario !== 'truncated') add('response.completed', { response: { id: 'resp_1', status: 'completed', output } });
  return new Response(events.join(''), { headers: { 'content-type': 'text/event-stream' } });
};
