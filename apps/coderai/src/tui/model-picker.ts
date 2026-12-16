import type { Runtime } from '../runtime.js';
import type { TerminalView } from './view.js';
import { CHATGPT_CONTEXT_BUDGET, availableName, contextTokens, liveCatalog, unsavedModels } from '../setup-models.js';
import { setModel } from '../config-commands.js';
import { setup } from '../setup.js';

export async function configureModels(runtime: Runtime, view: TerminalView): Promise<void> {
  try { await view.suspend(() => setup(runtime)); }
  catch (error) { if (!(error instanceof Error) || error.name !== 'AbortError') throw error; }
  await runtime.session?.reloadSession();
}

const livePrefix = '\0live:';

async function browseModels(runtime: Runtime, view: TerminalView, provider?: string) {
  const config = await runtime.harness.getConfig({ reload: true });
  const providers = provider ? (config.providers[provider] ? { [provider]: config.providers[provider] } : {}) : config.providers;
  view.setStatus?.('Checking for new models…');
  const catalog = await liveCatalog(providers);
  for (const entry of catalog) {
    if (entry.error) view.notice?.(`${entry.provider} · ${entry.error}`, 'Saved models remain available.');
  }
  const fresh = unsavedModels(catalog, config.models ?? {});
  const options = fresh.map(({ provider: id, model }, index) => ({
    value: livePrefix + index, label: model.id,
    description: [id, 'Available · save and switch', model.context ? `${model.context.toLocaleString()} tokens` : '', ...model.capabilities].filter(Boolean).join(' · '),
  }));
  async function resolve(selection: string) {
    if (!selection.startsWith(livePrefix)) return selection;
    const item = fresh[Number(selection.slice(livePrefix.length))];
    if (!item) return '';
    const { model, provider: id } = item;
    const alias = availableName(model.id, config.models ?? {});
    const budget = model.context ?? (config.providers[id]?.type === 'chatgpt' ? CHATGPT_CONTEXT_BUDGET : undefined);
    for (;;) {
      const value = await view.ask(`Save ${alias} and switch · context limit in tokens${!model.context && budget ? ' (estimate)' : ''}`, 'Enter save · Esc cancel', budget?.toString() ?? '');
      if (!value) return '';
      const size = contextTokens(value);
      if (Number.isSafeInteger(size) && size > 0) {
        await setModel(runtime, alias, id, model.id, String(size), model.capabilities.join(','), 'add', () => {});
        await runtime.session?.reloadSession();
        return alias;
      }
      view.notice('Use a positive token count, such as 128000 or 128k.');
    }
  }
  return { catalog, options, resolve, config };
}

export async function chooseSecondaryAlias(runtime: Runtime, view: TerminalView): Promise<string> {
  const { config, options, resolve } = await browseModels(runtime, view);
  const current = config.secondaryModel?.defaultModel ?? config.secondaryModel?.model;
  const saved = Object.entries(config.models ?? {}).filter(([alias]) => !alias.startsWith('__'));
  if (!saved.length && !options.length) { view.message('No models available. Use /setup.'); return ''; }
  const selection = await view.chooseSearchable('Default subagent model', [
    ...saved.map(([alias, model]) => ({ value: alias, label: `${alias}${alias === current ? ' (current)' : ''}`, description: `${model.provider} · ${model.model}` })),
    ...options,
  ]);
  return resolve(selection);
}

export async function chooseModel(runtime: Runtime, view: TerminalView): Promise<void> {
  for (;;) {
    const config = await runtime.harness.getConfig();
    const models = Object.entries(config.models ?? {});
    const providerIds = [...new Set([...Object.keys(config.providers ?? {}), ...models.map(([, model]) => model.provider)])].sort();
    const providerName = (id: string) => {
      if (config.providers[id]?.type === 'chatgpt') return 'ChatGPT · Codex';
      const name = id === '__kimi_env__' ? config.providers[id]?.type ?? id : id;
      return ({ openai: 'OpenAI', anthropic: 'Anthropic', deepseek: 'DeepSeek', meta: 'Meta', google: 'Google', 'google-genai': 'Google', kimi: 'Kimi' } as Record<string, string>)[name.toLowerCase()] ?? name;
    };
    const provider = await view.chooseSearchable('Choose a provider:', [
      ...providerIds.map(id => ({ value: id, label: providerName(id), description: `${models.filter(([, model]) => model.provider === id).length} configured models` })),
      { value: '\0setup', label: 'Add provider or model…', description: 'Open guided setup, then return here', pinned: true },
    ]);
    if (!provider) return;
    if (provider === '\0setup') { await configureModels(runtime, view); continue; }
    const browse = await browseModels(runtime, view, provider);
    const [catalog] = browse.catalog;
    const listed = catalog && !catalog.error ? new Set(catalog.models.map(item => item.id)) : undefined;
    const saved = Object.entries(browse.config.models ?? {}).filter(([, model]) => model.provider === provider);
    const current = (await runtime.session!.getStatus()).model;
    let selected = await view.chooseSearchable(`Choose a model from ${providerName(provider)}:`, [
      ...saved.map(([alias, model]) => ({
        value: alias,
        label: `${alias === current ? '[current] ' : ''}${model.displayName || model.model}`,
        description: [
          alias === current ? 'Current' : '',
          listed && !listed.has(model.model) ? 'Saved · absent from latest list' : '',
          alias === model.model ? '' : `Alias: ${alias}`,
          model.maxContextSize ? `Context: ${model.maxContextSize.toLocaleString()}` : '',
          model.capabilities?.includes('image_in') ? 'Images' : '',
          model.capabilities?.includes('thinking') ? 'Thinking' : '',
          model.capabilities?.includes('video_in') ? 'Video' : '',
          model.capabilities?.includes('audio_in') ? 'Audio' : '',
          model.capabilities?.includes('dynamically_loaded_tools') ? 'Tool Select' : '',
        ].filter(Boolean).join(' · '),
      })),
      ...browse.options,
      { value: '\0setup', label: 'Add provider or model…', description: 'Open guided setup', pinned: true },
      { value: '\0back', label: 'Back to providers', pinned: true },
    ]);
    if (!selected) return;
    if (selected === '\0back') continue;
    if (selected === '\0setup') { await configureModels(runtime, view); continue; }
    selected = await browse.resolve(selected);
    if (!selected) return;
    await runtime.validateModel(selected);
    await runtime.session!.setModel(selected);
    const model = (await runtime.harness.getConfig()).models?.[selected];
    view.message(`Model: ${model?.displayName || model?.model || selected}`);
    return;
  }
}
