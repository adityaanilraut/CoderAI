import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, symlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { build } from 'esbuild';
import { engineBundlePlugins } from '../scripts/bundle-options.mjs';
import { spawn } from 'node:child_process';
import { fixture, cli, testRuntime } from './fixture.mjs';
import { CompletionProvider } from '../apps/coderai/src/tui/completion.ts';
import { QuestionDialog } from '../apps/coderai/src/tui/questions.ts';
import { ChoiceDialog } from '../apps/coderai/src/tui/dialogs.ts';
import { inlineSkillActivations } from '../apps/coderai/src/inline-skills.ts';
import { visibleWidth, stripTerminalSequences } from '../packages/pi-tui/src/utils.ts';
const dir = await mkdtemp(resolve('node_modules/.phase56-'));
const entry = join(dir, 'features.mjs');
await build({
  stdin: { resolveDir: process.cwd(), contents: `
    export * from './packages/node-sdk/src/index.ts';
    export * from './apps/coderai/src/runtime.ts';
    export * from './apps/coderai/src/tui/commands.ts';
  ` },
  outfile: entry, bundle: true, platform: 'node', format: 'esm', target: 'node24',
  tsconfigRaw: { compilerOptions: { experimentalDecorators: true } },
  plugins: engineBundlePlugins(),
});
const api = await import(entry);
after(() => rm(dir, { recursive: true, force: true }));

const plain = (component, width = 80) => component.render(width).map(stripTerminalSequences).join('\n');
async function runtimeFixture(t) {
  const f = await fixture(); t.after(f.cleanup);
  const runtime = new api.Runtime({ home: f.home, cwd: f.cwd, trust: true, interactive: true }); t.after(() => runtime.close());
  await runtime.harness.setConfig({ providers: { local: { type: 'openai', baseUrl: f.env.CODERAI_MODEL_BASE_URL, apiKey: 'test' } }, models: { local: { provider: 'local', model: 'fixture-model', maxContextSize: 131072 } }, defaultModel: 'local', watch: { enabled: false }, database: { search: false } });
  await runtime.trust(async () => true); const session = await runtime.open();
  return { f, runtime, session, run: prompt => runtime.run(prompt, () => {}, () => ({ decision: 'approved' })) };
}

test('engine snapshots and SDK diffs survive reload, and multi-prompt undo restores the earliest version of every file', async t => {
  const { f, session, runtime, run } = await runtimeFixture(t);
  assert.equal(await run('SCENARIO phase5-write'), 'completed');
  const first = await session.turnChanges();
  assert.equal(first.recorded, true); assert.deepEqual(first.changes.map(c => [c.path, c.status]), [['created.txt', 'added'], ['input.txt', 'modified']]);
  const diff = await session.turnFileDiff(first.turnId, 'input.txt'); assert.equal(diff.before, 'hello fixture\n'); assert.equal(diff.after, 'changed first\n');
  assert.equal(await run('SCENARIO phase5-edit'), 'completed');
  const second = await session.turnChanges(); assert.ok(second.turnId > first.turnId);
  await session.reloadSession();
  assert.deepEqual(await session.turnChanges(first.turnId), first);
  const notices = [], documents = [];
  await api.command(runtime, { message: text => notices.push(text), showDocument: async (title, body) => documents.push([title, body]) }, `/diff ${first.turnId}`);
  assert.match(documents[0][1], /--- input.txt\n\+\+\+ input.txt\n@@/); assert.match(documents[0][1], /hello fixture/);
  await writeFile(join(f.cwd, 'created.txt'), 'user edit after the turn\n');
  await session.undoHistory(2, { revertFiles: true });
  assert.equal(await readFile(join(f.cwd, 'input.txt'), 'utf8'), 'hello fixture\n');
  assert.equal(existsSync(join(f.cwd, 'created.txt')), false); assert.equal(existsSync(join(f.cwd, 'later.txt')), false);
  assert.equal((await session.getContext()).history.some(m => JSON.stringify(m.content).includes('SCENARIO phase5-')), false);
  await session.reloadSession(); assert.equal((await session.getContext()).history.some(m => JSON.stringify(m.content).includes('SCENARIO phase5-')), false);
});

