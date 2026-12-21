import {
  applyCustomRegistryProvider,
  declaredUpgradeTarget,
  fetchCustomRegistry,
  isReservedProviderId,
  oauthManagedProviderMessage,
  readCustomRegistrySource,
  removeCustomRegistryProvider,
  reservedProviderIdMessage,
  type CustomRegistrySource,
} from './custom-registry';
import { declaredProviderCredential } from './provider-credential';
import {
  isRecord,
  type RegistryConfigShape,
  type RegistryModelAlias,
  type RegistryOAuthRef,
} from './types';

export interface RefreshProviderHost {
  getConfig(): Promise<RegistryConfigShape>;
  removeProvider(providerId: string): Promise<RegistryConfigShape>;
  setConfig(patch: RegistryConfigShape): Promise<RegistryConfigShape>;
  resolveOAuthToken(providerName: string, oauthRef?: RegistryOAuthRef): Promise<string>;
  readonly userAgent?: string;
}

export interface ProviderChange {
  readonly providerId: string;
  readonly providerName: string;
  readonly added: number;
  readonly removed: number;
}

export interface RefreshResult {
  readonly changed: readonly ProviderChange[];
  readonly unchanged: readonly string[];
  readonly failed: ReadonlyArray<{ readonly provider: string; readonly reason: string }>;
  readonly retiredDefault?: {
    readonly from: string;
    readonly to: string;
    readonly fromModel: RegistryModelAlias;
  };
}

export type RefreshProviderScope = 'all' | 'oauth';

export interface RefreshProviderOptions {
  readonly scope?: RefreshProviderScope;
  readonly providerId?: string;
}

interface ProviderView {
  readonly type?: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly apiKeyEnv?: unknown;
  readonly oauth?: RegistryOAuthRef;
  readonly source?: unknown;
  readonly env?: unknown;
}

function readProvider(config: RegistryConfigShape, providerId: string): ProviderView | undefined {
  const provider = config.providers[providerId];
  return provider === undefined ? undefined : (provider as ProviderView);
}

function readModel(config: RegistryConfigShape, alias: string): RegistryModelAlias | undefined {
  const model = config.models?.[alias];
  return model === undefined ? undefined : (model as RegistryModelAlias);
}

function customRegistrySourceKey(source: CustomRegistrySource): string {
  return JSON.stringify([source.url]);
}

function customRegistrySourceCredentialKey(source: CustomRegistrySource): string {
  return JSON.stringify([source.url, source.apiKeyEnv, source.apiKey]);
}

async function fetchCustomRegistryFromSources(
  sources: readonly CustomRegistrySource[],
  userAgent?: string,
): Promise<{
  readonly entries: Awaited<ReturnType<typeof fetchCustomRegistry>>;
  readonly source: CustomRegistrySource;
}> {
  let lastError: unknown;
  for (const source of sources) {
    try {
      return {
        entries: await fetchCustomRegistry(source, { userAgent }),
        source,
      };
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError instanceof Error) throw lastError;
  if (typeof lastError === 'string') throw new Error(lastError);
  throw new Error('No custom registry sources configured.');
}

function collectModelIdsForAliases(
  config: RegistryConfigShape,
  aliasKeys: ReadonlySet<string>,
): Set<string> {
  const ids = new Set<string>();
  for (const aliasKey of aliasKeys) {
    const alias = readModel(config, aliasKey);
    if (alias !== undefined && alias.model.length > 0) ids.add(alias.model);
  }
  return ids;
}

function providerAliasKeys(config: RegistryConfigShape, providerId: string): Set<string> {
  const keys = new Set<string>();
  for (const [alias, raw] of Object.entries(config.models ?? {})) {
    if ((raw as RegistryModelAlias).provider === providerId) keys.add(alias);
  }
  return keys;
}

function generatedProviderAliasKeys(
  config: RegistryConfigShape,
  providerId: string,
  aliasPrefix: string,
): Set<string> {
  const keys = new Set<string>();
  for (const [alias, raw] of Object.entries(config.models ?? {})) {
    const model = raw as RegistryModelAlias;
    if (model.provider === providerId && alias.startsWith(aliasPrefix)) keys.add(alias);
  }
  return keys;
}

function computeChanges(oldIds: Set<string>, newIds: Set<string>): { added: number; removed: number } {
  let added = 0;
  for (const id of newIds) if (!oldIds.has(id)) added++;
  let removed = 0;
  for (const id of oldIds) if (!newIds.has(id)) removed++;
  return { added, removed };
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .toSorted()
      .map((key) => [key, sortKeysDeep(value[key])]),
  );
}

