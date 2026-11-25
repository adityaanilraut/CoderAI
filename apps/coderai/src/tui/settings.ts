import type { Runtime } from '../runtime.js';
import type { TerminalView } from './view.js';
import { loadTuiConfig, saveTuiConfig, STATUS_LINE_ITEMS, THINKING_STYLES, TOOL_CALL_DENSITIES, type TuiConfigPatch } from './config.js';
import { ConversationTranscript } from './transcript.js';

const densityDescriptions = {
  compact: 'Show headers for successful tool calls',
  balanced: 'Group reads and show brief tool outcomes',
  detailed: 'List individual reads and expand other tool calls',
  ungrouped: 'Show each tool call separately',
};

function sampleTranscript(thinking: boolean): ConversationTranscript {
  const transcript = new ConversationTranscript();
  if (thinking) transcript.thinkingDelta('Check the test output.\nCompare the expected values.\nIdentify any failed assertions.\nSummarize the result.');
  else {
    for (const [toolCallId, name, args, output] of [
      ['1', 'Read', { path: 'src/main.ts' }, 'Main entry point'],
      ['2', 'Read', { path: 'test/main.test.ts' }, 'Entry-point tests'],
      ['3', 'Bash', { command: 'bun test' }, '3 tests passed.'],
    ] as const) {
      transcript.toolStarted({ agentId: 'main', toolCallId, name, args });
      transcript.toolResult({ agentId: 'main', toolCallId, output });
    }
  }
  transcript.finishTurn();
  return transcript;
}