test('prompt-only undo preserves files and deleted tracked files can be restored from durable pre-turn bytes', async t => {
  const { f, session, run } = await runtimeFixture(t);
  await run('SCENARIO phase5-delete');
  const changes = await session.turnChanges(); assert.equal(changes.changes[0].status, 'deleted');
  const diff = await session.turnFileDiff(changes.turnId, 'input.txt'); assert.equal(diff.before, 'hello fixture\n'); assert.equal(diff.after, undefined);
  await session.reloadSession(); await session.undoHistory(1, { revertFiles: true });
  assert.equal(await readFile(join(f.cwd, 'input.txt'), 'utf8'), 'hello fixture\n');
  assert.equal(await run('SCENARIO phase5-write'), 'completed');
  await session.undoHistory(1);
  assert.equal(await readFile(join(f.cwd, 'input.txt'), 'utf8'), 'changed first\n');

  const sessions = join(f.home, 'sessions');
  const journal = (await readdir(sessions, { recursive: true }))
    .find(path => path.endsWith(join('agents', 'main', 'wire.jsonl')));
  assert.ok(journal);
  const records = (await readFile(join(sessions, journal), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const turnId = records.findLast(record => record.type === 'turn.ended')?.turnId;
  const checkpoint = records.findLastIndex(record =>
    record.type === 'file_history.checkpoint' && record.phase === 'end' && record.turnId === turnId);
  const undo = records.findLastIndex(record => record.type === 'agent.switched');
  assert.ok(checkpoint >= 0 && checkpoint < undo, 'turn-ended checkpoint must precede the undo branch switch');
});

test('missing and oversize backups reject file rollback before withdrawing prompts or modifying other paths', async t => {
  const { f, session, run } = await runtimeFixture(t);
  await writeFile(join(f.cwd, 'input.txt'), 'large'.repeat(1024 * 1024 + 1));
  await run('SCENARIO phase5-write');
  await assert.rejects(session.undoHistory(1, { revertFiles: true }), /snapshot/);
  assert.equal(await readFile(join(f.cwd, 'created.txt'), 'utf8'), 'first\n');
  assert.ok((await session.getContext()).history.some(m => JSON.stringify(m.content).includes('SCENARIO phase5-write')));
  await session.undoHistory(1);
  await writeFile(join(f.cwd, 'input.txt'), 'hello fixture\n');
  await run('SCENARIO phase5-write');
  await session.turnChanges(); // drain checkpoint writes before inspecting blobs
  const blobs = (await readdir(f.home, { recursive: true })).filter(name => name.includes('file-history') && name.includes('@v') && !name.includes('.tmp.'));
  assert.ok(blobs.length);
  for (const path of blobs) if ((await readFile(join(f.home, path))).equals(Buffer.from('hello fixture\n'))) await rm(join(f.home, path));
  const changes = await session.turnChanges(); assert.equal(changes.recorded, false);
  await assert.rejects(session.undoHistory(1, { revertFiles: true }), /backup is missing/);
  assert.equal(await readFile(join(f.cwd, 'input.txt'), 'utf8'), 'changed first\n');
  assert.equal(await readFile(join(f.cwd, 'created.txt'), 'utf8'), 'first\n');
});

test('plugin CLI persists enablement, exposes information and MCP toggles, and skills list uses the workspace catalog without a model', { timeout: 30000 }, async t => {
  const f = await fixture(); t.after(f.cleanup);
  const plugin = join(f.root, 'plugin'); await mkdir(join(plugin, 'skills', 'review'), { recursive: true });
  await writeFile(join(plugin, 'coderai.plugin.json'), JSON.stringify({ name: 'phase5-plugin', version: '1.0.0', description: 'Plugin fixture', skills: ['./skills'], mcpServers: { demo: { command: 'not-started', enabled: false } } }));
  await writeFile(join(plugin, 'skills', 'review', 'SKILL.md'), '---\nname: review\ndescription: Review files\n---\nReview the input.\n');
  let result = await f.run(['plugins', 'install', plugin]); assert.equal(result.code, 0, result.stderr);
  result = await f.run(['plugins', 'info', 'phase5-plugin']); assert.equal(result.code, 0, result.stderr); assert.match(result.stdout, /demo/);
  result = await f.run(['plugins', 'disable', 'phase5-plugin']); assert.equal(result.code, 0, result.stderr);
  assert.match((await f.run(['plugins', 'list'])).stdout, /disabled/);
  assert.equal((await f.run(['plugins', 'enable', 'phase5-plugin'])).code, 0);
  assert.equal((await f.run(['plugins', 'mcp', 'enable', 'phase5-plugin', 'demo'])).code, 0);
  assert.equal((await f.run(['plugins', 'mcp', 'disable', 'phase5-plugin', 'demo'])).code, 0);
  // Skill discovery remains useful before configuring any provider.
  for (const key of Object.keys(f.env)) if (key.startsWith('CODERAI_MODEL')) delete f.env[key];
  result = await f.run(['--trust', 'skills', 'list']); assert.equal(result.code, 0, result.stderr); assert.match(result.stdout, /review/);
  assert.equal((await f.run(['plugins', 'remove', 'phase5-plugin'])).code, 0);
  assert.match((await f.run(['plugins', 'list'])).stdout, /No plugins/);
});

test('engine-backed mentions rank files and directories; inline skills preserve slash, suffix and activation order', async t => {
  const { f, runtime } = await runtimeFixture(t);
  await mkdir(join(f.cwd, 'nested folder')); await writeFile(join(f.cwd, 'nested folder', 'long-name.ts'), '');
  const calls = [];
  const provider = new CompletionProvider([{ name: 'skill:review', skillName: 'review' }, { name: 'mcp' }, { name: 'plugins' }, { name: 'add-dir' }], f.cwd, [], async (root, query) => { calls.push(query); return runtime.harness.suggestFiles(root, { query }); });
  const options = { signal: new AbortController().signal };
  const results = await provider.getSuggestions(['look @lgn'], 0, 9, options);
  assert.ok(results.items.some(item => item.label.includes('long-name.ts'))); assert.deepEqual(calls, ['lgn']);
  const dirs = await provider.getSuggestions(['@nested'], 0, 7, options); assert.ok(dirs.items.some(item => item.label.endsWith('/')));
  await writeFile(join(f.cwd, 'Case.ts'), '');
  await writeFile(join(f.cwd, 'case-long.ts'), '');
  const caseMatches = await provider.getSuggestions(['@case'], 0, 5, options);
  assert.deepEqual(caseMatches.items.slice(0, 2).map(item => item.label), ['case-long.ts', 'Case.ts']);
  const line = 'review /skill:rev and keep this'; const col = 'review /skill:rev'.length;
  const skills = await provider.getSuggestions([line], 0, col, options);
  assert.equal(skills.items[0].value, 'skill:review');
  assert.equal(provider.applyCompletion([line], 0, col, skills.items[0], skills.prefix).lines[0], 'review /skill:review  and keep this');
  const commands = await provider.getSuggestions(['/plugins '], 0, 9, options); assert.ok(commands.items.some(item => item.value === 'list'));
  const map = new Map([['review', 'review'], ['skill:check', 'check']]);
  assert.deepEqual(inlineSkillActivations('Please /skill:review /review /skill:check /tmp/file https://example.test', map), [{ name: 'review' }, { name: 'check' }]);
});

test('questions retain multi-selection, Other drafts, wrapped bodies and prior answers during back navigation', () => {
  let finished;
  const dialog = new QuestionDialog({ questions: [
    { header: 'First', question: 'Pick first?', body: 'Wrapped body with many words. '.repeat(10), options: [{ label: 'Alpha' }, { label: 'Beta' }], multiSelect: true, otherDescription: 'Describe your custom answer' },
    { question: 'Pick second?', options: [{ label: 'One' }, { label: 'Two' }] },
  ] }, () => 20, value => { finished = value; }, () => {});
  dialog.handleInput(' '); dialog.handleInput('\x1b[B'); dialog.handleInput(' '); // alpha + beta
  dialog.handleInput('\x1b[B'); dialog.handleInput(' '); // Other
  assert.match(plain(dialog), /Describe your custom answer/);
  dialog.handleInput('\x1b[B'); dialog.handleInput('\r'); // Done -> Other
  dialog.handleInput('draft'); dialog.handleInput('\x1b'); // back to choices without losing draft
  dialog.handleInput('\r'); assert.match(plain(dialog), /draft/);
  dialog.handleInput('\r'); // commit -> second
  dialog.handleInput('\x1b'); assert.match(plain(dialog), /\[x\] Alpha/); assert.match(plain(dialog), /\[x\] Beta/);
  dialog.handleInput('\r'); dialog.handleInput('\r'); // Done -> Other -> second
  dialog.handleInput('\x1b[B'); dialog.handleInput('\r'); // Two -> review
  assert.match(plain(dialog), /Alpha, Beta, draft/);
  dialog.handleInput('\r'); assert.equal(finished, 'answered');
  assert.deepEqual(dialog.answers, { 'Pick first?': 'Alpha, Beta, draft', 'Pick second?': 'Two' });
  for (const width of [0, 1, 12, 40]) assert.ok(dialog.render(width).every(line => visibleWidth(line) <= width));
});
async function mcpFixture(f, reply = 'MCP_REPLY_') {
  const server = join(f.root, `mcp-${reply}.cjs`);
  await writeFile(server, `require('node:readline').createInterface({input:process.stdin}).on('line', line => {
    const m = JSON.parse(line); if (m.id === undefined) return;
    const result = m.method === 'initialize' ? {protocolVersion:m.params.protocolVersion, capabilities:{tools:{}}, serverInfo:{name:'fixture',version:'1'}} :
      m.method === 'tools/list' ? {tools:[{name:'echo',description:'Echo',inputSchema:{type:'object',properties:{text:{type:'string'}},required:['text']}}]} :
      m.method === 'tools/call' ? {content:[{type:'text',text:${JSON.stringify(reply)}+m.params.arguments.text}]} : {};
    process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');
  });`);
  return { transport: 'stdio', command: process.execPath, args: [server] };
}

test('real MCP: live add, test, reconnect, ephemeral shadowing and reload keep tools and persistence coherent', { timeout: 35000 }, async t => {
  const { f, runtime, session, run } = await runtimeFixture(t);
  const config = await mcpFixture(f);
  const entry = await session.addMcpServer({ name: 'fixture', ...config }, { persist: true });
  assert.equal(entry.status, 'connected'); assert.equal(entry.toolCount, 1);
  assert.equal((await runtime.harness.testMcpServer('fixture', { cwd: f.cwd })).success, true);
  await session.reconnectMcpServer('fixture');
  assert.equal(await run('SCENARIO mcp'), 'completed'); assert.ok(f.requests.some(request => JSON.stringify(request.messages).includes('MCP_REPLY_mcp-test-value')));
  const overlayConfig = await mcpFixture(f, 'OVERLAY_');
  const overlay = await runtime.harness.createSession({ workDir: f.cwd, mcpServers: { fixture: overlayConfig } });
  const sibling = await runtime.harness.createSession({ workDir: f.cwd });
  t.after(() => sibling.close()); t.after(() => overlay.close());
  await overlay.getMcpStartupMetrics();
  assert.equal((await overlay.listMcpServers()).filter(s => s.name === 'fixture').length, 1);
  await overlay.reconnectMcpServer('fixture', { name: 'fixture', ...overlayConfig });
  await assert.rejects(overlay.reconnectMcpServer('fixture', { name: 'fixture', ...config, enabled: false }), /disabled/);
  assert.equal((await overlay.addMcpServer({ name: 'ephemeral-extra', ...config })).status, 'connected');
  assert.equal((await sibling.listMcpServers()).some(s => s.name === 'ephemeral-extra'), false);
  await overlay.reloadSession(); await overlay.getMcpStartupMetrics();
  assert.equal((await overlay.listMcpServers()).find(s => s.name === 'ephemeral-extra').status, 'connected');
  assert.equal((await overlay.listMcpServers()).filter(s => s.name === 'fixture').length, 1);
  await overlay.removeMcpServer('ephemeral-extra'); await overlay.reloadSession(); await overlay.getMcpStartupMetrics();
  assert.notEqual((await overlay.listMcpServers()).find(s => s.name === 'ephemeral-extra')?.status, 'connected');
  await session.removeMcpServer('fixture');
  assert.equal(await run('after removing MCP'), 'completed');
  assert.ok(!f.requests.at(-1).tools.some(tool => tool.function.name === 'mcp__fixture__echo'));
  await session.close(); runtime.session = overlay;
  assert.equal(await run('SCENARIO mcp'), 'completed'); assert.ok(f.requests.some(request => JSON.stringify(request.messages).includes('OVERLAY_mcp-test-value')));
  const saved = await readFile(join(f.home, 'mcp.json'), 'utf8'); assert.match(saved, /fixture/); assert.doesNotMatch(saved, /ephemeral-extra|OVERLAY/);
});

const terminal = (f, actions, options = {}) => new Promise((done, reject) => {
  const child = spawn('python3', [resolve('test/terminal.py')], { stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '', err = ''; child.stdout.on('data', c => out += c); child.stderr.on('data', c => err += c);
  child.stdin.end(JSON.stringify({ cwd: f.cwd, ...(process.env.CODERAI_TEST_BINARY ? { executable: resolve(process.env.CODERAI_TEST_BINARY) } : { node: testRuntime, cli }), env: { ...f.env, TERM: 'xterm-256color' }, actions, ...options }));
  child.on('error', reject); child.on('close', code => code === 0 ? done(JSON.parse(out)) : reject(new Error(err + out)));
});

test('real PTY: diff and rollback choices restore disk and context through the command path', { timeout: 40000 }, async t => {
  const f = await fixture(); t.after(f.cleanup);
  const result = await terminal(f, [
    { wait: 'Trust ', send: 'yes\r' }, { wait: 'Idle', send: 'SCENARIO phase5-write\r' },
    { wait: 'First file turn complete.', send: '/diff\r' },
    { wait: 'File changes', send: '\x1b' }, { wait: 'Idle', send: '/undo 1\r' },
    { wait: 'Withdraw prompts only', send: '\x1b[B\r' },
    { wait: 'tracked file changes reverted.', send: '\x03' },
    { wait: 'Draft cleared.', send: '/quit\r' },
  ], { args: ['--yolo'] });
  assert.equal(result.code, 0, result.output); assert.ok(result.terminalRestored);
  assert.equal(await readFile(join(f.cwd, 'input.txt'), 'utf8'), 'hello fixture\n'); assert.equal(existsSync(join(f.cwd, 'created.txt')), false);
});

test('real PTY: batched question back-navigation preserves prior answers and wrapped body text', { timeout: 40000 }, async t => {
  const f = await fixture(); t.after(f.cleanup);
  const result = await terminal(f, [
    { wait: 'Trust ', send: 'yes\r' }, { wait: 'Idle', send: 'SCENARIO phase6-batch\r' },
    { wait: 'Choose first?', send: '\r' },
    { wait: 'Choose second?', send: '\x1b' },
    { wait: 'Choose first?', send: '\x1b[B\r' },
    { wait: 'Choose second?', send: '\x1b[B\r' },
    { wait: 'Review answers', send: '\r' },
    { wait: 'Batch answers received.', send: '/quit\r' },
  ], { columns: 52, rows: 20 });
  assert.equal(result.code, 0, result.output); assert.ok(result.terminalRestored);
  assert.match(result.output, /A long question body/);
  assert.ok(f.requests.some(request => JSON.stringify(request.messages).includes('Beta') && JSON.stringify(request.messages).includes('Two')));
});

test('binary snapshots restore exact bytes; expired turns require prompt-only undo', async t => {
  const { f, session, run } = await runtimeFixture(t);
  const bytes = Buffer.from([0, 255, 254, 12, 13]); await writeFile(join(f.cwd, 'input.txt'), bytes);
  await run('SCENARIO phase5-write');
  const turn = await session.turnChanges(); assert.equal(turn.changes.find(c => c.path === 'input.txt').binary, true);
  await session.undoHistory(1, { revertFiles: true }); assert.deepEqual(await readFile(join(f.cwd, 'input.txt')), bytes);
  for (let i = 0; i < 6; i++) { await writeFile(join(f.cwd, 'input.txt'), `before ${i}\n`); await run('SCENARIO phase5-write'); }
  await assert.rejects(session.undoHistory(6, { revertFiles: true }), /expired/);
  assert.equal(await readFile(join(f.cwd, 'input.txt'), 'utf8'), 'changed first\n');
  await session.undoHistory(6); await assert.rejects(session.turnChanges(), /No such turn/);
});

test('real PTY: plugin panel handles an empty install set, fuzzy actions and cancellation', { timeout: 30000 }, async t => {
  const f = await fixture(); t.after(f.cleanup);
  const result = await terminal(f, [
    { wait: 'Trust ', send: 'yes\r' }, { wait: 'Idle', send: '/plugins\r' },
    { wait: 'No plugins installed.', send: '\x1b' },
    { wait: 'Idle', send: '/quit\r' },
  ]);
  assert.equal(result.code, 0, result.output); assert.ok(result.terminalRestored);
});

test('real PTY: keeps /btw responsive during main work and resumes streaming after a session switch', { timeout: 40000 }, async t => {
  const f = await fixture(); t.after(f.cleanup);
  await writeFile(join(f.home, 'tui.toml'), 'auto_session_title = false\n[notifications]\nenabled = true\nnotification_condition = "always"\n');
  const result = await terminal(f, [
    { wait: 'Trust ', send: 'yes\r' }, { wait: 'Idle', send: 'SCENARIO wait\r' },
    { wait: 'Working', send: '/btw side question\r' },
    { wait: 'Hello from the deterministic provider.', send: '/btw close\r' },
    { wait: 'Side question closed.', send: '\x03' },
    { wait: 'Turn cancelled', send: '/new\r' },
    { wait: 'New session', send: 'SCENARIO terminal-escape\r' },
    { wait: 'Safe  text', send: '/quit\r' },
  ], { columns: 65, rows: 22 });
  assert.equal(result.code, 0, result.output); assert.ok(result.terminalRestored);
  assert.doesNotMatch(Buffer.from(result.raw, 'base64').toString(), /TERMINAL_INJECTION/);
  assert.ok(f.requests.length >= 3);
});