function providerModelSnapshot(
  config: RegistryConfigShape,
  providerId: string,
  aliasKeys: ReadonlySet<string>,
): string {
  const snapshots: Array<{ readonly alias: string; readonly model: RegistryModelAlias }> = [];
  for (const alias of aliasKeys) {
    const model = readModel(config, alias);
    if (model === undefined || model.provider !== providerId) continue;
    snapshots.push({
      alias,
      model: {
        ...model,
        capabilities: model.capabilities === undefined ? undefined : model.capabilities.toSorted(),
      },
    });
  }
  snapshots.sort((a, b) => a.alias.localeCompare(b.alias));
  return JSON.stringify(sortKeysDeep({ defaultModel: config.defaultModel ?? null, models: snapshots }));
}

function providerModelsEqual(
  config: RegistryConfigShape,
  nextConfig: RegistryConfigShape,
  providerId: string,
  aliasKeys: ReadonlySet<string>,
): boolean {
  return (
    providerModelSnapshot(config, providerId, aliasKeys) ===
    providerModelSnapshot(nextConfig, providerId, aliasKeys)
  );
}

function providerConfigEqual(
  config: RegistryConfigShape,
  nextConfig: RegistryConfigShape,
  providerId: string,
): boolean {
  return (
    JSON.stringify(sortKeysDeep(config.providers[providerId] ?? null)) ===
    JSON.stringify(sortKeysDeep(nextConfig.providers[providerId] ?? null))
  );
}

function providerRefreshAliasKeys(
  config: RegistryConfigShape,
  nextConfig: RegistryConfigShape,
  providerId: string,
  aliasPrefix: string,
): Set<string> {
  const keys = generatedProviderAliasKeys(config, providerId, aliasPrefix);
  for (const key of providerAliasKeys(nextConfig, providerId)) keys.add(key);
  return keys;
}

function preserveUserProviderAliases(
  config: RegistryConfigShape,
  providerId: string,
  refreshedAliasKeys: ReadonlySet<string>,
): Record<string, RegistryModelAlias> {
  const preserved: Record<string, RegistryModelAlias> = {};
  for (const [alias, raw] of Object.entries(config.models ?? {})) {
    const model = raw as RegistryModelAlias;
    if (model.provider !== providerId || refreshedAliasKeys.has(alias)) continue;
    preserved[alias] = structuredClone(model);
  }
  return preserved;
}

function restoreProviderAliases(
  config: RegistryConfigShape,
  aliases: Record<string, RegistryModelAlias>,
): void {
  if (Object.keys(aliases).length === 0) return;
  config.models = { ...config.models, ...aliases };
}

function restoreDefaultSelection(
  config: RegistryConfigShape,
  defaultModel: string | undefined,
  defaultEnabled: boolean | undefined,
): void {
  if (defaultModel === undefined || readModel(config, defaultModel) === undefined) return;
  config.defaultModel = defaultModel;
  const capabilities = readModel(config, defaultModel)?.capabilities ?? [];
  const enabled = capabilities.includes('always_thinking') ? true : defaultEnabled;
  if (enabled !== undefined) config.thinking = { ...config.thinking, enabled };
}

