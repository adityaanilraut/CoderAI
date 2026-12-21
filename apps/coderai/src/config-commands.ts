import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { DEFAULT_MODEL_CONTEXT_SIZE } from '@coderai/core/model-context';
import type { ProviderType } from '@coderai/sdk';
import type { Runtime } from './runtime.js';
import { browseModelCatalog, refreshModelCatalog, unsavedModels } from './model-catalog.js';
import { writeTerminalOutput } from './tui/sanitize.js';

const execFileAsync = promisify(execFile);
const providerTypes: readonly string[] = ['openai', 'openai_responses', 'anthropic', 'google-genai', 'vertexai', 'bedrock'];

function validName(name: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name) || name.startsWith('__')) throw new Error(`Invalid configuration name: ${name}`);
}

/** Diagnostics never print provider credentials or contact a model service. */
export async function doctor(runtime: Runtime, output: (text: string) => void = text => { writeTerminalOutput(text); }, failure: (text: string) => void = text => { writeTerminalOutput(text, process.stderr); }): Promise<number> {
  let failures = 0;
  output(`CoderAI home: ${runtime.harness.homeDir}\nConfiguration: ${runtime.harness.configPath}\nRuntime: Bun ${process.versions['bun'] ?? '(unknown)'}\nProvider connectivity: not tested (local checks only)\n`);
  try { await runtime.validateModel(); output('Model configuration: OK\n'); }
  catch (error) { failures++; failure(`Model configuration: ${error instanceof Error ? error.message : String(error)}\n`); }
  const rgName = process.platform === 'win32' ? 'rg.exe' : 'rg';
  const rgCandidates = ['rg', join(runtime.harness.homeDir, 'bin', rgName), join(homedir(), '.coderai', 'bin', rgName)];
  let rgFound = false;
  for (const candidate of rgCandidates) {
    try { await execFileAsync(candidate, ['--version'], { timeout: 5000 }); rgFound = true; break; } catch {}
  }
  if (rgFound) output('File search (ripgrep): OK\n');
  else { failures++; failure('File search: ripgrep (rg) is unavailable on PATH.\n'); }
  const config = await runtime.harness.getConfig();
  const search = config.services?.webSearch;
  output(`Web search: ${search?.baseUrl?.trim() ? 'configured (custom endpoint)' : 'not configured; use /setup or CODERAI_SEARCH_BASE_URL / CODERAI_SEARCH_API_KEY'}\n`);
  const legacyEnv = Object.keys(process.env).filter(key => key.startsWith('KIMI_') || key.startsWith('MOONSHOT_')).sort();
  if (legacyEnv.length) {
    failure(`Legacy environment variables ignored (rename to CODERAI_*): ${legacyEnv.join(', ')}\n`);
  }
  const rawConfig = await readFile(runtime.harness.configPath, 'utf8').catch(() => '');
  if (/^\s*\[services\.moonshot_(?:search|fetch)\]/m.test(rawConfig)) {
    failure('Legacy config section found: rename [services.moonshot_search]/[services.moonshot_fetch] to [services.web_search]/[services.web_fetch].\n');
  }
  return failures ? 1 : 0;
}

export async function listProviders(runtime: Runtime): Promise<void> {
  const config = await runtime.harness.getConfig();
  const entries = Object.entries(config.providers);
  writeTerminalOutput(entries.length ? entries.map(([id, provider]) => `${id}\t${provider.type}\t${provider.type === 'chatgpt' ? 'ChatGPT plan' : provider.apiKeyEnv ? `key: ${provider.apiKeyEnv}` : provider.apiKey ? 'key: configured' : 'key: environment/default'}\n`).join('') : 'No providers configured.\n');
}

export function ambientProviderCredentials(type: string): string | undefined {
  if (type === 'bedrock') return 'AWS default credential chain';
  if (type === 'vertexai') return 'Google Application Default Credentials';
}

interface ProviderOptions {
  region?: string;
  profile?: string;
  project?: string;
  location?: string;
}

