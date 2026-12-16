import { connectChatGPT, disconnectChatGPT, readChatGPTAccount } from '@coderai/agent-core-v2/llm-adapter/provider/codex-client';
import chalk from 'chalk';
import type { Runtime } from './runtime.js';
import { ambientProviderCredentials, importProviders, refreshProviders, removeProvider, setDefaultModel, setModel, setProvider } from './config-commands.js';
import { CHATGPT_CONTEXT_BUDGET, availableName, contextTokens, discoverProviderModels, liveCatalog, unsavedModels, type DiscoveredModel } from './setup-models.js';
import { terminalPrompt, SetupCancelled, singleLine, type Prompt, type SetupOption } from './setup-terminal.js';
import { colors, loadTheme } from './tui/theme.js';
import { compactPath } from './tui/welcome.js';

const presets = [
  { name: 'OpenAI API · pay per use', id: 'openai', type: 'openai_responses', url: 'https://api.openai.com/v1', key: 'OPENAI_API_KEY' },
  { name: 'Anthropic', id: 'anthropic', type: 'anthropic', url: 'https://api.anthropic.com', key: 'ANTHROPIC_API_KEY' },
  { name: 'DeepSeek', id: 'deepseek', type: 'openai', url: 'https://api.deepseek.com', key: 'DEEPSEEK_API_KEY' },
  { name: 'Google Gemini', id: 'google', type: 'google-genai', url: 'https://generativelanguage.googleapis.com', key: 'GOOGLE_API_KEY' },
  { name: 'Meta / OpenAI-compatible', id: 'meta', type: 'openai', url: '', key: 'META_API_KEY' },
  { name: 'Custom provider', id: '', type: '', url: '', key: '' },
  { name: 'Amazon Bedrock', id: 'bedrock', type: 'bedrock', url: '', key: 'AWS_BEARER_TOKEN_BEDROCK' },
  { name: 'Google Vertex AI', id: 'vertex', type: 'vertexai', url: '', key: 'VERTEXAI_API_KEY' },
  { name: 'ChatGPT · sign in with OpenAI', id: 'chatgpt', type: 'chatgpt', url: '', key: '' },
];
const protocols = [
  { label: 'OpenAI Chat Completions', description: 'openai · also used by DeepSeek and compatible services', type: 'openai' },
  { label: 'OpenAI Responses', description: 'openai_responses', type: 'openai_responses' },
  { label: 'Anthropic Messages', description: 'anthropic', type: 'anthropic' },
  { label: 'Google Gemini', description: 'google-genai', type: 'google-genai' },
  { label: 'Kimi', description: 'kimi', type: 'kimi' },
  { label: 'Google Vertex AI', description: 'vertexai', type: 'vertexai' },
  { label: 'Amazon Bedrock', description: 'bedrock', type: 'bedrock' },
];
const nameError = (value: string) => /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(value) && !value.startsWith('__') ? '' : 'Use letters, numbers, hyphens, or underscores; start with a letter or number.';
const note = (text: string) => process.stdout.write(`  ${singleLine(text)}\n`);
const failure = (text: string) => process.stderr.write(`  ${chalk.hex(colors.warning)('!')} ${singleLine(text)}\n`);
const visibleEntries = <T>(entries: Record<string, T>) => Object.entries(entries).filter(([id]) => !id.startsWith('__'));
async function ask(prompt: Prompt, label: string, fallback = '', validate: (value: string) => string = value => value ? '' : 'This field is required.', secret = false): Promise<string> {
  for (;;) {
    const value = (await prompt(`  ${label}${fallback ? chalk.hex(colors.textMuted)(` [${singleLine(fallback)}]`) : ''}: `, secret)).trim() || fallback;
    const error = validate(value);
    if (!error) return value;
    failure(error);
  }
}
async function menu(prompt: Prompt, title: string, options: (string | SetupOption)[], initial = 0, back = 'Back'): Promise<number> {
  const items = options.map(item => typeof item === 'string' ? { label: item } : item);
  if (prompt.select) return prompt.select(title, items, initial, back);
  process.stdout.write(`\n${title}\n${items.map((item, i) => `  ${i + 1}. ${singleLine(item.label)}${item.description ? ` — ${singleLine(item.description)}` : ''}`).join('\n')}\n  0. ${back}\n`);
  for (;;) {
    const value = (await prompt(`Choose a number [${initial + 1}]: `)).trim() || String(initial + 1);
    if (/^\d+$/.test(value) && Number(value) <= items.length) return Number(value);
    failure('Enter one of the listed numbers.');
  }
}
async function capabilities(prompt: Prompt, initial: string[]): Promise<string> {
  const selected = new Set(initial);
  const options = [
    { label: 'Image input', value: 'image_in' },
    { label: 'Video input', value: 'video_in' },
    { label: 'Thinking / reasoning', value: 'thinking' },
    { label: 'Audio input', value: 'audio_in' },
    { label: 'Tool Select', value: 'dynamically_loaded_tools' },
  ];
  for (;;) {
    const choice = await menu(prompt, 'Model capabilities · select to toggle', [
      { label: 'Done', description: selected.size ? [...selected].join(', ') : 'Text only · no optional capabilities' },
      ...options.map(option => ({ label: `${selected.has(option.value) ? '[x]' : '[ ]'} ${option.label}` })),
    ]);
    if (!choice) throw new SetupCancelled();
    if (choice === 1) return [...selected].join(',');
    const value = options[choice - 2]!.value;
    selected.has(value) ? selected.delete(value) : selected.add(value);
  }
}
async function cancellable<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  try { return await run(controller.signal); }
  finally { process.off('SIGINT', cancel); process.off('SIGTERM', cancel); }
}

