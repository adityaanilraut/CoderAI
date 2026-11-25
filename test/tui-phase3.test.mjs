import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { stripVTControlCharacters } from 'node:util';
import { loadTuiConfig, saveTuiConfig } from '../apps/coderai/src/tui/config.ts';
import { ConversationTranscript, ThinkingBlock } from '../apps/coderai/src/tui/transcript.ts';
import { CompletionProvider } from '../apps/coderai/src/tui/completion.ts';
import { PromptPrediction } from '../apps/coderai/src/tui/prediction.ts';
import { availableSkillCommands } from '../apps/coderai/src/tui/skill-completion.ts';
import { inlineSkillActivations } from '../apps/coderai/src/inline-skills.ts';
import { SessionProgramStatus } from '../apps/coderai/src/tui/program-status.ts';
import { animationFrameRate, fullscreenUnavailable } from '../apps/coderai/src/tui/terminal-preferences.ts';
import { osc52ClipboardRequest } from '../apps/coderai/src/clipboard-text.ts';

test('Phase 3 preferences merge under the existing lock and retain private mode and unknown fields', async t => {
  const home = await mkdtemp(join(tmpdir(), 'coderai-tui-phase3-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = join(home, 'tui.toml');
  await writeFile(path, '[transcript]\nfuture_option = "retained"\n');
  await Promise.all([
    saveTuiConfig(home, { transcript: { tool_call_density: 'detailed' }, copy_on_select: false }),
    saveTuiConfig(home, { transcript: { thinking: 'ungrouped' }, completion: { show_hidden: true, follow_gitignore: false } }),
  ]);
  const config = await loadTuiConfig(home);
  assert.deepEqual(config.transcript, { toolCallDensity: 'detailed', thinking: 'ungrouped' });
  assert.deepEqual(config.completion, { showHidden: true, followGitignore: false });
  assert.equal(config.copyOnSelect, false);
  assert.match(await readFile(path, 'utf8'), /future_option = "retained"/);
  if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600);
});

test('Phase 3 transcript density restyles existing output and live thinking elapsed time freezes', () => {
  const transcript = new ConversationTranscript();
  for (const id of ['one', 'two']) {
    transcript.toolStarted({ agentId: 'main', toolCallId: id, name: 'Read', args: { path: id + '.ts' } });
    transcript.toolResult({ agentId: 'main', toolCallId: id, output: 'read output' });
  }
  transcript.toolStarted({ agentId: 'main', toolCallId: '3', name: 'Bash', args: { command: 'printf output' } });
  transcript.toolResult({ agentId: 'main', toolCallId: '3', output: 'tool output' });
  const render = card => stripVTControlCharacters(card.render(96).join('\n'));
  transcript.setPreferences({ toolCallDensity: 'compact', thinking: 'grouped' });
  assert.match(render(transcript), /Read 2 files/);
  assert.doesNotMatch(render(transcript), /tool output|one\.ts/);
  transcript.setPreferences({ toolCallDensity: 'detailed', thinking: 'grouped' });
  assert.match(render(transcript), /one\.ts/);
  assert.match(render(transcript), /tool output/);
  transcript.setPreferences({ toolCallDensity: 'ungrouped', thinking: 'grouped' });
  assert.doesNotMatch(render(transcript), /Read 2 files/);
  assert.equal(render(transcript).match(/Used Read/g).length, 2);
  let now = 42;
  const block = new ThinkingBlock(() => now);
  block.append('Early line\nSecond line\nThird line\nPreview line');
  now += 2700;
  assert.match(render(block), /Thinking · 2s/);
  assert.doesNotMatch(render(block), /Early line/);
  block.expanded = true;
  assert.match(render(block), /Early line/);
  block.finish();
  now += 5000;
  assert.match(render(block), /Thinking · 2s/);
});

test('Phase 3 terminal capabilities and OSC 52 are explicit', () => {
  assert.equal(fullscreenUnavailable({ TERM: 'dumb' }), 'TERM=dumb');
  assert.equal(fullscreenUnavailable({ TERMUX_VERSION: '1' }), 'Termux');
  assert.equal(fullscreenUnavailable({ TMUX: 'fake' }, () => true), 'tmux control mode');
  assert.equal(fullscreenUnavailable({ TMUX: 'fake' }, () => false), undefined);
  assert.equal(animationFrameRate('60'), 60);
  for (const value of ['0', '61', '2.5', 'abc']) assert.equal(animationFrameRate(value), undefined);
  assert.equal(osc52ClipboardRequest('hi', {}, true), undefined);
  assert.equal(osc52ClipboardRequest('hi', { KIMI_CODE_CLIPBOARD_OSC52: '1' }, false), undefined);
  assert.equal(osc52ClipboardRequest('hi', { KIMI_CODE_CLIPBOARD_OSC52: '1' }, true), '\x1b]52;c;aGk=\x07');
  assert.equal(osc52ClipboardRequest('hi', { KIMI_CODE_CLIPBOARD_OSC52: '1', TMUX: 'fake' }, true), '\x1bPtmux;\x1b\x1b]52;c;aGk=\x07\x1b\\');
});

test('Phase 3 program status handles overlapping child and root interactions', () => {
  const statuses = [];
  const status = new SessionProgramStatus(frame => statuses.push(frame));
  status.reset();
  status.handle({ type: 'turn.started', agentId: 'main' });
  const child = { agentId: 'untrusted / ID', status: 'running' };
  status.updateAgent(child.agentId, child.status);
  status.updateAgent(child.agentId, child.status);
  const approval = status.wait(child.agentId, 'permission');
  const question = status.wait('main', 'question');
  approval();
  question();
  status.updateAgent(child.agentId, 'completed');
  status.handle({ type: 'turn.ended', agentId: 'main', reason: 'completed' });
  assert.deepEqual(statuses.filter(frame => !frame.id).map(({ state, kind }) => [state, kind]), [
    ['clear', undefined], ['idle', undefined], ['working', undefined], ['blocked', 'permission'], ['blocked', 'question'], ['working', undefined], ['done', undefined],
  ]);
  assert.deepEqual(statuses.filter(frame => frame.id).map(frame => frame.state), ['working', 'blocked', 'working', 'done']);
  assert.ok(statuses.every(frame => !frame.id || /^agent\/[a-f0-9]{24}$/.test(frame.id)));
});

test('Phase 3 prediction gates requests and cancels the matching request on input', async () => {
  const requests = [], cancellations = [];
  let resolve;
  const session = {
    predictNextPrompt: request => { requests.push(request); return new Promise(done => { resolve = done; }); },
    cancelPromptPrediction: async (...args) => { cancellations.push(args); return true; },
  };
  const prediction = new PromptPrediction(() => {});
  await prediction.start(session, 3, async () => false, () => true);
  assert.equal(requests.length, 0);
  const stale = prediction.start(session, 4, async () => true, () => true);
  await Promise.resolve();
  prediction.cancel('input');
  resolve('stale result');
  await stale;
  assert.deepEqual(cancellations, [[requests[0].predictionId, 'input']]);
  assert.equal(prediction.text, undefined);
  const current = prediction.start(session, 5, async () => true, () => true);
  await Promise.resolve();
  resolve('run\x1b[31m the checks');
  await current;
  assert.equal(prediction.accept(), 'run the checks');
  assert.equal(prediction.text, undefined);
});

test('Phase 3 completion forwards filters and cancellation, caps results, and previews current token edits', async () => {
  const signal = new AbortController().signal;
  const provider = new CompletionProvider([], '/example', [], async (root, query, options) => {
    assert.equal(root, '/example');
    assert.equal(query, 'test');
    assert.deepEqual(options, { limit: 50, showHidden: true, followGitignore: false, signal });
    return { items: Array.from({ length: 90 }, (_, index) => ({ path: `test-${index}`, kind: 'file' })), truncated: true };
  }, { showHidden: true, followGitignore: false });
  const suggestions = await provider.getSuggestions(['@test'], 0, 5, { signal });
  assert.equal(suggestions.items.length, 50);
  assert.ok(provider.autocompleteDebounceMs > 0);
  const previous = { lines: ['@test'], cursorLine: 0, cursorCol: 5, suggestions };
  const preview = provider.getAutocompletePreview({ lines: ['@test-49'], cursorLine: 0, cursorCol: 8, previous });
  assert.deepEqual(preview.items.map(item => item.value), ['@test-49']);
  assert.deepEqual(provider.getAutocompletePreview({ lines: ['@test @other'], cursorLine: 0, cursorCol: 12, previous })?.items, []);
});

test('Phase 3 skill source labels map duplicate names to eligible skill paths', () => {
  const skill = (source, path, workspaceDir, extra) => ({ source, path, workspaceDir, name: 'review', description: 'Review files', ...extra });
  const choices = availableSkillCommands([
    skill('project', '/project/SKILL.md'), skill('user', '/user/SKILL.md'),
    skill('extra', '/extra/SKILL.md', '/extra'), skill('extra', '/plugin/SKILL.md', undefined, { pluginId: 'checks', name: 'checks:review' }),
  ], new Set());
  const map = new Map(choices.map(choice => [choice.name, choice.activation]));
  assert.ok(choices.some(choice => choice.description.startsWith('Plugin checks ·')));
  assert.ok(choices.some(choice => choice.description.startsWith('Workspace /extra ·')));
  assert.ok(choices.some(choice => choice.description.startsWith('Project ·')));
  assert.ok(choices.some(choice => choice.description.startsWith('User ·')));
  assert.deepEqual(inlineSkillActivations('Use /skill:review@user and /skill:review@extra and /skill:review@user', map), [
    { name: 'review', path: '/user/SKILL.md' }, { name: 'review', path: '/extra/SKILL.md' },
  ]);
});