export async function setProvider(runtime: Runtime, id: string, type: string, baseUrl = '', apiKeyEnv = '', apiKey?: string, operation: 'add' | 'update' = 'add', options: ProviderOptions = {}): Promise<void> {
  validName(id);
  const existing = await runtime.harness.getConfig();
  if (operation === 'add' && existing.providers[id]) throw new Error(`Provider ${id} already exists; use providers update or /setup to change it.`);
  if (operation === 'update' && !existing.providers[id]) throw new Error(`Unknown provider: ${id}`);
  if (existing.providers[id]?.type === 'chatgpt' || type === 'chatgpt') throw new Error('Manage your ChatGPT sign-in through coderai --setup.');
  if (operation === 'update' && existing.providers[id]?.oauth) throw new Error('This provider is managed by OAuth. Reconnect it through its source instead.');
  if (apiKeyEnv && existing.providers[id]?.source?.['kind'] === 'apiJson' && apiKey === undefined && existing.providers[id]?.source?.['apiKeyEnv'] === apiKeyEnv) {
    throw new Error('Choose a separate API key environment variable for inference.');
  }
  if (!providerTypes.includes(type)) throw new Error(`Unsupported provider type: ${type}`);
  const ambient = ambientProviderCredentials(type);
  if (apiKey === undefined && ((!apiKeyEnv && !ambient) || (apiKeyEnv && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)))) {
    throw new Error('The API key environment variable name is invalid.');
  }
  if (apiKey !== undefined && !apiKey.trim()) throw new Error('API key cannot be empty.');
  if (baseUrl || !ambient) {
    let url: URL;
    try { url = new URL(baseUrl); } catch { throw new Error('Provider base URL must be an absolute HTTP or HTTPS URL.'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Provider base URL must be HTTP(S) without embedded credentials.');
  }
  const { region, profile, project, location } = options;
  if ((region !== undefined || profile !== undefined) && type !== 'bedrock') throw new Error('--region and --profile require a Bedrock provider.');
  if ((project !== undefined || location !== undefined) && type !== 'vertexai') throw new Error('--project and --location require a Vertex AI provider.');
  const credentials = operation === 'update'
    ? { apiKey: apiKey ?? '', apiKeyEnv: apiKey === undefined ? apiKeyEnv : '' }
    : apiKey !== undefined ? { apiKey } : apiKeyEnv ? { apiKeyEnv } : {};
  if (region && !/^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(region)) throw new Error('Invalid AWS region.');
  const env = {
    ...(region !== undefined ? { AWS_REGION: region } : {}),
    ...(profile !== undefined ? { AWS_PROFILE: profile } : {}),
  };
  const endpoint = baseUrl || operation === 'update' ? { baseUrl } : {};
  await runtime.harness.setConfig({ providers: { [id]: {
    type: type as ProviderType, ...endpoint, ...credentials, ...(Object.keys(env).length ? { env } : {}),
    ...(project !== undefined ? { project } : {}), ...(location !== undefined ? { location } : {}),
  } } });
  const detail = apiKey !== undefined ? 'With an API key.' : apiKeyEnv ? `Set ${apiKeyEnv} in your environment.` : `Uses ${ambient}.`;
  writeTerminalOutput(`Provider ${id} saved. ${detail}\n`);
}

export async function removeProvider(runtime: Runtime, id: string): Promise<void> {
  validName(id);
  const config = await runtime.harness.getConfig();
  if (!config.providers[id]) throw new Error(`Unknown provider: ${id}`);
  await runtime.harness.removeProvider(id);
  writeTerminalOutput(`Provider ${id} and its associated model aliases removed.\n`);
}

export async function listModels(runtime: Runtime, savedOnly = false): Promise<void> {
  const config = await runtime.harness.getConfig();
  const entries = Object.entries(config.models ?? {});
  writeTerminalOutput(entries.length ? entries.map(([id, model]) => `${id}\t${model.provider}\t${model.model}${id === config.defaultModel ? '\tdefault' : ''}\n`).join('') : 'No model aliases configured.\n');
  if (savedOnly) return;
  const catalog = await browseModelCatalog(config.providers);
  for (const entry of catalog) {
    if (entry.error) {
      writeTerminalOutput(`${entry.provider} · ${entry.error} Showing saved aliases only.\n`, process.stderr);
    }
  }
  for (const { provider, model } of unsavedModels(catalog, config.models ?? {})) {
    writeTerminalOutput(`available\t${provider}\t${model.id}\n`);
  }
}

export async function setModel(runtime: Runtime, alias: string, provider: string, model: string, context: string | undefined, capabilities: string, operation: 'add' | 'update' = 'add', output: (message: string) => void = writeTerminalOutput): Promise<void> {
  if (operation === 'add') validName(alias);
  if (alias.startsWith('__') || provider.startsWith('__')) throw new Error('Environment model overrides cannot be edited.');
  const config = await runtime.harness.getConfig();
  if (operation === 'add' && config.models?.[alias]) throw new Error(`Model alias ${alias} already exists; use models update or /setup to change it.`);
  if (operation === 'update' && !config.models?.[alias]) throw new Error(`Unknown model alias: ${alias}`);
  if (!config.providers[provider]) throw new Error(`Unknown provider: ${provider}`);
  const size = context === undefined ? DEFAULT_MODEL_CONTEXT_SIZE : Number(context);
  if (!Number.isSafeInteger(size) || size <= 0) throw new Error('Context size must be a positive integer.');
  if (!model.trim()) throw new Error('Model identifier cannot be empty.');
  const caps = capabilities ? capabilities.split(',').map(value => value.trim()).filter(Boolean) : [];
  const allowed = ['image_in', 'video_in', 'audio_in', 'dynamically_loaded_tools', 'thinking', ...(operation === 'update' ? config.models?.[alias]?.capabilities ?? [] : [])];
  if (caps.some(cap => !allowed.includes(cap))) throw new Error('Capabilities must be a comma-separated list of image_in, video_in, audio_in, dynamically_loaded_tools, or thinking.');
  await runtime.harness.setConfig({ models: { [alias]: { provider, model, maxContextSize: size, capabilities: caps } } });
  output(`Model ${alias} saved.\n`);
}

export async function listCatalog(runtime: Runtime, id?: string): Promise<void> {
  if (id !== undefined) {
    const provider = await runtime.harness.getCatalogProvider(id);
    writeTerminalOutput(`${provider.id}\t${provider.name}\t${provider.wire_type ?? provider.reject_reason ?? 'unsupported'}\n`);
    if (provider.needs_base_url) writeTerminalOutput('An inference endpoint is required. Supply --base-url when importing.\n');
    if (provider.env_key) writeTerminalOutput(`Suggested inference environment variable: ${provider.env_key}\n`);
    for (const model of provider.models) writeTerminalOutput(`${model.id}\t${model.name ?? ''}\t${model.max_context_size} context tokens\n`);
    return;
  }
  const providers = await runtime.harness.listCatalogProviders();
  for (const provider of providers.sort((a, b) => a.id.localeCompare(b.id))) {
    writeTerminalOutput(`${provider.id}\t${provider.name}\t${provider.models.length} models${provider.rejected ? ' (unsupported)' : ''}\n`);
  }
}

export async function addCatalogProvider(runtime: Runtime, id: string, options: { baseUrl?: string; keyEnv?: string }): Promise<void> {
  validName(id);
  if (options.baseUrl !== undefined) {
    const url = new URL(options.baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) {
      throw new Error('Inference endpoint must be HTTP(S) without embedded credentials or a fragment.');
    }
  }
  const result = await runtime.harness.importCatalogProvider({
    catalogId: id, baseUrl: options.baseUrl, apiKeyEnv: options.keyEnv, replaceExisting: false,
  });
  writeTerminalOutput(`Imported ${id} with ${result.modelsImported} model(s).\n`);
  if (!result.provider.has_api_key && !options.keyEnv) writeTerminalOutput('Configure inference credentials through providers update or /setup.\n');
}

export async function importProviders(runtime: Runtime, url: string, keyEnv?: string): Promise<void> {
  const endpoint = new URL(url);
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.hash) throw new Error('Registry URL must be HTTP(S) without embedded credentials or a fragment.');
  if (keyEnv && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(keyEnv)) throw new Error('Invalid API key environment variable name.');
  if (keyEnv && !process.env[keyEnv]?.trim()) throw new Error(`Set ${keyEnv} before importing this registry.`);
  const result = await runtime.harness.importCustomRegistry({ url, apiKeyEnv: keyEnv, setDefaultWhenUnset: false });
  writeTerminalOutput(`Imported ${result.providers.length} provider(s), ${result.modelsImported} model(s).\n`);
  const missing = result.providers.filter(provider => !provider.has_api_key).map(provider => provider.id);
  if (missing.length) writeTerminalOutput(`Configure inference credentials through providers update or /setup for ${missing.join(', ')}.\n`);
}

