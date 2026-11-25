import { sanitizeTerminalText } from './sanitize.js';
import { homedir } from 'node:os';
import { constants } from 'node:fs';
import { open, opendir } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import ignore, { type Ignore } from 'ignore';
import { CombinedAutocompleteProvider, fuzzyFilter, type AutocompleteItem, type AutocompletePreviewContext, type AutocompleteSuggestions } from '@coderai/pi-tui';
import type { SuggestFilesInput, SuggestFilesResult } from '@coderai/sdk';
import { DEFAULT_TUI_CONFIG, type TuiConfig } from './config.js';

const RESULT_LIMIT = 50;
const ENTRY_LIMIT = 3000;
const mention = (line: string) => line.match(/(?:^|[\s=' ])(@(?:"[^"\n]*|[^\s"\n]*))$/)?.[1];
const fileNameSafe = (path: string) => !/[\x00-\x1f\x7f-\x9f]/.test(path);
const mentionPath = (prefix: string) => prefix.slice(prefix.startsWith('@"') ? 2 : 1);
const fileItem = (name: string, quoted: boolean) => ({
  value: quoted || /\s/.test(name) ? `@"${name}"` : `@${name}`,
  label: name,
});

// Complete only the first argument so free-form text is never replaced.
const argumentsByCommand: Record<string, readonly string[]> = {
  plan: ['on', 'off', 'show', 'clear'], swarm: ['on', 'off', 'status'],
  tower: ['on', 'off', 'status', 'teardown'], yolo: ['on', 'off', 'status'],
  permissions: ['manual', 'yolo', 'auto'], theme: ['auto', 'dark', 'light'],
  goal: ['status', 'pause', 'resume', 'cancel', 'next', 'replace'],
  queue: ['clear', 'remove'], attach: ['list', 'clear', 'remove'],
  plugins: ['list', 'info', 'reload', 'install', 'enable', 'disable', 'remove', 'mcp', 'capabilities'],
  cron: ['list', 'delete'], permission: ['manual', 'yolo', 'auto'], 'auto-title': ['on', 'off'],
  provider: ['refresh'],
  mcp: ['add', 'remove', 'test', 'auth', 'logout', 'reconnect'], 'add-dir': ['list'], resume: ['latest'],
};
const hints: Record<string, string> = {
  'secondary-model': '[alias]', 'subagent-model': '[alias]', model: '[alias]', effort: '<level>', undo: '[count]', stop: '<task-id>',
  output: '<task-id>', btw: '[question]', steer: '<text>',
  'export-md': '<path>', 'export-debug': '[path]', editor: '<command>',
  attach: '[path|list|clear|remove NUMBER]', goal: '<objective|action>',
};

export function commandCompletion(commands: { name: string; description?: string }[]) {
  return commands.map(command => {
    const choices = argumentsByCommand[command.name];
    return {
      ...command, description: command.description ? sanitizeTerminalText(command.description) : undefined,
      argumentHint: hints[command.name] ?? (choices ? `[${choices.join('|')}]` : undefined),
      ...(choices ? { getArgumentCompletions: (prefix: string) => {
        const nested = command.name === 'goal' ? prefix.match(/^(next)\s+(\S*)$/) : command.name === 'plugins' ? prefix.match(/^(mcp|capabilities)\s+(\S*)$/) : null;
        if (nested) {
          const options = nested[1] === 'next' ? ['list', 'manage', 'remove', 'up', 'down'] : nested[1] === 'mcp' ? ['enable', 'disable'] : ['list', 'info', 'install'];
          const matches = options.filter(value => value.startsWith((nested[2] ?? '').toLowerCase()));
          if (matches.length === 1 && matches[0] === (nested[2] ?? '').toLowerCase()) return null;
          return matches.length ? matches.map(value => ({ value: `${nested[1]} ${value}`, label: value })) : null;
        }
        if (/\s/.test(prefix)) return null;
        const matches = choices.filter(value => value.startsWith(prefix.toLowerCase()));
        if (matches.length === 1 && matches[0] === prefix.toLowerCase()) return null;
        return matches.length ? matches.map(value => ({ value, label: value })) : null;
      } } : {}),
    };
  });
}
export class CompletionProvider extends CombinedAutocompleteProvider {
  readonly autocompleteDebounceMs = 90;

  constructor(private readonly entries: { name: string; description?: string; skillName?: string }[], private readonly cwd: string,
    private readonly additionalDirs: readonly string[] = [],
    private readonly suggestFiles?: (root: string, query: string, options: Omit<SuggestFilesInput, 'query'>) => Promise<SuggestFilesResult | undefined>,
    private readonly preferences: TuiConfig['completion'] = DEFAULT_TUI_CONFIG.completion) {
    super(commandCompletion(entries), cwd, null, additionalDirs, { includeGitignoredFiles: !preferences.followGitignore });
  }

  getAutocompletePreview({ lines, cursorLine, cursorCol, previous }: AutocompletePreviewContext): AutocompleteSuggestions | null {
    const before = (lines[cursorLine] ?? '').slice(0, cursorCol);
    const prefix = mention(before);
    if (!prefix) return null;
    const oldPrefix = previous.suggestions.prefix;
    const sameToken = previous.cursorLine === cursorLine && previous.cursorCol - oldPrefix.length === cursorCol - prefix.length
      && before.slice(0, -prefix.length) === previous.lines[cursorLine]?.slice(0, previous.cursorCol - oldPrefix.length)
      && prefix.startsWith(oldPrefix) && oldPrefix.startsWith('@');
    if (!sameToken || prefix.startsWith('@"') !== oldPrefix.startsWith('@"')) return { prefix, items: [] };
    const items = fuzzyFilter(previous.suggestions.items, mentionPath(prefix), item => item.label);
    return { prefix, items };
  }

  override async getSuggestions(lines: string[], row: number, col: number, options: { signal: AbortSignal; force?: boolean }): Promise<AutocompleteSuggestions | null> {
    if (options.signal.aborted) return null;
    const before = (lines[row] ?? '').slice(0, col);
    const prefix = mention(before);
    if (!prefix) {
      const token = before.match(/(?:^|\s)(\/(?:skill:[^\s/]*|[^\s/]*))$/)?.[1];
      const midPrompt = row > 0 || (token !== undefined && before.length > token.length);
      if (token && midPrompt && !/^\/add-dir\s/.test(before) && !options.force && !lines[0]?.trimStart().startsWith('!')) {
        const skills = this.entries.filter(entry => entry.skillName || entry.name.startsWith('skill:'));
        const items = fuzzyFilter(skills, token.slice(1), item => `${item.name.startsWith('skill:') ? item.name : `skill:${item.skillName}`} ${item.description ?? ''}`)
          .map(item => ({ value: item.name.startsWith('skill:') ? item.name : `skill:${item.skillName!}`, label: item.name.startsWith('skill:') ? item.name : `skill:${item.skillName!}`, description: item.description ? sanitizeTerminalText(item.description) : undefined, data: { inlineSkill: true } }));
        return items.length ? { prefix: token, items } : null;
      }
      // /add-dir completes directories, including absolute paths, without
      // replacing any free-form arguments of other commands.
      const directory = before.match(/^\/add-dir\s+(.*)$/);
      if (directory && /^(?:\.{1,2}(?:[\\/]|$)|[\\/]|[A-Za-z]:[\\/]|~|")/.test(directory[1] ?? '')) {
        const prefix = directory[1] ?? '';
        const unquoted = prefix.replace(/^"/, '');
        const input = ['~', '.', '..'].includes(unquoted) ? unquoted + '/' : unquoted;
        const separator = Math.max(input.lastIndexOf('/'), input.lastIndexOf(sep));
        const parent = input.slice(0, separator + 1);
        const needle = input.slice(separator + 1);
        const directoryPath = parent.startsWith('~/') ? resolve(homedir(), parent.slice(2)) : resolve(this.cwd, parent);
        try {
          const entries: string[] = [];
          let remaining = ENTRY_LIMIT;
          for await (const entry of await opendir(directoryPath)) {
            if (options.signal.aborted || remaining-- === 0) break;
            if (entry.isDirectory() && fileNameSafe(entry.name) && (this.preferences.showHidden || !entry.name.startsWith('.'))) entries.push(entry.name);
          }
          if (options.signal.aborted) return null;
          const items = fuzzyFilter(entries, needle, name => name).slice(0, RESULT_LIMIT).map(name => {
            const path = parent + name + '/';
            return { value: prefix.startsWith('"') || path.includes(' ') ? `"${path}"` : path, label: name + '/', data: { directoryArgument: true } };
          });
          return items.length ? { prefix, items } : null;
        } catch { return null; }
      }
      return super.getSuggestions(lines, row, col, options);
    }
    const quoted = prefix.startsWith('@"');
    const path = mentionPath(prefix);
    const showHidden = this.preferences.showHidden || path.startsWith('.');
    const followGitignore = this.preferences.followGitignore;
    if (this.suggestFiles) {
      try {
        const result = await this.suggestFiles(this.cwd, path, { limit: RESULT_LIMIT, showHidden, followGitignore, signal: options.signal });
        if (options.signal.aborted) return null;
        if (result) {
          const items = result.items.filter(item => fileNameSafe(item.path)).slice(0, RESULT_LIMIT).map(item =>
            fileItem(item.path + (item.kind === 'directory' && !item.path.endsWith('/') ? '/' : ''), quoted));
          return items.length ? { prefix, items } : null;
        }
      } catch { if (options.signal.aborted) return null; }
    }
    const roots = [...new Set([this.cwd, ...this.additionalDirs])];
    const files = await Promise.all(roots.map(async (root, index) =>
      (await listWorkspaceFiles(root, options.signal, showHidden, followGitignore, !path)).map(name => index ? join(root, name) + (name.endsWith('/') ? '/' : '') : name)));
    if (options.signal.aborted) return null;
    const items = fuzzyFilter(files.flat(), path, name => name).slice(0, RESULT_LIMIT).map(name => fileItem(name, quoted));
    return items.length ? { prefix, items } : null;
  }
  override applyCompletion(lines: string[], row: number, col: number, item: AutocompleteItem, prefix: string) {
    const line = lines[row] ?? '';
    if (item.data?.['inlineSkill'] || item.data?.['directoryArgument']) {
      const value = item.data?.['inlineSkill'] ? `/${item.value} ` : item.value;
      const quoted = item.data?.['directoryArgument'] && value.endsWith('"');
      const end = quoted && line[col] === '"' ? col + 1 : col;
      const result = [...lines]; result[row] = line.slice(0, col - prefix.length) + value + line.slice(end);
      return { lines: result, cursorLine: row, cursorCol: col - prefix.length + value.length - (quoted ? 1 : 0) };
    }
    if (prefix.startsWith('@')) {
      const live = mention(line.slice(0, col));
      if (!live) return { lines, cursorLine: row, cursorCol: col };
      return super.applyCompletion(lines, row, col, item, live);
    }
    return super.applyCompletion(lines, row, col, item, prefix);
  }

}

async function listWorkspaceFiles(root: string, signal: AbortSignal, showHidden: boolean, followGitignore: boolean, topLevel: boolean): Promise<string[]> {
  const files: string[] = [];
  let remaining = ENTRY_LIMIT;
  const walk = async (dir: string, rel: string, inherited: readonly { base: string; rules: Ignore }[]): Promise<void> => {
    if (signal.aborted || !remaining) return;
    let rules = inherited;
    if (followGitignore) {
      try {
        const file = await open(join(dir, '.gitignore'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          if ((await file.stat()).isFile()) {
            const buffer = Buffer.alloc(64 * 1024);
            const { bytesRead } = await file.read(buffer);
            rules = [...inherited, { base: rel, rules: ignore().add(buffer.subarray(0, bytesRead).toString()) }];
          }
        } finally { await file.close(); }
      } catch { /* A directory can omit its own ignore rules. */ }
    }
    try {
      for await (const entry of await opendir(dir)) {
        if (signal.aborted || remaining === 0) break;
        remaining--;
        if (['.git', '.hg', '.svn', 'node_modules'].includes(entry.name) || !fileNameSafe(entry.name) || (!showHidden && entry.name.startsWith('.'))) continue;
        const directory = entry.isDirectory();
        const path = rel + entry.name + (directory ? '/' : '');
        let ignored = false;
        for (const { base, rules: matcher } of rules) {
          const match = matcher.test(path.slice(base.length));
          if (match.ignored || match.unignored) ignored = match.ignored;
        }
        if (ignored) continue;
        files.push(path);
        if (directory && !topLevel) await walk(join(dir, entry.name), path, rules);
      }
    } catch { /* The workspace may be changing during completion. */ }
  };
  await walk(root, '', []);
  return files;
}
