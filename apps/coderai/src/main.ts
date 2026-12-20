import { Command } from 'commander';
import { fileURLToPath } from 'node:url';
import { identity } from './identity.js';
import type { Runtime, RuntimeOptions } from './runtime.js';
import { parseLimit, parseTurn } from './session-arguments.js';
import { sanitizeTerminalText, writeTerminalOutput } from './tui/sanitize.js';
import type {} from './bundled-assets.js';

async function createRuntime(options: RuntimeOptions): Promise<Runtime> {
  const { Runtime, configureTextBuildWorkerRuntime } = await import('./runtime.js');
  const worker = globalThis.__coderaiBundledAssets?.worker;
  configureTextBuildWorkerRuntime(worker ? await worker() : fileURLToPath(new URL('./text-build-worker.mjs', import.meta.url)));
  return new Runtime(options);
}

function collect(value: string, previous: string[]): string[] { return [...previous, value]; }
const program = new Command().name('coderai').description('CoderAI — a terminal coding assistant').version(identity.version)
  .configureHelp({ helpWidth: 100 })
  .configureOutput({ writeErr: message => process.stderr.write(sanitizeTerminalText(message)) })
  .addHelpText('after', '\nExamples:\n  coderai --setup\n  coderai -C ./project\n  coderai -p "Explain this project"\n  coderai sessions list --json\n\nRun coderai <command> --help for command options.\n')
  .option('--setup', 'configure providers and models interactively')
  .option('-p, --prompt <text>', 'run a prompt and exit')
  .option('-C, --cwd <directory>', 'working directory (defaults to the current directory)')
  .option('-r, --resume <id>', 'resume a saved conversation')
  .option('-c, --continue', 'continue the latest conversation in this workspace')
  .option('-m, --model <alias>', 'configured model alias (defaults to the saved model)')
  .option('--plan', 'start in plan mode')
  .option('--agent <name>', 'select the main agent profile')
  .option('--agent-file <path>', 'load an agent profile file for a new conversation', collect, [])
  .option('--skills-dir <path>', 'load skills from another directory (repeatable)', collect, [])
  .option('--add-dir <path>', 'allow access to another directory (repeatable)', collect, [])
  .option('--wait-background', 'wait for background tasks in headless mode')
  .option('--attach <path>', 'stage an image, video or audio file for the next prompt', collect, [])
  .option('--json', 'emit newline-delimited JSON events (headless only)')
  .option('--yolo', 'automatically approve ordinary tool actions (explicit opt-in)')
  .option('--trust', 'trust this workspace and activate its configuration');
program.command('login', { hidden: true }).description('show API-key setup guidance').action(() => {
  writeTerminalOutput('CoderAI does not require an account login.\nFor ChatGPT plan access, run coderai --setup and choose Sign in with ChatGPT.\nOpenAI API usage is billed separately.\nSet CODERAI_MODEL_NAME and OPENAI_API_KEY to use an OpenAI-compatible API.\nFor a custom endpoint, also set CODERAI_MODEL_BASE_URL.\nSee README.md for other providers and config.toml examples.\n');
});
async function withRuntime(run: (runtime: Runtime) => Promise<void>, useModelOverride = false): Promise<void> {
  const opts = program.opts();
  const runtime = await createRuntime({ cwd: opts['cwd'] ?? process.cwd(), trust: opts['trust'], model: useModelOverride ? opts['model'] : undefined });
  try { await run(runtime); } finally { await runtime.close(); }
}
function withCommands<T>(load: () => Promise<T>) {
  return (run: (runtime: Runtime, commands: T) => Promise<void>, useModelOverride = false) =>
    withRuntime(async runtime => run(runtime, await load()), useModelOverride);
}
const withConfig = withCommands(() => import('./config-commands.js'));
const withMcp = withCommands(() => import('./mcp-operations.js'));
const withSessions = withCommands(() => import('./session-operations.js'));
const withPlugins = withCommands(() => import('./plugin-operations.js'));