export async function refreshProviders(runtime: Runtime, output: (message: string) => void = writeTerminalOutput): Promise<void> {
  const { refresh: result, live, models } = await refreshModelCatalog(runtime.harness);
  for (const item of result.changed) output(`${item.provider_id}: +${item.added} / -${item.removed} models\n`);
  for (const id of result.unchanged) output(`${id}: unchanged\n`);
  const failures = result.failed.map(item => `${item.provider} · ${item.reason}`);
  for (const entry of live) {
    if (entry.error) { failures.push(entry.provider); output(`${entry.provider}: ${entry.error}\n`); continue; }
    const available = unsavedModels([entry], models);
    output(`${entry.provider}: ${entry.models.length} listed, ${available.length} available to add in /model or setup.\n`);
  }
  if (!result.changed.length && !result.unchanged.length && !live.length && !failures.length) output('No providers support live refresh. Add models manually in setup.\n');
  if (failures.length) throw new Error(`Refresh failed for: ${failures.join(', ')}.`);
}

export async function setDefaultModel(runtime: Runtime, alias: string, secondary = false): Promise<void> {
  if (alias.startsWith('__')) throw new Error('Environment model overrides cannot be saved as defaults.');
  const config = await runtime.harness.getConfig();
  if (!config.models?.[alias]) throw new Error(`Unknown model alias: ${alias}`);
  await runtime.harness.setConfig(secondary ? { secondaryModel: { defaultModel: alias } } : { defaultModel: alias });
  writeTerminalOutput(`${secondary ? 'Secondary' : 'Default'} model: ${alias}\n${!secondary && process.env['CODERAI_MODEL_NAME'] ? 'CODERAI_MODEL_NAME currently overrides the saved default.\n' : ''}`);
}

export async function setDefaultPermission(runtime: Runtime, mode: string): Promise<void> {
  if (mode !== 'manual' && mode !== 'yolo' && mode !== 'auto') throw new Error('Permission mode must be manual, yolo, or auto.');
  await runtime.harness.setConfig({ defaultPermissionMode: mode });
  writeTerminalOutput(`Default permission mode: ${mode}\n`);
}
