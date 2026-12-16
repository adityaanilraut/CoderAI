import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { cli, fixture, installEchoMcp, testRuntime } from './fixture.mjs';

// Exercise the built CLI across the actual stdio boundary without credentials,
// browser interaction, or any connection to OpenAI.
async function withCodex(t) {
  const f = await fixture();
  t.after(f.cleanup);
  for (const name of Object.keys(f.env)) if (name.startsWith('CODERAI_MODEL_')) delete f.env[name];
  f.env.PATH = f.root + ':' + f.env.PATH;
  f.env.OPENAI_API_KEY = 'never-forward';
  const dir = join(f.home, 'codex');
  await mkdir(dir);
  await writeFile(join(f.root, 'codex'), `#!/usr/bin/env node
const fs = require('node:fs');
const home = process.env.CODEX_HOME;
if (process.env.OPENAI_API_KEY || process.argv[2] !== 'app-server') process.exit(2);
let history = [], tools = [];
const send = message => console.log(JSON.stringify(message));
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { method, id, params } = JSON.parse(line);
  if (id === undefined) return;
  fs.appendFileSync(home + '/calls', method + '\\n');
  const reply = result => send({ id, result });
  const event = (method, params) => send({ method, params });
  switch (method) {
    case 'initialize': return reply({});
    case 'account/read': return reply({ account: fs.existsSync(home + '/signed') ? { type: 'chatgpt', planType: 'plus' } : { type: 'apiKey' } });
    case 'account/logout': fs.unlinkSync(home + '/signed'); return reply({});
    case 'account/login/start':
      reply(params.type === 'chatgpt' ? { type: 'chatgpt', loginId: '1', authUrl: 'https://auth.openai.com/authorize' }
        : { type: params.type, loginId: '1', verificationUrl: 'https://auth.openai.com/device', userCode: 'EXAMPLE' });
      fs.writeFileSync(home + '/signed', 'yes');
      return event('account/login/completed', { loginId: '1', success: true });
    case 'model/list': return reply(params.cursor
      ? { data: [{ model: 'gpt-new', inputModalities: ['text', 'image'], supportedReasoningEfforts: [{}], isDefault: true }] }
      : { data: [{ model: 'hidden', hidden: true }, { model: 'gpt-other' }], nextCursor: 'two' });
    case 'thread/start':
      if (!params.ephemeral || params.sandbox !== 'read-only' || params.environments.length) process.exit(3);
      tools = params.dynamicTools;
      if (tools.some(t => t.name.startsWith('mcp__')) || fs.existsSync(home + '/reserved')) {
        return send({ id, error: { code: -32600, message: 'dynamic tool name is reserved: private-test-value' } });
      }
      return reply({ thread: { id: 'th' }, modelProvider: params.modelProvider, model: params.model });
    case 'thread/inject_items': history = params.items; return reply({});
    case 'turn/start': {
      const ids = { threadId: 'th', turnId: 'turn' };
      reply({ turn: { id: 'turn' } });
      if (JSON.stringify(params.input).includes('Read the fixture') && tools.some(tool => tool.name === 'Read')) {
        return send({ method: 'item/tool/call', id: 99, params: { ...ids, tool: 'Read', arguments: { path: 'input.txt' }, callId: 'call_1' } });
      }
      const echo = tools.find(t => t.name === 'ext__mac-control__echo');
      if (echo && JSON.stringify(params.input).includes('Echo the fixture') && !history.length) {
        return send({ method: 'item/tool/call', id: 99, params: { ...ids, tool: echo.name, arguments: { text: 'roundtrip' }, callId: 'call_echo' } });
      }
      const replayedEcho = echo && history.some(item => item.type === 'function_call' && item.name === echo.name && item.call_id === 'call_echo')
        && history.some(item => item.type === 'function_call_output' && item.call_id === 'call_echo' && JSON.stringify(item).includes('MCP_REPLY_roundtrip'));
      const text = replayedEcho ? 'Saw MCP output' : history.some(item => item.type === 'function_call_output' && JSON.stringify(item).includes('hello fixture')) ? 'Saw tool output' : 'Hello ChatGPT';
      event('item/agentMessage/delta', { ...ids, itemId: 'msg', delta: text });
      event('item/completed', { ...ids, item: { type: 'agentMessage', id: 'msg', text } });
      return event('turn/completed', { threadId: 'th', turn: { id: 'turn', status: 'completed' } });
    }
    default: process.exit(1);
  }
});
`, { mode: 0o755 });
  return { ...f, dir };
}