program.command('doctor').description('check local configuration and dependencies').action(() => withConfig(async (runtime, { doctor }) => { process.exitCode = await doctor(runtime); }));
const providers = program.command('providers').description('manage configured providers');
providers.command('list').description('list configured providers').action(() => withConfig((runtime, { listProviders }) => listProviders(runtime)));
for (const action of ['add', 'update'] as const) {
  providers.command(`${action} <id> <type> [base-url] [key-env]`)
    .description(action === 'add' ? 'add a provider (including bedrock and vertexai)' : 'update a provider while preserving its model aliases')
    .option('--base-url <url>', 'override the provider endpoint')
    .option('--key-env <name>', 'read the inference API key from this environment variable')
    .option('--region <region>', 'AWS region (Bedrock)')
    .option('--profile <name>', 'AWS profile (Bedrock)')
    .option('--project <id>', 'Google Cloud project (Vertex AI)')
    .option('--location <location>', 'Google Cloud location (Vertex AI)')
    .action((id: string, type: string, url: string | undefined, key: string | undefined, options: {
      baseUrl?: string; keyEnv?: string; region?: string; profile?: string; project?: string; location?: string;
    }) => withConfig((runtime, { setProvider }) => setProvider(runtime, id, type, options.baseUrl ?? url, options.keyEnv ?? key, undefined, action, options)));
}
const catalog = providers.command('catalog').description('browse and import providers from models.dev');
catalog.command('list [providerId]').description('list catalog providers or the models for one provider')
  .action((id?: string) => withConfig((runtime, { listCatalog }) => listCatalog(runtime, id)));
catalog.command('add <providerId>').description('import a provider and its models from the catalog')
  .option('--base-url <url>', 'override the inference endpoint')
  .option('--key-env <name>', 'read the inference API key from this environment variable')
  .action((id: string, options: { baseUrl?: string; keyEnv?: string }) => withConfig((runtime, { addCatalogProvider }) => addCatalogProvider(runtime, id, options)));
providers.command('import <url> [key-env]').description('import or replace providers from a Kimi-compatible api.json registry').action((url: string, keyEnv?: string) => withConfig((runtime, { importProviders }) => importProviders(runtime, url, keyEnv)));
providers.command('refresh').description('refresh registries and check live provider model lists').action(() => withConfig((runtime, { refreshProviders }) => refreshProviders(runtime)));
providers.command('remove <id>').description('remove a provider and its associated models').action((id: string) => withConfig((runtime, { removeProvider }) => removeProvider(runtime, id)));
const models = program.command('models').description('manage configured model aliases');
models.command('list').description('list saved aliases and live models available to add')
  .option('--saved', 'show only saved aliases without contacting providers')
  .action((options: { saved?: boolean }) => withConfig((runtime, { listModels }) => listModels(runtime, options.saved)));
