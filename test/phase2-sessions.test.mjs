import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { build } from 'esbuild';
import { engineBundlePlugins } from '../scripts/bundle-options.mjs';
import { fixture, cli, testRuntime } from './fixture.mjs';

const dir = await mkdtemp(resolve('node_modules/.phase2-'));
const entry = join(dir, 'sessions.mjs');
await build({
  stdin: { resolveDir: process.cwd(), contents: `
    export * from './packages/node-sdk/src/v2/resume-replay.ts';
  ` },
  outfile: entry, bundle: true, platform: 'node', format: 'esm', target: 'node24',
  tsconfigRaw: { compilerOptions: { experimentalDecorators: true } },
  plugins: engineBundlePlugins(),
});
const api = await import(entry);
after(() => rm(dir, { recursive: true, force: true }));
const lines = rows => rows.map(row => JSON.stringify(row)).join('\n') + '\n';

test('replay counts user turns across full and limited scans of session history', async t => {
  const f = await fixture(); t.after(f.cleanup);
  const wire = join(f.root, 'wire.jsonl');
  const user = { kind: 'user' };
  const prompt = origin => ({ type: 'turn.prompt', time: 10, origin });
  const userMessage = {
    type: 'context.append_message', time: 20,
    message: { role: 'user', origin: user, content: [{ type: 'text', text: 'hello' }] },
  };
  const history = lines([
    prompt(user), userMessage,
    prompt({ kind: 'shell_command', phase: 'input' }),
    prompt({ kind: 'shell_command', phase: 'result' }),
    prompt({ kind: 'plugin_command', trigger: 'user-slash' }),
    prompt({ kind: 'skill_activation', trigger: 'model' }),
    prompt({ kind: 'retry' }),
  ]);
  for (const [contents, expected] of [
    ['', 0],
    [history, 3],
    [lines([userMessage, prompt(user)]), undefined],
    [lines([prompt({ kind: 'unknown' })]), undefined],
    [history + '{"type":', undefined],
  ]) {
    await writeFile(wire, contents);
    for (const limit of [undefined, 0, 1]) {
      assert.equal((await api.foldAgentWireReplay(wire, limit)).userTurnCount, expected);
    }
  }
});

const terminal = (f, actions, args = []) => new Promise((done, reject) => {
  const child = spawn('python3', [resolve('test/terminal.py')], { stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '', err = ''; child.stdout.on('data', c => out += c); child.stderr.on('data', c => err += c);
  child.stdin.end(JSON.stringify({ cwd: f.cwd, node: testRuntime, cli, env: { ...f.env, TERM: 'xterm-256color' }, actions, args }));
  child.on('error', reject); child.on('close', code => code === 0 ? done(JSON.parse(out)) : reject(new Error(err + out)));
});

test('real PTY: interactive --attach is staged for the first prompt', { timeout: 30000 }, async t => {
  const f = await fixture(); t.after(f.cleanup); f.env.CODERAI_MODEL_CAPABILITIES = 'image_in';
  await writeFile(join(f.cwd, 'image.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aM1sAAAAASUVORK5CYII=', 'base64'));
  const result = await terminal(f, [
    { wait: 'Trust ', send: 'yes\r' }, { wait: 'Idle', send: '/attach list\r' },
    { wait: 'Attachments for the next prompt:', send: 'Explain this image\r' },
    { wait: 'Hello from the deterministic provider.', send: '/attach list\r' },
    { wait: 'No attachments staged.', send: '/quit\r' },
  ], ['--attach', 'image.png']);
  assert.equal(result.code, 0, result.output); assert.ok(result.terminalRestored);
  const turnRequests = f.requests.filter(r => !JSON.stringify(r.messages?.[0]).includes('concise, descriptive title'));
  assert.match(JSON.stringify(turnRequests.at(-1).messages), /data:image\/png;base64,/);
});