const options = { timeout: 50000, skip: process.platform === 'win32' };
async function runWizard(f, actions) {
  const child = spawn('python3', [resolve('test/terminal.py')], { stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '', err = '';
  child.stdout.on('data', c => out += c);
  child.stderr.on('data', c => err += c);
  child.stdin.end(JSON.stringify({ cwd: f.cwd, node: testRuntime, cli, env: { ...f.env, TERM: 'xterm-256color' }, args: ['--setup'], actions }));
  const code = await new Promise(resolve => child.on('close', resolve));
  assert.equal(code, 0, err + out);
  const result = JSON.parse(out);
  assert.equal(result.code, 0, result.output);
  assert.ok(result.terminalRestored);
  return result.output;
}

test('ChatGPT setup, paginated discovery, streaming and CoderAI tool handoff', options, async t => {
  const f = await withCodex(t);
  await runWizard(f, [
    { wait: 'Ctrl+C exit', send: '4\r' },
    { wait: 'Use a device code', send: '2\r' },
    { wait: 'Available models · chatgpt', send: '\r' },
    { wait: 'Save and use as default', send: '\r' },
    { wait: 'Default model: gpt-new', send: '\x1b' },
  ]);
  const config = await readFile(join(f.home, 'config.toml'), 'utf8');
  assert.match(config, /type = "chatgpt"/);
  assert.match(config, /image_in/);
  assert.doesNotMatch(config, /api_key|never-forward|EXAMPLE|hidden|gpt-other/);
  const models = await f.run(['models', 'list']);
  assert.match(models.stdout, /available\s+chatgpt\s+gpt-other/);
  assert.doesNotMatch(models.stdout, /hidden/);
  const answer = await f.run(['--trust', '-p', 'Read the fixture']);
  assert.equal(answer.code, 0, answer.stderr);
  assert.equal(answer.stdout.trim(), 'Saw tool output');
  assert.match(await readFile(join(f.dir, 'calls'), 'utf8'), /thread\/inject_items/);
});

test('ChatGPT never silently falls back to API billing', options, async t => {
  const f = await withCodex(t);
  await writeFile(join(f.home, 'config.toml'), `
default_model = "test"
[providers.account]
type = "chatgpt"
[models.test]
provider = "account"
model = "gpt-new"
max_context_size = 64000
`);
  const answer = await f.run(['--trust', '-p', 'Hello']);
  assert.notEqual(answer.code, 0);
  assert.match(answer.stderr, /Sign in to ChatGPT/);
  assert.doesNotMatch(await readFile(join(f.dir, 'calls'), 'utf8'), /turn\/start|thread\/start/);
});

test('browser sign-in and explicit sign-out keep the saved alias separate from credentials', options, async t => {
  const f = await withCodex(t);
  const output = await runWizard(f, [
    { wait: 'Ctrl+C exit', send: '4\r' },
    { wait: 'Use a device code', send: '1\r' },
    { wait: 'Available models · chatgpt', send: '\r' },
    { wait: 'Save and use as default', send: '\r' },
    { wait: 'Default model: gpt-new', send: '5\r' },
    { wait: 'Manage providers', send: '1\r' },
    { wait: 'Sign out of ChatGPT', send: '3\r' },
    { wait: 'Stay signed in', send: '2\r' },
    { wait: 'Signed out.', send: '\x1b' },
  ]);
  assert.match(output, /https:\/\/auth.openai.com\/authorize/);
  assert.match(await readFile(join(f.dir, 'calls'), 'utf8'), /account\/logout/);
  const config = await readFile(join(f.home, 'config.toml'), 'utf8');
  assert.match(config, /default_model = "gpt-new"/);
  assert.doesNotMatch(config, /authorize|EXAMPLE|never-forward/);
});

test('ChatGPT translates reserved MCP names for registration, dispatch and replay', options, async t => {
  const f = await withCodex(t);
  await installEchoMcp(f, 'mac-control');
  await writeFile(join(f.dir, 'signed'), 'yes');
  await writeFile(join(f.home, 'config.toml'), `
default_model = "gpt-6-luna-2"
[providers.chatgpt]
type = "chatgpt"
[models.gpt-6-luna-2]
provider = "chatgpt"
model = "gpt-6-luna"
max_context_size = 64000
`);
  const answer = await f.run(['--trust', '--yolo', '-p', 'Echo the fixture', '--json']);
  assert.equal(answer.code, 0, answer.stderr);
  assert.match(answer.stdout, /mcp__mac-control__echo/);
  assert.match(answer.stdout, /Saw MCP output/);
  assert.doesNotMatch(answer.stdout, /ext__mac-control__echo/);

  await writeFile(join(f.dir, 'reserved'), 'yes');
  const rejected = await f.run(['--trust', '-p', 'hi', '--json']);
  assert.notEqual(rejected.code, 0);
  assert.match(rejected.stdout + rejected.stderr, /reserved tool name/);
  assert.doesNotMatch(rejected.stdout + rejected.stderr, /private-test-value/);
});