models.command('add <alias> <provider> <model> [context-size] [capabilities]').description('add a model alias with an optional context size and comma-separated capabilities').action((alias: string, provider: string, model: string, context: string | undefined, capabilities = '') => withConfig((runtime, { setModel }) => setModel(runtime, alias, provider, model, context, capabilities)));
models.command('update <alias> <provider> <model> <context-size> [capabilities]').description('update a model alias; omitted capabilities keep their current value').action((alias: string, provider: string, model: string, context: string, capabilities?: string) => withConfig(async (runtime, { setModel }) => {
  const config = await runtime.harness.getConfig();
  await setModel(runtime, alias, provider, model, context, capabilities ?? config.models?.[alias]?.capabilities?.join(',') ?? '', 'update');
}));
models.command('default <alias>').description('set the default model for new conversations').action((alias: string) => withConfig((runtime, { setDefaultModel }) => setDefaultModel(runtime, alias)));
models.command('secondary <alias>').description('set the default model for new subagents').action((alias: string) => withConfig((runtime, { setDefaultModel }) => setDefaultModel(runtime, alias, true)));
program.command('permission-default <mode>').description('set default permission mode').action((mode: string) => withConfig((runtime, { setDefaultPermission }) => setDefaultPermission(runtime, mode)));
const mcp = program.command('mcp').description('manage local MCP server configuration');
mcp.command('list').action(() => withMcp(async (runtime, { listMcpConfiguration }) => { writeTerminalOutput(`${await listMcpConfiguration(runtime)}\n`); }));
mcp.command('add <name> <json-file>').action((name: string, path: string) => withMcp(async (runtime, { writeMcpConfiguration }) => { await writeMcpConfiguration(runtime, 'add', name, path); writeTerminalOutput(`MCP server ${name} added.\n`); }));
mcp.command('update <name> <json-file>').action((name: string, path: string) => withMcp(async (runtime, { writeMcpConfiguration }) => { await writeMcpConfiguration(runtime, 'update', name, path); writeTerminalOutput(`MCP server ${name} updated.\n`); }));
mcp.command('remove <name>').action((name: string) => withMcp(async (runtime, { removeMcpConfiguration }) => { await removeMcpConfiguration(runtime, name); writeTerminalOutput(`MCP server ${name} removed.\n`); }));
mcp.command('test <name>').action((name: string) => withMcp(async (runtime, { testMcpConfiguration }) => { writeTerminalOutput(`${await testMcpConfiguration(runtime, name)}\n`); }));
mcp.command('auth <name>').description('authorize an MCP server in your browser').option('--no-browser', 'print the authorization URL without opening a browser').action((name: string, options: { browser: boolean }) => withMcp(async (runtime, { authenticateMcpConfiguration }) => {
  await authenticateMcpConfiguration(runtime, name, { open: options.browser ? undefined : async () => false });
  writeTerminalOutput(`MCP server ${name} authorized.\n`);
}));
mcp.command('logout <name>').description('remove saved MCP authorization').action((name: string) => withMcp(async (runtime, { resetMcpAuthentication }) => { await resetMcpAuthentication(runtime, name); writeTerminalOutput(`MCP authorization removed: ${name}\n`); }));
const plugins = program.command('plugins').description('manage local plugins and capabilities');
plugins.action(() => withPlugins(async (runtime, { pluginAction }) => {
  writeTerminalOutput(await pluginAction(runtime.harness, 'list', []) + '\n');
}));
for (const [spec, action] of [
  ['list', 'list'], ['info <id>', 'info'], ['install <source>', 'install'],
  ['enable <id>', 'enable'], ['disable <id>', 'disable'], ['remove <id>', 'remove'], ['reload', 'reload'],
] as const) plugins.command(spec).action((...values: unknown[]) => withPlugins(async (runtime, { resolvePluginSource, pluginAction }) => {
  const args = values.filter((value): value is string => typeof value === 'string');
  if (action === 'install') args[0] = resolvePluginSource(args[0]!, runtime.options.cwd);
  writeTerminalOutput(await pluginAction(runtime.harness, action, args) + '\n');
}));
plugins.command('mcp <action> <id> <server>').description('enable or disable a plugin MCP server')
  .action((action: string, id: string, server: string) => withPlugins(async (runtime, { pluginAction }) => {
    writeTerminalOutput(await pluginAction(runtime.harness, 'mcp', [action, id, server]) + '\n');
  }));
plugins.command('capabilities [action] [id]').description('list, inspect or install a capability')
  .action((action?: string, id?: string) => withPlugins(async (runtime, { capabilityText, installCapabilityAndWait, pluginAction }) => {
    if (action === 'install' && id) {
      const abort = new AbortController(); const cancel = () => abort.abort();
      process.on('SIGINT', cancel); process.on('SIGTERM', cancel);
      try { writeTerminalOutput(capabilityText(await installCapabilityAndWait(runtime.harness, id, { signal: abort.signal })) + '\n'); }
      finally { process.off('SIGINT', cancel); process.off('SIGTERM', cancel); }
    } else writeTerminalOutput(await pluginAction(runtime.harness, 'capabilities', [action, id].filter((value): value is string => value !== undefined)) + '\n');
  }));