async function rebaseSelectionAfterFetch(
  host: RefreshProviderHost,
  config: RegistryConfigShape,
): Promise<RegistryConfigShape> {
  const fresh = await host.getConfig();
  return { ...config, defaultModel: fresh.defaultModel, thinking: fresh.thinking };
}

function followRetiredDefault(
  previous: RegistryConfigShape,
  next: RegistryConfigShape,
): RefreshResult['retiredDefault'] {
  const from = previous.defaultModel;
  if (from === undefined || readModel(next, from) !== undefined) return undefined;
  const fromModel = readModel(previous, from);
  const to = declaredUpgradeTarget(previous, from);
  if (fromModel === undefined || to === undefined || readModel(next, to) === undefined) {
    return undefined;
  }
  restoreDefaultSelection(next, to, previous.thinking?.enabled);
  return { from, to, fromModel };
}

function clampDanglingDefault(config: RegistryConfigShape): void {
  if (config.defaultModel !== undefined && readModel(config, config.defaultModel) === undefined) {
    config.defaultModel = undefined;
    config.thinking = undefined;
  }
}

function clearDefaultThinkingWhenDefaultRemoved(
  config: RegistryConfigShape,
  previousDefaultModel: string | undefined,
): void {
  if (previousDefaultModel !== undefined && config.defaultModel === undefined) {
    config.thinking = undefined;
  }
}

