import { chatGPTRequest } from '@coderai/agent-core-v2/llm-adapter/provider/chatgpt-auth';
import { fetchCustomRegistry, readCustomRegistrySource } from '@coderai/oauth';
import type { CoderaiHarness, ProviderConfig } from '@coderai/sdk';

// ChatGPT model discovery may omit the context window.
// This is an editable compaction budget, never a claim about the server limit.
export const CHATGPT_CONTEXT_BUDGET = 64_000;

export type DiscoveredModel = { id: string; name?: string; context?: number; capabilities: string[] };
type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue => value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {};
const positive = (value: unknown): number | undefined => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;

/** Fetch metadata only. Never generate a completion or include a credential in diagnostics. */
export async function discoverProviderModels(provider: ProviderConfig, signal?: AbortSignal): Promise<DiscoveredModel[]> {
  if (provider.type === 'chatgpt') {
    const timeout = AbortSignal.timeout(15_000);
    const response = await chatGPTRequest('models', signal ? AbortSignal.any([signal, timeout]) : timeout);
    const models = record(await response.json().catch(() => null))['models'];
    if (!Array.isArray(models)) throw new Error('Invalid ChatGPT model catalog.');
    const visible = new Map<string, DiscoveredModel>();
    for (const entry of models) {
      const m = record(entry);
      const id = m['slug'];
      if (m['visibility'] !== 'list' || typeof id !== 'string' || !/^[a-zA-Z0-9._:/-]{1,200}$/.test(id)) continue;
      const inputs = m['input_modalities'];
      const efforts = m['supported_reasoning_levels'] ?? m['supported_reasoning_efforts'];
      visible.set(id, {
        id, name: typeof m['display_name'] === 'string' ? m['display_name'] : id,
        context: positive(m['context_window']),
        capabilities: [
          ...(Array.isArray(inputs) && inputs.includes('image') ? ['image_in'] : []),
          ...(Array.isArray(efforts) && efforts.length ? ['thinking'] : []),
        ],
      });
    }
    return [...visible.values()];
  }
  if (provider.type === 'bedrock') throw new Error('Enter a Bedrock model or inference profile ID manually.');
  if (provider.type === 'vertexai') throw new Error('Vertex AI model discovery is unavailable. Enter a model ID manually.');
  const defaults: Record<string, string> = {
    openai: 'https://api.openai.com/v1', openai_responses: 'https://api.openai.com/v1',
    anthropic: 'https://api.anthropic.com', 'google-genai': 'https://generativelanguage.googleapis.com',
  };
  const urlEnv = provider.type === 'anthropic' ? 'ANTHROPIC_BASE_URL' : provider.type === 'google-genai' ? 'GOOGLE_GEMINI_BASE_URL' : 'OPENAI_BASE_URL';
  if (provider.apiKey?.trim() && provider.apiKeyEnv?.trim()) throw new Error('Choose one API key source before discovering models.');
  const baseUrl = provider.baseUrl || (defaults[provider.type] && (provider.env?.[urlEnv] || process.env[urlEnv] || defaults[provider.type]));
  if (!baseUrl) throw new Error('This provider has no base URL. Enter a model ID manually.');
  let base: URL;
  try { base = new URL(baseUrl); } catch { throw new Error('Invalid provider endpoint.'); }
  if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw new Error('Invalid provider endpoint.');
  if (provider.oauth) throw new Error('Use the managed provider refresh for this account.');
  const standard: Record<string, string> = { openai: 'OPENAI_API_KEY', openai_responses: 'OPENAI_API_KEY', kimi: 'KIMI_API_KEY', anthropic: 'ANTHROPIC_API_KEY', 'google-genai': 'GOOGLE_API_KEY' };
  const source = record(provider.source);
  const registry = source['kind'] === 'apiJson';
  const envName = provider.apiKeyEnv || (registry ? '' : standard[provider.type]) || '';
  // A compatible wire protocol alone does not authorize sending the vendor's
  // ambient key to an arbitrary third-party host during automatic refresh.
  const official = defaults[provider.type] && new URL(defaults[provider.type]!).origin === base.origin;
  if (!official && !provider.apiKey?.trim() && !provider.apiKeyEnv && !provider.env?.[envName]?.trim()) {
    throw new Error('Configure an explicit key or key variable for this endpoint before discovery.');
  }
  const key = provider.apiKey?.trim() || (provider.apiKeyEnv ? process.env[envName]?.trim() : provider.env?.[envName]?.trim() || process.env[envName]?.trim());
  if (registry) {
    const registryKeyEnv = typeof source['apiKeyEnv'] === 'string' ? source['apiKeyEnv'] : undefined;
    const registryKey = registryKeyEnv ? process.env[registryKeyEnv]?.trim() : undefined;
    if (!key || key === source['apiKey'] || key === registryKey || envName === registryKeyEnv) {
      throw new Error('Configure separate inference credentials for this provider before discovering models, or enter a model ID manually.');
    }
  }
  if (!key) throw new Error(`Set ${envName || 'the provider API key'} before discovering models, or enter a model ID manually.`);
  const google = provider.type === 'google-genai';
  const anthropic = provider.type === 'anthropic';
  base.pathname = base.pathname.replace(/\/$/, '') + (google && !/\/v1(?:beta|alpha)?$/.test(base.pathname.replace(/\/$/, '')) ? '/v1beta' : anthropic && !/\/v1$/.test(base.pathname.replace(/\/$/, '')) ? '/v1' : '') + '/models';
  const headers: Record<string, string> = { ...provider.customHeaders, 'Cache-Control': 'no-cache' };
  if (google) headers['x-goog-api-key'] = key;
  else if (anthropic) { headers['x-api-key'] = key; headers['anthropic-version'] = '2023-06-01'; }
  else headers['Authorization'] = `Bearer ${key}`;
  const models = new Map<string, DiscoveredModel>();
  const seen = new Set<string>();
  const timeout = AbortSignal.timeout(10000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let cursor = '';
  for (let page = 0; page < 20; page++) {
    const url = new URL(base);
    if (google) { url.searchParams.set('pageSize', '1000'); if (cursor) url.searchParams.set('pageToken', cursor); }
    if (anthropic) { url.searchParams.set('limit', '1000'); if (cursor) url.searchParams.set('after_id', cursor); }
    let body: RecordValue;
    try {
      const response = await fetch(url, { headers, signal: requestSignal, redirect: 'error' });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Model discovery returned HTTP ${response.status}. ${response.status === 401 || response.status === 403 ? 'Check the API key and provider access.' : 'Try again or enter a model ID manually.'}`);
      }
      body = record(await response.json());
    } catch (error) {
      if (signal?.aborted) throw Object.assign(new Error('Setup cancelled.'), { name: 'AbortError' });
      if (timeout.aborted) throw new Error('Model discovery timed out. Try again or enter a model ID manually.');
      // Do not expose server responses, URLs, or fetch errors that may contain secrets.
      if (error instanceof Error && error.message.startsWith('Model discovery returned HTTP ')) throw error;
      throw new Error('Could not load models from this provider. Check the endpoint or enter a model ID manually.');
    }
    const entries = google ? body['models'] : body['data'];
    if (!Array.isArray(entries)) throw new Error('The provider returned an unsupported model list. Enter a model ID manually.');
    for (const value of entries) {
      const item = record(value);
      if (google && !(Array.isArray(item['supportedGenerationMethods']) && item['supportedGenerationMethods'].includes('generateContent'))) continue;
      const rawID = google ? item['name'] : item['id'];
      if (typeof rawID !== 'string' || !rawID.trim() || /[\x00-\x1f\x7f-\x9f]/.test(rawID)) continue;
      if (item['lifecycle'] === 'retired') continue;
      const id = google ? rawID.replace(/^models\//, '') : rawID;
      if (!id.trim()) continue;
      if (base.origin === 'https://api.openai.com' && /(?:^|[-_])(?:embedding|moderation|tts|whisper|dall-e|realtime|audio|transcribe|image|sora|instruct|babbage|davinci)(?:[-_]|$)/i.test(id)) continue;
      const capabilities: string[] = [];
      const modalities = item['input_modalities'];
      const caps = record(item['capabilities']);
      if ((Array.isArray(modalities) && modalities.includes('image')) || record(caps['image_input'])['supported'] === true) capabilities.push('image_in');
      if (Array.isArray(modalities) && modalities.includes('video')) capabilities.push('video_in');
      if (record(caps['thinking'])['supported'] === true || (Array.isArray(record(item['effort'])['supported_levels']) && (record(item['effort'])['supported_levels'] as unknown[]).length > 0)) capabilities.push('thinking');
      const name = item['displayName'] ?? item['display_name'] ?? item['name'];
      models.set(id, { id, ...(typeof name === 'string' ? { name } : {}), context: positive(item['inputTokenLimit'] ?? item['max_input_tokens'] ?? item['context_window']), capabilities });
    }
    if (anthropic && body['has_more'] === true && (typeof body['last_id'] !== 'string' || !body['last_id'])) throw new Error('Incomplete model list returned by Anthropic.');
    cursor = google && typeof body['nextPageToken'] === 'string' ? body['nextPageToken'] : anthropic && body['has_more'] === true && typeof body['last_id'] === 'string' ? body['last_id'] : '';
    if (!cursor) break;
    if (seen.has(cursor) || page === 19) throw new Error('The provider returned too many model pages. Enter a model ID manually.');
    seen.add(cursor);
  }
  return [...models.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export function availableName(base: string, entries: Record<string, unknown>): string {
  const cleaned = base.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '') || 'model';
  let name = cleaned;
  for (let suffix = 2; entries[name]; suffix++) name = `${cleaned}-${suffix}`;
  return name;
}

export function contextTokens(value: string): number {
  const match = value.replaceAll(',', '').match(/^(\d+(?:\.\d+)?)\s*([km])?$/i);
  return match ? Number(match[1]) * (match[2]?.toLowerCase() === 'k' ? 1000 : match[2]?.toLowerCase() === 'm' ? 1000000 : 1) : NaN;
}

export interface CatalogEntry {
  provider: string;
  models: DiscoveredModel[];
  error?: string;
}

type DiscoverModels = typeof discoverProviderModels;
type RegistryRequests = Map<string, ReturnType<typeof fetchCustomRegistry>>;

export async function browseProviderModels(
  id: string,
  provider: ProviderConfig,
  signal?: AbortSignal,
  discover: DiscoverModels = discoverProviderModels,
  registries: RegistryRequests = new Map(),
): Promise<DiscoveredModel[]> {
  const source = readCustomRegistrySource(provider);
  if (!source) return discover(provider, signal);
  try {
    const key = JSON.stringify(source);
    const pending = registries.get(key) ?? fetchCustomRegistry(source, { signal });
    registries.set(key, pending);
    const entry = (await pending)[id];
    if (!entry || entry.type !== provider.type || entry.api.replace(/\/$/, '') !== provider.baseUrl?.replace(/\/$/, '')) {
      throw new Error('Registry provider changed.');
    }
    return Object.values(entry.models).map(model => ({
      id: model.id,
      name: model.name,
      context: positive(model.limit?.context),
      capabilities: [
        ...(model.reasoning ? ['thinking'] : []),
        ...(model.modalities?.input ?? []).filter(value => ['image', 'audio', 'video'].includes(value)).map(value => value + '_in'),
      ],
    }));
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error('Check registry access or run providers refresh.');
  }
}

export async function browseModelCatalog(providers: Record<string, ProviderConfig>, {
  signal,
  providerId,
  exclude,
}: { signal?: AbortSignal; providerId?: string; exclude?: ReadonlySet<string> } = {}): Promise<CatalogEntry[]> {
  const registries: RegistryRequests = new Map();
  const eligible = Object.entries(providers).filter(([id, provider]) =>
    (providerId === undefined || id === providerId) && !exclude?.has(id) && !id.startsWith('__') &&
    !provider.oauth && !['vertexai', 'bedrock'].includes(provider.type) && provider.modelSource !== 'static');
  return Promise.all(eligible.map(async ([id, provider]) => {
    try {
      const models = await browseProviderModels(id, provider, signal, discoverProviderModels, registries);
      return { provider: id, models };
    } catch (error) {
      if (signal?.aborted) throw error;
      return { provider: id, models: [], error: error instanceof Error ? error.message : 'Discovery failed.' };
    }
  }));
}

export async function refreshModelCatalog(harness: Pick<CoderaiHarness, 'getConfig' | 'refreshProviderModels'>) {
  const refresh = await harness.refreshProviderModels();
  const { providers, models } = await harness.getConfig();
  const checked = new Set([
    ...refresh.changed.map(item => item.provider_id),
    ...refresh.unchanged,
    ...refresh.failed.map(item => item.provider),
  ]);
  const live = await browseModelCatalog(providers, { exclude: checked });
  return { refresh, live, models: models ?? {} };
}

export function unsavedModels(catalog: CatalogEntry[], saved: Record<string, { provider: string; model: string }>) {
  const known = new Set(Object.values(saved).map(item => `${item.provider}\0${item.model}`));
  return catalog.flatMap(({ provider, models }) => models
    .filter(model => !known.has(`${provider}\0${model.id}`))
    .map(model => ({ provider, model })));
}