program.command('skills').description('inspect available skills').command('list').action(() => withRuntime(async runtime => {
  if (runtime.options.trust) await runtime.trust(async () => false);
  const skills = await runtime.harness.listWorkspaceSkills(runtime.options.cwd);
  writeTerminalOutput((skills.map(skill => `${skill.name} (${skill.source})${skill.description ? ` — ${skill.description}` : ''}`).join('\n') || 'No skills available.') + '\n');
}));
program.command('import-sessions').description('import recent Claude Code and Codex sessions').action(() => withRuntime(async runtime => (await import('./session-import/command.js')).runImportSessionsCommand(runtime)));
const sessions = program.command('sessions').description('manage saved conversations');
function listOptions(cmd: Command): Command {
  return cmd.option('--all', 'list across every workspace').option('--archived', 'include archived conversations')
    .option('--limit <n>', 'show at most n conversations', parseLimit).option('--json', 'emit session summaries as JSON');
}
const printSessions = (options: { all?: boolean; archived?: boolean; limit?: number; json?: boolean }) => withSessions(async (runtime, { listSessions }) => {
  const json = options.json ?? program.opts()['json'];
  const output = `${await listSessions(runtime, { ...options, json })}\n`;
  if (json) process.stdout.write(output);
  else writeTerminalOutput(output);
});
listOptions(sessions).action(printSessions);
listOptions(sessions.command('list').description('list saved conversations, newest first')).action(options => printSessions({ ...sessions.opts(), ...options }));
sessions.command('delete <id>').description('delete a saved conversation').action((id: string) => withRuntime(async runtime => {
  await runtime.harness.deleteSession(id); writeTerminalOutput(`Deleted ${id}\n`);
}));
sessions.command('rename <id> <title>').description('rename a saved conversation').action((id: string, title: string) => withRuntime(async runtime => {
  if (!title.trim()) throw new Error('Title must not be empty.');
  await runtime.harness.renameSession({ id, title: title.trim() }); writeTerminalOutput(`Renamed ${id}\n`);
}));
sessions.command('fork <id>').description('fork a saved conversation')
  .option('--turn <n>', 'retain through this zero-based turn', parseTurn).option('--title <title>', 'title for the fork')
  .action((id: string, options: { turn?: number; title?: string }) => withSessions(async (runtime, { forkSession }) => {
    writeTerminalOutput(`${await forkSession(runtime, id, { turnIndex: options.turn, title: options.title })}\n`);
  }));
sessions.command('export <id> [path]').description('export a saved conversation as Markdown or a ZIP archive')
  .option('--zip', 'export a diagnostic ZIP archive')
  .action((id: string, path: string | undefined, options: { zip?: boolean }) => withSessions(async (runtime, { exportSessionZip, exportSessionMarkdown }) => {
    if (!options.zip && !path) throw new Error('A Markdown output path is required. Use --zip for an archive.');
    writeTerminalOutput(`${options.zip ? await exportSessionZip(runtime, id, path) : await exportSessionMarkdown(runtime, id, path!)}\n`);
  }));