export async function refreshProviderModels(
  host: RefreshProviderHost,
  options: RefreshProviderOptions = {},
): Promise<RefreshResult> {
  const scope = options.scope ?? 'all';
  const targetId = options.providerId;
  const changed: ProviderChange[] = [];
  const unchanged: string[] = [];
  const failed: Array<{ readonly provider: string; readonly reason: string }> = [];
  let retiredDefault: RefreshResult['retiredDefault'];

  if (scope === 'oauth') {
    return { changed, unchanged, failed };
  }

  let config = await host.getConfig();
  const customSources = new Map<
    string,
    {
      readonly sources: CustomRegistrySource[];
      readonly sourceKeys: Set<string>;
      readonly providerIds: string[];
    }
  >();

  for (const providerId of Object.keys(config.providers)) {
    const provider = readProvider(config, providerId);
    if (provider === undefined || provider.oauth !== undefined) continue;
    const source = readCustomRegistrySource(provider);
    if (source === undefined) continue;
    const key = customRegistrySourceKey(source);
    const sourceKey = customRegistrySourceCredentialKey(source);
    const entry = customSources.get(key);
    if (entry !== undefined) {
      if (!entry.sourceKeys.has(sourceKey)) {
        entry.sources.push(source);
        entry.sourceKeys.add(sourceKey);
      }
      entry.providerIds.push(providerId);
    } else {
      customSources.set(key, {
        sources: [source],
        sourceKeys: new Set([sourceKey]),
        providerIds: [providerId],
      });
    }
  }

  for (const { sources, providerIds } of customSources.values()) {
    if (targetId !== undefined && !providerIds.includes(targetId)) continue;
    try {
      const { entries, source } = await fetchCustomRegistryFromSources(sources, host.userAgent);
      if (Object.keys(entries).length === 0) {
        throw new Error(`Custom registry at ${source.url} contained no usable providers.`);
      }
      config = await rebaseSelectionAfterFetch(host, config);
      const next = structuredClone(config);
      const changedProviders: ProviderChange[] = [];
      const providersToRemoveBeforeSet = new Set<string>();
      let hasUnreportedConfigChange = false;
      const remoteEntries = Object.values(entries);
      const remoteEntriesByProviderId = new Map(remoteEntries.map((entry) => [entry.id, entry]));
      const providerIdsToSync = new Set(providerIds);
      const rejectedProviderIds = new Set<string>();

      if (targetId === undefined) {
        for (const entry of remoteEntries) {
          if (isReservedProviderId(entry.id)) {
            rejectedProviderIds.add(entry.id);
            failed.push({ provider: entry.id, reason: reservedProviderIdMessage(entry.id) });
            continue;
          }
          const existing = readProvider(config, entry.id);
          if (existing?.oauth !== undefined) {
            rejectedProviderIds.add(entry.id);
            failed.push({ provider: entry.id, reason: oauthManagedProviderMessage(entry.id) });
            continue;
          }
          providerIdsToSync.add(entry.id);
        }
      }

      for (const providerId of providerIdsToSync) {
        if (rejectedProviderIds.has(providerId)) continue;
        if (targetId !== undefined && providerId !== targetId) continue;
        const entry = remoteEntriesByProviderId.get(providerId);
        if (entry === undefined) {
          if (isReservedProviderId(providerId)) {
            failed.push({ provider: providerId, reason: reservedProviderIdMessage(providerId) });
            continue;
          }
          const oldIds = collectModelIdsForAliases(config, providerAliasKeys(config, providerId));
          removeCustomRegistryProvider(next, providerId);
          changedProviders.push({ providerId, providerName: providerId, added: 0, removed: oldIds.size });
          providersToRemoveBeforeSet.add(providerId);
          continue;
        }

        const existingProvider = readProvider(config, providerId);
        if (existingProvider?.oauth !== undefined) {
          failed.push({ provider: providerId, reason: oauthManagedProviderMessage(providerId) });
          continue;
        }
        const declared = declaredProviderCredential(existingProvider ?? {}, providerId);
        if (declared.kind === 'conflict') {
          failed.push({ provider: providerId, reason: declared.message });
          continue;
        }
        const existed = existingProvider !== undefined;
        try {
          const existingSource = readCustomRegistrySource(existingProvider);
          applyCustomRegistryProvider(
            next,
            entry,
            existingSource?.url === source.url ? existingSource : source,
          );
        } catch (error) {
          failed.push({
            provider: providerId,
            reason: error instanceof Error ? error.message : String(error),
          });
          continue;
        }
        const refreshedAliasKeys = providerRefreshAliasKeys(config, next, providerId, `${providerId}/`);
        if (existed) {
          restoreProviderAliases(next, preserveUserProviderAliases(config, providerId, refreshedAliasKeys));
        }

        if (
          existed &&
          providerModelsEqual(config, next, providerId, refreshedAliasKeys) &&
          providerConfigEqual(config, next, providerId)
        ) {
          unchanged.push(providerId);
        } else if (existed && providerModelsEqual(config, next, providerId, refreshedAliasKeys)) {
          unchanged.push(providerId);
          providersToRemoveBeforeSet.add(providerId);
          hasUnreportedConfigChange = true;
        } else {
          const { added, removed } = computeChanges(
            collectModelIdsForAliases(config, refreshedAliasKeys),
            collectModelIdsForAliases(next, refreshedAliasKeys),
          );
          changedProviders.push({ providerId, providerName: entry.name || providerId, added, removed });
          if (existed) providersToRemoveBeforeSet.add(providerId);
        }
      }

      if (changedProviders.length > 0 || hasUnreportedConfigChange) {
        restoreDefaultSelection(next, config.defaultModel, config.thinking?.enabled);
        const retired = followRetiredDefault(config, next);
        clampDanglingDefault(next);
        clearDefaultThinkingWhenDefaultRemoved(next, config.defaultModel);
        for (const providerId of providersToRemoveBeforeSet) {
          await host.removeProvider(providerId);
        }
        config = await host.setConfig({
          providers: next.providers,
          models: next.models,
          defaultModel: next.defaultModel,
          thinking: next.thinking,
        });
        retiredDefault = retired ?? retiredDefault;
        changed.push(...changedProviders);
      }
    } catch (error) {
      const reportedIds = targetId !== undefined ? [targetId] : providerIds;
      for (const providerId of reportedIds) {
        failed.push({
          provider: providerId,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  return { changed, unchanged, failed, retiredDefault };
}