export async function runSetup(runtime: Runtime, prompt: Prompt, discover = discoverProviderModels): Promise<void> {
  const configPath = compactPath(singleLine(runtime.harness.configPath), Math.max(1, (process.stdout.columns || 80) - 3));
  process.stdout.write(`\n  ${chalk.hex(colors.primary).bold('CoderAI')} ${chalk.bold('Setup')}\n  ${chalk.hex(colors.textMuted)(configPath)}\n`);
  note('Esc goes back · Ctrl+C exits · changes save after each completed step');

  const addModel = async (providerID?: string, forceDefault = false, initial?: DiscoveredModel) => {
    const config = await runtime.harness.getConfig();
    const providers = visibleEntries(config.providers);
    if (!providers.length) { note('Add a provider to connect your first model.'); await addProvider(); return; }
    if (!providerID) {
      const choice = await menu(prompt, 'Add model · choose a provider', providers.map(([id, provider]) => ({ label: id, description: provider.type })));
      if (!choice) return;
      providerID = providers[choice - 1]![0];
    }
    const provider = config.providers[providerID]!;
    let model = initial;
    let autoBrowse = provider.type === 'chatgpt';
    while (!model && !ambientProviderCredentials(provider.type)) {
      const source = autoBrowse ? 1 : await menu(prompt, `Add model · ${providerID}`, [
        { label: 'Browse models from provider', description: 'Load available model IDs using your configured credentials' },
        { label: 'Enter a model ID manually', description: 'Works offline or when model discovery is unavailable' },
      ]);
      if (!source) return;
      if (source === 2) break;
      note('Loading available models…');
      let models: DiscoveredModel[];
      autoBrowse = false;
      try {
        models = await cancellable(async signal => {
          if (provider.source?.['kind'] !== 'apiJson') return discover(provider, signal);
          const [catalog] = await liveCatalog({ [providerID!]: provider }, signal);
          if (!catalog || catalog.error) throw new Error(catalog?.error ?? 'No registry models available.');
          return catalog.models;
        });
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') throw error;
        failure(error instanceof Error ? error.message : 'Could not load models.');
        continue;
      }
      if (!models.length) { note('No models were returned. Enter a model ID manually or try another provider.'); continue; }
      const choice = await menu(prompt, `Available models · ${providerID}`, [
        ...models.map(item => ({ label: item.id, description: [item.name !== item.id ? item.name : '', item.context ? `${item.context.toLocaleString('en-US')} tokens` : provider.type === 'chatgpt' ? 'Editable context budget' : 'Context limit required'].filter(Boolean).join(' · ') })),
        { label: 'Enter a model ID manually' },
      ]);
      if (!choice) continue;
      if (choice <= models.length) model = models[choice - 1];
      break;
    }
    const modelID = model?.id ?? await ask(prompt, 'Model ID from your provider', '', value => value && !/[\x00-\x1f\x7f-\x9f]/.test(value) ? '' : 'Enter a model ID without control characters.');
    const suggested = availableName(modelID, config.models ?? {});
    const saved = visibleEntries(config.models ?? {}).find(([, entry]) => entry.provider === providerID && entry.model === modelID);
    if (model && saved) {
      const use = await menu(prompt, 'Already configured', [`Use ${saved[0]} as default`, 'Save another alias']);
      if (!use) return;
      if (use === 1) { await setDefaultModel(runtime, saved[0]); return; }
    }
    if (model && provider.type === 'chatgpt') {
      const size = model.context ?? CHATGPT_CONTEXT_BUDGET;
      const choice = await menu(prompt, `ChatGPT · ${model.id}`, [
        { label: 'Save and use as default', description: `${suggested} · ${size.toLocaleString('en-US')} tokens${model.context ? '' : ' · estimated budget'}` },
        ...(!forceDefault ? [{ label: 'Save without changing default' }] : []),
        { label: 'Customize alias, context and capabilities' },
      ], !forceDefault && config.defaultModel ? 1 : 0);
      if (!choice) return;
      if (choice === 1 || (!forceDefault && choice === 2)) {
        await setModel(runtime, suggested, providerID, modelID, String(size), model.capabilities.join(','));
        if (choice === 1) await setDefaultModel(runtime, suggested);
        return;
      }
    }
    const alias = await ask(prompt, 'Model alias', suggested, value => nameError(value) || (config.models?.[value] ? 'That alias already exists. Choose another name.' : ''));
    note(model?.context ? 'Context limit supplied by the provider; press Enter to keep it.' : 'Enter the context limit from your provider (for example 128000 or 128k).');
    const context = await ask(prompt, 'Context limit in tokens', model?.context ? String(model.context) : '', value => Number.isSafeInteger(contextTokens(value)) && contextTokens(value) > 0 ? '' : 'Enter a positive whole token count, such as 128000, 128k, or 1m.');
    const caps = await capabilities(prompt, model?.capabilities ?? []);
    await setModel(runtime, alias, providerID, modelID, String(contextTokens(context)), caps);
    if (forceDefault) await setDefaultModel(runtime, alias);
    else {
      const makeDefault = await menu(prompt, 'Use this model by default?', [
        { label: 'Yes, use this model', description: alias },
        { label: 'Keep the current default', description: config.defaultModel || 'Leave the default unset' },
      ], config.defaultModel ? 1 : 0);
      if (makeDefault === 1) await setDefaultModel(runtime, alias);
    }
  };

  const configureProvider = async (id: string, type: string, defaultUrl: string, defaultKeyEnv: string, provider?: Awaited<ReturnType<Runtime['harness']['getConfig']>>['providers'][string]) => {
    const ambient = ambientProviderCredentials(type);
    const normalizeURL = (value: string) => value.match(/^\[[^\]]+\]\((https?:\/\/[^)]+)\)$/)?.[1] ?? value;
    const url = normalizeURL(await ask(prompt, ambient ? 'API base URL (optional, use default to clear)' : 'API base URL', defaultUrl, value => {
      if (ambient && (!value || value === 'default')) return '';
      try {
        const parsed = new URL(normalizeURL(value));
        if (['https:', 'http:'].includes(parsed.protocol) && !parsed.username && !parsed.password && !parsed.hash && !parsed.search) return '';
      } catch { /* Show the same validation message for malformed URLs. */ }
      return 'Use an HTTP(S) base URL without credentials, query parameters, or fragments.';
    }));
    if (!provider && type === 'openai_responses' && defaultUrl && new URL(url).origin !== new URL(defaultUrl).origin) {
      type = 'openai';
      defaultKeyEnv = `${id.toUpperCase().replaceAll('-', '_')}_COMPAT_API_KEY`;
      note('Custom host · using Chat Completions. For Responses, choose Custom provider.');
    }
    const oldOrigin = provider?.baseUrl && URL.canParse(provider.baseUrl) ? new URL(provider.baseUrl).origin : undefined;
    const changedHost = provider && !ambient && new URL(url).origin !== oldOrigin;
    if (changedHost) note('The host changed. Select credentials for the new host.');
    const inline = { label: 'Enter an API key', description: 'Input hidden · stored unencrypted in your local configuration', value: 'inline' };
    const variable = { label: 'Use an environment variable', description: 'Store only the variable name in your configuration', value: 'env' };
    const options = [
      ...(provider && !changedHost ? [{ label: 'Keep current credentials', value: 'keep' }] : []),
      ...(ambient ? [{ label: `Use ${ambient}`, value: 'ambient' }] : []),
      ...(provider && !ambient ? [variable, inline] : [inline, variable]),
    ];
    const auth = options[(await menu(prompt, provider ? 'Credentials' : 'API key · choose how to save it', options)) - 1]?.value;
    if (!auth) return false;
    let env = auth === 'keep' ? provider?.apiKeyEnv ?? (ambient ? '' : defaultKeyEnv) : '';
    let key = auth === 'keep' ? provider?.apiKey || undefined : undefined;
    if (auth === 'inline') {
      key = await ask(prompt, 'API key (input hidden)', '', value => value && !/[\x00-\x20\x7f]/.test(value) ? '' : 'Enter a nonempty API key without whitespace.', true);
    } else if (auth === 'env') {
      const suggestion = changedHost ? '' : provider?.apiKeyEnv || defaultKeyEnv || `${id.toUpperCase().replaceAll('-', '_')}_API_KEY`;
      env = await ask(prompt, 'Environment variable name', suggestion, value => /^[A-Za-z_][A-Za-z0-9_]*$/.test(value) ? '' : 'Enter an API key environment variable name.');
    }
    const cloud = type === 'bedrock' ? {
      region: await ask(prompt, 'AWS region (optional, defaults to AWS_REGION)', provider?.env?.['AWS_REGION'] ?? '', () => '') || undefined,
      profile: await ask(prompt, 'AWS profile (optional, defaults to AWS_PROFILE)', provider?.env?.['AWS_PROFILE'] ?? '', () => '') || undefined,
    } : type === 'vertexai' ? {
      project: await ask(prompt, 'Google Cloud project (optional)', provider?.project ?? '', () => '') || undefined,
      location: await ask(prompt, 'Google Cloud location (optional)', provider?.location ?? '', () => '') || undefined,
    } : {};
    await setProvider(runtime, id, type, url === 'default' ? '' : url, env, key, provider ? 'update' : 'add', cloud);
    if (env && !process.env[env]?.trim()) note(`${env} is not set in this terminal. You can enter a model manually now and set the variable before chatting.`);
    return true;
  };

  let chatgptPlan: string | null | undefined;
  const signIn = async (existing?: string) => {
    note('ChatGPT uses the Codex allowance on your OpenAI account. Plan limits and credit charges may apply.');
    note('Requires the official Codex CLI. Sign-in is stored separately under your CoderAI home.');
    const method = await menu(prompt, 'Connect ChatGPT', [
      { label: 'Continue in a browser', description: 'Open the sign-in link on this computer' },
      { label: 'Use a device code', description: 'For SSH or a remote computer' },
    ]);
    if (!method) return;
    note('Waiting for ChatGPT sign-in · Ctrl+C to cancel');
    const account = await cancellable(signal => connectChatGPT(method === 1 ? 'chatgpt' : 'chatgptDeviceCode', note, signal));
    chatgptPlan = account.planType ?? 'Codex';
    note(`ChatGPT connected · ${chatgptPlan}`);
    const { providers } = await runtime.harness.getConfig({ reload: true });
    const id = existing ?? Object.keys(providers).find(key => !key.startsWith('__') && providers[key]?.type === 'chatgpt') ?? availableName('chatgpt', providers);
    if (!providers[id]) await runtime.harness.setConfig({ providers: { [id]: { type: 'chatgpt' } } });
    await addModel(id);
  };

  const addProvider = async () => {
    const choice = await menu(prompt, 'Add provider · choose a service', presets.map(p => ({ label: p.name, description: p.type === 'chatgpt' ? 'Use your ChatGPT plan through Codex' : p.url || ambientProviderCredentials(p.type) || 'Bring your own API endpoint' })));
    if (!choice) return;
    const preset = presets[choice - 1]!;
    if (preset.type === 'chatgpt') return signIn();
    if (preset.id === 'openai') note('OpenAI API calls are billed separately. For plan usage choose ChatGPT.');
    const config = await runtime.harness.getConfig();
    const id = await ask(prompt, 'Provider ID', preset.id ? availableName(preset.id, config.providers) : '', value => nameError(value) || (config.providers[value] ? 'That provider already exists. Choose another ID or add a model to the existing provider.' : ''));
    let type = preset.type;
    if (!type) {
      const protocol = await menu(prompt, 'API protocol', protocols);
      if (!protocol) return;
      type = protocols[protocol - 1]!.type;
    } else if (preset.id !== 'openai') note(`API protocol: ${type} · selected for ${preset.name}`);
    if (!await configureProvider(id, type, preset.url, preset.key)) return;
    const next = await menu(prompt, `Provider ${id} is ready · next step`, [
      { label: 'Select and add a model now', description: 'Make this provider available in the default-model picker' },
      { label: 'Return to setup', description: 'Keep the provider and add a model later' },
    ]);
    if (next === 1) await addModel(id);
  };

  const manageProvider = async () => {
    const config = await runtime.harness.getConfig();
    const providers = visibleEntries(config.providers);
    if (!providers.length) { note('No providers configured.'); return; }
    const selected = await menu(prompt, 'Manage providers', providers.map(([id, provider]) => ({ label: id, description: provider.type })));
    if (!selected) return;
    const [id, provider] = providers[selected - 1]!;
    const chatgpt = provider.type === 'chatgpt';
    const action = await menu(prompt, `Provider ${id}`, chatgpt
      ? ['Connect and browse ChatGPT models', 'Remove provider and its models', 'Sign out of ChatGPT']
      : ['Edit endpoint and credentials', 'Remove provider and its models']);
    if (!action) return;
    if (action === 2) {
      const aliases = Object.entries(config.models ?? {}).filter(([, model]) => model.provider === id).map(([alias]) => alias);
      if (chatgpt) note('Removing aliases keeps the Codex sign-in. Use Sign out first to disconnect this account.');
      note(`This removes ${id} and ${aliases.length} model(s): ${aliases.join(', ') || '(none)'}.`);
      if (await menu(prompt, 'Remove this provider?', ['Keep provider', 'Remove provider'], 0) === 2) await removeProvider(runtime, id);
      return;
    }
    if (chatgpt) {
      if (action === 1) await signIn(id);
      else if (await menu(prompt, 'Sign out for all CoderAI ChatGPT models?', ['Stay signed in', 'Sign out']) === 2) {
        await disconnectChatGPT();
        chatgptPlan = null;
        note('Signed out. Saved aliases are unchanged.');
      }
      return;
    }
    if (provider.oauth) { note('This provider is managed by OAuth. Reconnect it through its source.'); return; }
    const protocol = await menu(prompt, 'API protocol', protocols, Math.max(0, protocols.findIndex(item => item.type === provider.type)));
    if (!protocol) return;
    const type = protocols[protocol - 1]!.type;
    const preset = presets.find(item => item.id === id && item.type === type) ??
      (type === 'openai' ? { key: 'OPENAI_API_KEY' } : presets.find(item => item.type === type));
    await configureProvider(id, type, provider.baseUrl ?? '', preset?.key ?? '', provider);
  };

  const editModel = async () => {
    const config = await runtime.harness.getConfig();
    const models = visibleEntries(config.models ?? {});
    if (!models.length) { note('No models configured.'); return; }
    const selected = await menu(prompt, 'Edit model', models.map(([alias, model]) => ({ label: alias, description: `${model.provider} / ${model.model}` })));
    if (!selected) return;
    const [alias, model] = models[selected - 1]!;
    const modelID = await ask(prompt, 'Model ID', model.model, value => value && !/[\x00-\x1f\x7f-\x9f]/.test(value) ? '' : 'Enter a model ID without control characters.');
    const context = await ask(prompt, 'Context limit in tokens', String(model.maxContextSize), value => Number.isSafeInteger(contextTokens(value)) && contextTokens(value) > 0 ? '' : 'Enter a positive whole token count.');
    const caps = await capabilities(prompt, model.capabilities ?? []);
    await setModel(runtime, alias, model.provider, modelID, String(contextTokens(context)), caps, 'update');
  };

  for (;;) {
    // A configuration read failure cannot be corrected by reprinting the same menu.
    const config = await runtime.harness.getConfig();
    try {
      const providers = visibleEntries(config.providers);
      const models = visibleEntries(config.models ?? {});
      process.stdout.write(`\n  ${chalk.hex(colors.textMuted)('─'.repeat(Math.max(1, Math.min(64, (process.stdout.columns || 80) - 4))))}\n`);
      note(`${providers.length} provider${providers.length === 1 ? '' : 's'} · ${models.length} model${models.length === 1 ? '' : 's'} · Default: ${config.defaultModel || 'not set'}`);
      if (process.env['CODERAI_MODEL_NAME'] || process.env['KIMI_MODEL_NAME']) failure('A model environment override takes priority over the saved default. Check the active provider before sending a prompt.');
      const current = config.defaultModel ? config.models?.[config.defaultModel] : undefined;
      const active = current && config.providers[current.provider];
      const missingKey = active?.apiKeyEnv && !process.env[active.apiKeyEnv]?.trim();
      if (missingKey) failure(`Set ${active.apiKeyEnv} before chatting, or update provider credentials.`);
      if (chatgptPlan === undefined && providers.some(([, provider]) => provider.type === 'chatgpt')) {
        try { chatgptPlan = (await cancellable(readChatGPTAccount)).planType ?? 'Codex'; }
        catch (error) {
          if (error instanceof Error && error.name === 'AbortError') throw error;
          chatgptPlan = null;
          failure(error instanceof Error ? error.message : 'Could not verify ChatGPT sign-in.');
        }
      }
      const needsLogin = active?.type === 'chatgpt' && !chatgptPlan;
      if (needsLogin) failure('Choose Connect ChatGPT to use the saved default.');
      const ready = !!active && !missingKey && !needsLogin;
      const step = !providers.length ? 0 : !models.length ? 1 : !active ? 2 : 3;
      const stages = ['Connect', 'Select model', 'Set default'];
      const progress = stages.map((label, index) => index < step ? chalk.hex(colors.success)(`✓ ${label}`) : index === step ? chalk.bold(`› ${label}`) : chalk.hex(colors.textMuted)(label));
      process.stdout.write(`  ${progress.join('   ')}\n`);
      const action = await menu(prompt, ready ? 'Setup · Manage connections' : 'Setup · Get started', [
        { section: 'Connection & default', label: 'Add a provider', description: 'OpenAI API, ChatGPT, Anthropic, Google or another service' },
        { label: 'Add a model', description: 'Browse provider models or enter a model ID' },
        { label: 'Choose default model', description: config.defaultModel ? `Current: ${config.defaultModel}` : 'Choose the model used for new conversations' },
        { label: 'Connect ChatGPT', description: 'Sign in with OpenAI · uses your Codex allowance' },
        { section: 'Manage', label: 'Manage providers', description: 'Edit credentials and endpoints, or remove a provider' },
        { label: 'Edit a model', description: 'Change an existing model ID, context limit, or capabilities' },
        { label: 'Import provider registry', description: 'Import or replace providers and models from an api.json URL' },
        { label: 'Refresh models', description: 'Check live providers and apply configured registry updates' },
        { section: 'Other settings', label: 'Configure web search', description: 'Connect a custom Moonshot-compatible search endpoint with an API key' },
        { label: 'View configuration', description: 'Review credentials and model aliases' },
      ], needsLogin ? 3 : missingKey ? 4 : step === 3 ? 0 : step, 'Finish setup');
      if (!action) {
        if (needsLogin) note('ChatGPT sign-in required. Run coderai --setup to reconnect.');
        else if (missingKey) note(`Setup saved. Set ${active.apiKeyEnv} before chatting.`);
        else note(ready ? 'Setup saved. Run coderai to start a conversation.' : 'Setup closed. Run coderai --setup to select a default model before chatting.');
        return;
      }
      if (action === 1) await addProvider();
      else if (action === 2) await addModel();
      else if (action === 5) await manageProvider();
      else if (action === 6) await editModel();
      else if (action === 7) {
        const url = await ask(prompt, 'Registry URL');
        const keyEnv = await ask(prompt, 'API key environment variable (blank for a public registry)', '', value => !value || /^[A-Za-z_][A-Za-z0-9_]*$/.test(value) ? '' : 'Enter an environment variable name.');
        await importProviders(runtime, url, keyEnv || undefined);
      }
      else if (action === 4) await signIn();
      else if (action === 8) await refreshProviders(runtime);
      else if (action === 9) {
        const existing = config.services?.moonshotSearch;
        const baseUrl = await ask(prompt, 'Search endpoint URL', existing?.baseUrl ?? '', value => {
          try {
            const url = new URL(value);
            return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.hash
              ? '' : 'Use an HTTP(S) endpoint without embedded credentials or a fragment.';
          } catch { return 'Enter an absolute HTTP(S) endpoint URL.'; }
        });
        const apiKey = await ask(prompt, existing?.apiKey ? 'Search API key (blank keeps saved key)' : 'Search API key', '', value => value || existing?.apiKey ? '' : 'Enter a search API key.', true);
        await runtime.harness.setConfig({ services: { moonshotSearch: { baseUrl, apiKey: apiKey || existing?.apiKey } } });
        note('Web search configuration saved.');
      }
      else if (action === 3) {
        if (!providers.length) { note('Connect a provider, then select its model.'); await addProvider(); continue; }
        const missing = providers.filter(([id]) => !models.some(([, model]) => model.provider === id));
        const connected = providers.filter(([id]) => models.some(([, model]) => model.provider === id));
        if (connected.length) note('Checking for new models…');
        const live = await cancellable(signal => liveCatalog(Object.fromEntries(connected), signal));
        for (const entry of live) if (entry.error) failure(`${entry.provider} · ${entry.error} Saved models remain available.`);
        const available = unsavedModels(live, config.models ?? {});
        const options = [
          ...models.map(([alias, model]) => ({ label: `${alias}${alias === config.defaultModel ? '  ✓ current' : ''}`, description: `${model.provider} / ${model.model}` })),
          ...missing.map(([id]) => ({ label: `${id} · add a model`, description: 'Provider connected · no models configured yet' })),
          { label: 'Add another model', description: 'Choose from any configured provider' },
          ...available.map(({ provider, model }) => ({ label: model.id, description: `${provider} · available to add` })),
        ];
        const choice = await menu(prompt, 'Default model', options, Math.max(0, models.findIndex(([alias]) => alias === config.defaultModel)));
        if (choice && choice <= models.length) await setDefaultModel(runtime, models[choice - 1]![0]);
        else if (choice) {
          const item = available[choice - models.length - missing.length - 2];
          await addModel(item?.provider ?? missing[choice - models.length - 1]?.[0], true, item?.model);
        }
      } else {
        note('Providers');
        if (!providers.length) note('  No providers configured.');
        for (const [id, provider] of providers) {
          const keyStatus = provider.type === 'chatgpt' ? (chatgptPlan ? `Connected · ${chatgptPlan}` : 'Sign-in required') : provider.apiKey ? 'API key saved' : provider.apiKeyEnv ? `${provider.apiKeyEnv} (${process.env[provider.apiKeyEnv]?.trim() ? 'set' : 'not set'})` : 'environment / default credentials';
          note(`  ${id} · ${provider.type} · ${keyStatus}`);
        }
        note('Models');
        if (!models.length) note('  No models configured. Add one to start chatting.');
        for (const [alias, model] of models) note(`  ${alias} · ${model.provider} / ${model.model} · ${model.maxContextSize.toLocaleString('en-US')} tokens${alias === config.defaultModel ? ' · DEFAULT' : ''}`);
        for (const [id] of providers.filter(([id]) => !models.some(([, model]) => model.provider === id))) note(`  ${id} has no models yet. Choose Add a model to finish connecting it.`);
      }
    } catch (error) {
      if (error instanceof SetupCancelled) { note('Step cancelled. Completed changes are saved.'); continue; }
      if (error instanceof Error && (error.name === 'AbortError' || error.name === 'ExitPromptError')) throw error;
      failure(error instanceof Error ? error.message : String(error));
    }
  }
}

export async function setup(runtime: Runtime): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('--setup requires an interactive terminal.');
  const previousUmask = process.umask(0o077);
  let prompt: Prompt | undefined;
  try { await loadTheme(runtime.harness.homeDir); prompt = terminalPrompt(runtime.harness.homeDir); await runSetup(runtime, prompt); }
  finally { prompt?.dispose?.(); process.stdout.write('\x1b[?25h'); process.umask(previousUmask); }
}