sessions.command('import <source> <path>').description('import a local codex or claude-code session').action((source: string, path: string) => withSessions(async (runtime, { importSession }) => {
  if (source !== 'codex' && source !== 'claude-code') throw new Error('Import source must be codex or claude-code.');
  const result = await importSession(runtime, source, path);
  writeTerminalOutput(`${result.id}\t${result.status}\n`);
  for (const issue of result.issues) process.stderr.write(`Import: ${sanitizeTerminalText(issue)}\n`);
}, true));
program.action(async options => {
  if (options.setup) {
    if (options.prompt !== undefined || options.resume || options.continue || options.model || options.json || options.attach.length || options.waitBackground || options.plan || options.agent || options.agentFile.length || options.skillsDir.length || options.addDir.length || options.yolo) throw new Error('--setup cannot be combined with conversation options.');
    await withRuntime(async runtime => (await import('./setup.js')).setup(runtime));
    return;
  }
  if (options.continue && options.resume) throw new Error('Cannot combine --continue with --resume.');
  let piped = '';
  if (!process.stdin.isTTY) {
    const stop = () => process.stdin.destroy(Object.assign(new Error('Input cancelled'), { name: 'AbortError' }));
    process.on('SIGINT', stop); process.on('SIGTERM', stop);
    process.stdin.setEncoding('utf8');
    let bytes = 0;
    try {
      for await (const chunk of process.stdin) {
        bytes += Buffer.byteLength(chunk);
        if (bytes > 8 * 1024 * 1024) throw new Error('Piped input exceeds 8 MiB');
        piped += chunk;
      }
    } finally { process.off('SIGINT', stop); process.off('SIGTERM', stop); }
  }
  const prompt = [options.prompt, piped.trim()].filter(Boolean).join('\n\n');
  const isHeadless = options.prompt !== undefined || !process.stdin.isTTY;
  if (isHeadless && !prompt.trim()) throw new Error('A prompt or nonempty piped input is required. Use -p TEXT or pipe text into coderai.');
  if (!isHeadless && !process.stdout.isTTY) throw new Error('Interactive mode requires terminal stdout. Use -p for redirected output.');
  if (!isHeadless && options.waitBackground) throw new Error('--wait-background requires headless input');
  if (!isHeadless && options.json) throw new Error('--json requires headless input');
  const isGoalPrompt = /^\/goal(?:\s|$)/.test(prompt.trim());
  const isSkillPrompt = /^\/skill:|\s\/[^\s/]+/.test(prompt);
  const mentionsMedia = /\.(?:png|jpe?g|gif|webp|bmp|tiff?|mp3|wav|m4a|ogg|flac|aac|mp4|mov|mkv|webm|avi)\b/i.test(prompt);
  const backgroundEnabled = options.waitBackground === true || Boolean(process.env['KIMI_CODE_BACKGROUND_PRINT_BACKGROUND_MODE']?.trim());
  const disabledTools =
    isHeadless && !options.resume && !options.continue && !options.agent && process.env['CODERAI_HEADLESS_ALL_TOOLS'] !== '1'
      ? [
          'TodoList',
          'AskUserQuestion',
          'Agent',
          'AgentSwarm',
          'NotifyUser',
          'CronCreate',
          'CronList',
          'CronDelete',
          'FetchURL',
          'WaitFor',
          ...(backgroundEnabled ? [] : ['TaskList', 'TaskOutput', 'TaskStop']),
          ...(options.plan ? [] : ['ExitPlanMode']),
          ...(isGoalPrompt ? [] : ['CreateGoal', 'GetGoal', 'UpdateGoal', 'SetGoalBudget']),
          ...(isSkillPrompt || options.skillsDir.length ? [] : ['Skill']),
          ...(options.attach.length || mentionsMedia ? [] : ['ReadMediaFile']),
        ]
      : undefined;
  const runtime = await createRuntime({ interactive: !isHeadless, disabledTools, cwd: options.cwd ?? process.cwd(), model: options.model, resume: options.resume, yolo: options.yolo, trust: options.trust, plan: options.plan, agent: options.agent, agentFiles: options.agentFile, skillDirs: options.skillsDir, additionalDirs: options.addDir, attachments: options.attach });
  const forceExit = () => { process.stderr.write('Shutdown timed out\n'); process.exit(130); };
  try {
    if (options.continue) {
      runtime.options.resume = await (await import('./session-selection.js')).latestSessionId(runtime.harness, runtime.options.cwd);
      if (!runtime.options.resume) process.stderr.write('No saved conversation in this workspace; starting a new one.\n');
    }
    if (isHeadless) {
      await runtime.trust(async () => false);
      process.exitCode = await (await import('./headless.js')).headless(runtime, prompt, options.json === true, options.waitBackground === true);
    } else await (await import('./tui/app.js')).interactive(runtime);
  } finally {
    const timer = setTimeout(forceExit, 8000); timer.unref();
    try { await runtime.close(); }
    finally { clearTimeout(timer); }
  }
});
void program.parseAsync().catch(error => {
  const cancelled = error instanceof Error && error.name === 'AbortError';
  process.exitCode = cancelled ? 130 : 1;
  const message = cancelled ? 'Cancelled.' : error instanceof Error ? error.message : String(error);
  process.stderr.write(`coderai: ${sanitizeTerminalText(message)}\n`);
});