export async function showSettings(runtime: Runtime, view: TerminalView): Promise<string | undefined> {
  const config = await loadTuiConfig(runtime.harness.homeDir, text => view.notice(text));
  const selected = await view.chooseSearchable('Settings', [
    { value: '/model', label: 'Model' }, { value: '/secondary-model', label: 'Subagent model' },
    { value: '/permission', label: 'Permissions and default approval mode' }, { value: '/theme', label: `Theme: ${config.theme}` },
    { value: '/experiments', label: 'Experimental features' },
    { value: 'auto_session_title', label: `Automatic session titles: ${config.autoSessionTitle ? 'on' : 'off'}` },
    { value: 'render_latex', label: `LaTeX rendering: ${config.renderLatex ? 'on' : 'off'}` },
    { value: 'disable_paste_burst', label: `Paste burst detection: ${config.disablePasteBurst ? 'off' : 'on'}` },
    { value: 'follow_up_behavior', label: `Follow-up behavior: ${config.followUpBehavior}`, description: 'Choose what Enter does during an agent turn' },
    { value: 'tool_call_density', label: `Tool call density: ${config.transcript.toolCallDensity}` },
    { value: 'thinking', label: `Thinking grouping: ${config.transcript.thinking}` },
    { value: 'copy_on_select', label: `Copy on select: ${config.copyOnSelect ? 'on' : 'off'}`, description: 'Automatically copy mouse selections in fullscreen' },
    { value: 'show_hidden', label: `Hidden file suggestions: ${config.completion.showHidden ? 'on' : 'off'}` },
    { value: 'follow_gitignore', label: `Gitignored file suggestions: ${config.completion.followGitignore ? 'off' : 'on'}` },
    { value: 'notifications', label: `Notifications: ${config.notifications.enabled ? config.notifications.condition : 'off'}` },
    { value: 'editor', label: `External editor: ${config.editorCommand || '$VISUAL / $EDITOR'}` },
    { value: 'status_line', label: 'Status line slots and command' },
    { value: 'tui_mode', label: `TUI mode: ${config.tuiMode}`, description: 'Transcript search, scrolling and mouse support; restart to change modes' },
    { value: 'mermaid', label: `Mermaid preference: ${config.markdown.mermaid}`, description: 'Draw completed diagrams in the terminal; source fallback when unsupported or too wide' },
  ]);
  if (!selected) return;
  if (selected.startsWith('/')) return selected;
  let patch: TuiConfigPatch = {};
  if (selected === 'copy_on_select') patch = { copy_on_select: !config.copyOnSelect };
  else if (selected === 'show_hidden') patch = { completion: { show_hidden: !config.completion.showHidden } };
  else if (selected === 'follow_gitignore') patch = { completion: { follow_gitignore: !config.completion.followGitignore } };
  else if (selected === 'tool_call_density') {
    const sample = sampleTranscript(false);
    const items = TOOL_CALL_DENSITIES.map(value => ({ value, label: value, description: densityDescriptions[value] }));
    const value = await view.choose('Tool call density', items, config.transcript.toolCallDensity, (selected, width) => {
      sample.setPreferences({ ...config.transcript, toolCallDensity: selected as typeof config.transcript.toolCallDensity });
      return sample.render(width);
    });
    const density = TOOL_CALL_DENSITIES.find(option => option === value);
    if (!density) return;
    patch = { transcript: { tool_call_density: density } };
  } else if (selected === 'thinking') {
    const sample = sampleTranscript(true);
    const value = await view.choose('Thinking grouping', THINKING_STYLES.map(value => ({ value, label: value,
      description: value === 'grouped' ? 'Fold long thinking blocks' : 'Show every thinking line' })),
    config.transcript.thinking, (selected, width) => {
      sample.setPreferences({ ...config.transcript, thinking: selected === 'ungrouped' ? 'ungrouped' : 'grouped' });
      return sample.render(width);
    });
    const thinking = THINKING_STYLES.find(option => option === value);
    if (!thinking) return;
    patch = { transcript: { thinking } };
  } else if (['auto_session_title', 'render_latex', 'disable_paste_burst'].includes(selected)) {
    const key = selected as 'auto_session_title' | 'render_latex' | 'disable_paste_burst';
    const current = key === 'auto_session_title' ? config.autoSessionTitle : key === 'render_latex' ? config.renderLatex : config.disablePasteBurst;
    patch = { [key]: !current };
  } else if (selected === 'follow_up_behavior') {
    const value = await view.choose('Follow-up behavior', [
      { value: 'queue', label: 'Queue', description: 'Wait for the current turn to finish' },
      { value: 'steer', label: 'Steer', description: 'Send a message to the active agent immediately' },
    ], config.followUpBehavior);
    if (value !== 'queue' && value !== 'steer') return;
    patch = { follow_up_behavior: value };
  } else if (selected === 'editor') {
    const value = await view.ask('External editor command (default uses $VISUAL / $EDITOR):', 'Enter save · Esc cancel', config.editorCommand);
    // PromptDialog returns an empty string for both empty input and cancellation; an explicit reset is unambiguous.
    if (!value.trim()) return;
    patch = { editor: { command: value === 'default' ? '' : value } };
  } else if (selected === 'notifications') {
    const value = await view.choose('Terminal notifications', ['off', 'unfocused', 'always'].map(value => ({ value, label: value })));
    if (!value) return;
    patch = { notifications: { enabled: value !== 'off', notification_condition: value === 'always' ? 'always' : 'unfocused' } };
  } else if (selected === 'status_line') {
    const value = await view.choose('Status line', [{ value: 'items', label: 'Choose built-in slots' }, { value: 'command', label: 'Set custom command', description: 'Receives JSON on stdin; first stdout line replaces the status line' }, { value: 'default', label: 'Restore default layout' }]);
    if (!value) return;
    if (value === 'default') patch = { status_line: { items: [...STATUS_LINE_ITEMS], command: '' } };
    else if (value === 'command') {
      const command = await view.ask('Status command (default clears it):', 'Enter save · Esc cancel', config.statusLine.command);
      if (!command.trim()) return; patch = { status_line: { command: command === 'default' ? '' : command } };
    } else {
      const items = await view.chooseMultiple('Status slots (in displayed order):', STATUS_LINE_ITEMS.map(label => ({ label })), '');
      if (!items) return;
      patch = { status_line: { items: items.filter(item => (STATUS_LINE_ITEMS as readonly string[]).includes(item)), command: '' } };
    }
  } else {
    const choices = selected === 'tui_mode' ? ['regular', 'fullscreen'] : ['off', 'final'];
    const value = await view.choose(selected === 'tui_mode' ? 'TUI mode preference' : 'Mermaid preference', choices.map(value => ({ value, label: value })));
    if (!value) return; patch = selected === 'tui_mode' ? { tui_mode: value } : { markdown: { mermaid: value } };
  }
  await saveTuiConfig(runtime.harness.homeDir, patch);
  await view.reloadPreferences(); view.message('TUI preferences saved and reloaded.');
}
