import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { cli, fixture, installEchoMcp, testRuntime } from './fixture.mjs';

const options = { timeout: 90000, skip: process.platform === 'win32' };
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

async function direct(t, scenario = '') {
  const f = await fixture();
  t.after(f.cleanup);
  for (const key of Object.keys(f.env)) if (key.startsWith('CODERAI_MODEL_')) delete f.env[key];
  const preload = resolve('test/chatgpt-preload.mjs');
  Object.assign(f.env, {
    BUN_OPTIONS: '--preload=' + preload, TEST_SHARING: scenario,
    OPENAI_API_KEY: 'never-forward', OPENAI_BASE_URL: 'https://invalid.invalid',
    OPENAI_ORG_ID: 'wrong-organization', OPENAI_PROJECT_ID: 'wrong-project',
  });
  return f;
}

const login = [
  { wait: 'Ctrl+C exit', send: '4\r' },
  { wait: 'Continue in a browser', send: '1\r' },
];
const choose = [
  { wait: 'Available models · chatgpt', send: '\r' },
  { wait: 'Save and use as default', send: '1\r' },
  { wait: 'Default model: gpt-new', send: '\x1b' },
];

test('direct ChatGPT sign-in, live discovery, token rotation, MCP calls and sign-out', options, async t => {
  const f = await direct(t);
  const output = await runWizard(f, [...login, ...choose]);
  assert.doesNotMatch(output, /fixture-access|fixture-refresh|never-forward|one-time-code/);
  const config = await readFile(join(f.home, 'config.toml'), 'utf8');
  assert.match(config, /type = "chatgpt"/);
  assert.match(config, /image_in/);
  assert.match(config, /128000/);
  const path = join(f.home, 'credentials', 'chatgpt', 'connection');
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  if (process.platform === 'darwin') assert.doesNotMatch(await readFile(path, 'utf8'), /fixture-access|fixture-refresh/);
  assert.doesNotMatch(config, /api_key|never-forward|fixture-|hidden|gpt-other/);
  f.env.TEST_SHARING = 'rotate';
  const listed = await f.run(['models', 'list']);
  assert.match(listed.stdout, /available\s+chatgpt\s+gpt-other/);
  assert.doesNotMatch(listed.stdout, /hidden/);
  assert.match(await readFile(join(f.home, 'requests'), 'utf8'), /refresh/);
  await installEchoMcp(f, 'mac-control');
  const answer = await f.run(['--trust', '--yolo', '-p', 'Echo the fixture', '--json']);
  assert.equal(answer.code, 0, answer.stderr + answer.stdout);
  assert.match(answer.stdout, /mcp__mac-control__echo/);
  assert.match(answer.stdout, /Saw MCP output/);
  assert.doesNotMatch(answer.stdout, /fixture-new|fixture-refresh|never-forward/);
  await runWizard(f, [
    { wait: 'Ctrl+C exit', send: '5\r' },
    { wait: 'Manage providers', send: '1\r' },
    { wait: 'Sign out of ChatGPT', send: '3\r' },
    { wait: 'Stay signed in', send: '2\r' },
    { wait: 'Signed out.', send: '\x1b' },
  ]);
  assert.match(await readFile(join(f.home, 'requests'), 'utf8'), /\/revoke/);
  assert.equal(await readFile(join(f.home, 'config.toml'), 'utf8'), config);
  const signedOut = await f.run(['--trust', '-p', 'Hi']);
  assert.notEqual(signedOut.code, 0);
  assert.match(signedOut.stderr, /Sign in with ChatGPT/);
});

test('ChatGPT rejects untrusted discovery URLs, identity-only grants and invalid ID tokens', options, async t => {
  for (const [scenario, message] of [
    ['unsafe', 'Could not verify OpenAI sign-in endpoints'],
    ['identity', 'plan sharing was not granted'],
    ['nonce', 'Could not verify the ChatGPT account'],
    ['signature', 'Could not verify the ChatGPT account'],
  ]) {
    const f = await direct(t, scenario);
    const output = await runWizard(f, [...login, { wait: message, send: '\x1b' }]);
    assert.doesNotMatch(output, /fixture-access|fixture-refresh|one-time-code/);
    assert.doesNotMatch(await readFile(join(f.home, 'requests'), 'utf8'), /api.openai.com/);
  }
});

test('existing aliases require direct consent, keep their model ID and never use an API key fallback', options, async t => {
  const f = await direct(t);
  await mkdir(join(f.home, 'codex'));
  await writeFile(join(f.home, 'codex', 'auth.json'), 'legacy');
  await writeFile(join(f.home, 'config.toml'), [
    'default_model = "gpt-new-2"', '[providers.chatgpt]', 'type = "chatgpt"',
    '[models.gpt-new-2]', 'provider = "chatgpt"', 'model = "gpt-new"', 'max_context_size = 64000',
  ].join('\n'));
  const offline = await f.run(['--trust', '-p', 'Hi']);
  assert.notEqual(offline.code, 0);
  assert.match(offline.stderr, /Sign in with ChatGPT/);
  await runWizard(f, [
    ...login,
    { wait: 'Available models · chatgpt', send: '1\r' },
    { wait: 'Already configured', send: '1\r' },
    { wait: 'Setup · Manage connections', send: '\x1b' },
  ]);
  assert.equal(await readFile(join(f.home, 'codex', 'auth.json'), 'utf8'), 'legacy');
  const answer = await f.run(['--trust', '-p', 'hi']);
  assert.equal(answer.stdout.trim(), 'Hello ChatGPT', answer.stderr);
  for (const [scenario, message] of [['limit', /usage or rate limit/], ['truncated', /stream ended/]]) {
    f.env.TEST_SHARING = scenario;
    const error = await f.run(['--trust', '-p', 'hi', '--json']);
    assert.notEqual(error.code, 0);
    assert.match(error.stdout + error.stderr, message);
    assert.doesNotMatch(error.stdout + error.stderr, /private response|fixture-access|never-forward/);
  }
});
