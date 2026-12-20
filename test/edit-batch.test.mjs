import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

async function runEditScenario(files, toolCalls, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'coderai-edit-batch-'));
  const home = join(dir, 'home');
  const cwd = join(dir, 'ws');
  await Bun.write(join(cwd, '.keep'), '');
  if (options.configToml) {
    await Bun.write(join(home, 'config.toml'), options.configToml);
  }
  for (const [rel, content] of Object.entries(files)) {
    await Bun.write(join(cwd, rel), content);
  }
  const results = [];
  let turn = 0;
  let seenTools;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    seenTools ??= body.tools ?? [];
    for (const m of body.messages ?? []) {
      if (m.role === 'tool' && !results.some(r => r.id === m.tool_call_id)) {
        results.push({ id: m.tool_call_id, content: m.content });
      }
    }
    const call = toolCalls[turn++];
    const delta = call
      ? { role: 'assistant', tool_calls: [{ index: 0, id: `call_${turn}`, type: 'function', function: { name: 'Edit', arguments: JSON.stringify(call) } }] }
      : { role: 'assistant', content: 'done' };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ id: 'fix', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: call ? 'tool_calls' : 'stop' }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const args = ['--trust', '--json', ...(options.yolo === false ? [] : ['--yolo']), ...(options.extraArgs ?? []), '-p', 'apply edits'];
    const proc = spawn(process.execPath, [resolve('dist/coderai.mjs'), ...args], {
      cwd,
      env: {
        ...process.env,
        CODERAI_HOME: home,
        CODERAI_MODEL_NAME: 'gpt-test',
        CODERAI_MODEL_BASE_URL: `http://127.0.0.1:${port}/v1`,
        OPENAI_API_KEY: 'sk-test',
      },
    });
    proc.stdin.end();
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', c => stdout += c);
    proc.stderr.on('data', c => stderr += c);
    const code = await new Promise(r => proc.on('close', r));
    assert.equal(code, 0, stderr);
    const finalFiles = {};
    for (const rel of Object.keys(files)) {
      finalFiles[rel] = await readFile(join(cwd, rel), 'utf8');
    }
    return { results, finalFiles, seenTools, stdout };
  } finally {
    server.closeAllConnections?.();
    await new Promise(r => server.close(r));
    await rm(dir, { recursive: true, force: true });
  }
}

test('Edit supports legacy single edit, multi-file and same-file batch edits, and atomic rollback', { timeout: 30000 }, async () => {
  // 1. Single edit backward compatibility + multi-file / same-file batch
  const okRun = await runEditScenario(
    { 'a.txt': 'alpha\nbeta\ngamma\n', 'b.txt': 'one\ntwo\none\n' },
    [
      { path: 'a.txt', old_string: 'alpha', new_string: 'ALPHA' },
      {
        edits: [
          { path: 'a.txt', old_string: 'beta', new_string: 'BETA' },
          { path: 'a.txt', old_string: 'BETA\ngamma', new_string: 'BETA_2\nGAMMA' },
          { path: 'b.txt', old_string: 'one', new_string: 'ONE', replace_all: true },
        ],
      },
    ],
  );
  assert.equal(okRun.finalFiles['a.txt'], 'ALPHA\nBETA_2\nGAMMA\n');
  assert.equal(okRun.finalFiles['b.txt'], 'ONE\ntwo\nONE\n');
  assert.match(JSON.stringify(okRun.results[0].content), /Replaced 1 occurrence in a\.txt/);
  assert.match(JSON.stringify(okRun.results[1].content), /Replaced 2 occurrences in a\.txt/);
  assert.match(JSON.stringify(okRun.results[1].content), /Replaced 2 occurrences in b\.txt/);
  assert.ok(!okRun.seenTools.some(t => ['TaskList', 'TaskOutput', 'TaskStop'].includes(t.function?.name)));

  // 2. Atomic rollback when edit 2 fails: a.txt must remain unchanged
  const failRun = await runEditScenario(
    { 'a.txt': 'alpha\n', 'b.txt': 'one\n' },
    [
      {
        edits: [
          { path: 'a.txt', old_string: 'alpha', new_string: 'MUTATED' },
          { path: 'b.txt', old_string: 'MISSING', new_string: 'X' },
        ],
      },
      { edits: [] },
    ],
  );
  assert.equal(failRun.finalFiles['a.txt'], 'alpha\n');
  assert.equal(failRun.finalFiles['b.txt'], 'one\n');
  assert.match(JSON.stringify(failRun.results[0].content), /Edit 2 \(b\.txt\)/);
  assert.match(failRun.stdout, /arguments were invalid|too small|>=1/i);

  // 3. Deny rule matches if ANY target in a batch matches (a.txt must remain untouched)
  const denyRun = await runEditScenario(
    { 'a.txt': 'alpha\n', 'b.txt': 'one\n' },
    [
      {
        edits: [
          { path: 'a.txt', old_string: 'alpha', new_string: 'MUTATED' },
          { path: 'b.txt', old_string: 'one', new_string: 'TWO' },
        ],
      },
    ],
    {
      configToml: '[[permission.rules]]\ndecision = "deny"\nscope = "user"\npattern = "Edit(b.txt)"\n',
    },
  );
  assert.equal(denyRun.finalFiles['a.txt'], 'alpha\n');
  assert.equal(denyRun.finalFiles['b.txt'], 'one\n');
  assert.match(JSON.stringify(denyRun.results[0].content), /denied|not allowed|blocked|permission/i);
  assert.deepEqual(
    okRun.seenTools.map(t => t.function?.name).sort(),
    ['Bash', 'Edit', 'Glob', 'Grep', 'Read', 'Write'],
  );
});

test('headless --wait-background advertises TaskList, TaskOutput, and TaskStop', { timeout: 30000 }, async () => {
  const run = await runEditScenario({ 'a.txt': 'alpha\n' }, [], { extraArgs: ['--wait-background'] });
  const names = run.seenTools.map(t => t.function?.name);
  for (const expected of ['TaskList', 'TaskOutput', 'TaskStop']) {
    assert.ok(names.includes(expected), `expected ${expected} in ${JSON.stringify(names)}`);
  }
});
