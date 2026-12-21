import {
  applyCustomRegistryEntries,
  credentialEnvHints,
  customRegistryReplacementKeys,
  CustomRegistryApiError,
  fetchCustomRegistry,
  readCustomRegistrySource,
  reconcileProviderCredentialUpdate,
  type CustomRegistryProviderEntry,
  type CustomRegistrySource,
  type RegistryConfigShape,
} from '#/llm-adapter/registry/index';
import { LifecycleScope } from '#/app/scopes';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { Error2 } from '#/_base/errors/errors';
import { IAgentIdentity } from '#/app/agentIdentity/agentIdentity';
import { IConfigService } from '#/app/config/config';
import { IModelCatalog } from '#/llm-adapter/model/catalog';
import { type ModelsSection } from '#/llm-adapter/model/model';
import { type ProviderConfig, type ProvidersSection } from '#/llm-adapter/provider/provider';
import { modelsDevProviderModels, resolveModelsDevImport } from './modelsDev';

import {
  DEFAULT_MODEL_SECTION,
  DEFAULT_PROVIDER_SECTION,
  MODELS_SECTION,
  PROVIDERS_SECTION,
  THINKING_SECTION,
} from './configSection';
import { ModelsDevImportErrors } from './errors';
import { IKosongConfigService } from './kosongConfig';
import {
  IModelsDevImportService,
  PROVIDER_ID_PATTERN,
  type ImportCustomRegistryOptions,
  type ImportCustomRegistryResult,
  type ImportModelsDevProviderOptions,
  type ImportModelsDevProviderResult,
  type ModelsDevProviderItem,
} from './modelsDevImport';
import {
  getModelsDevCatalog,
  modelsDevEntry,
  modelsDevModelToRecord,
  toModelsDevProviderItem,
  upstreamFetch,
} from './modelsDevUpstream';

const codes = ModelsDevImportErrors.codes;

export class ModelsDevImportService implements IModelsDevImportService {
  declare readonly _serviceBrand: undefined;

  private writeChain: Promise<unknown> = Promise.resolve();

  constructor(
    @IConfigService private readonly config: IConfigService,
    @IKosongConfigService private readonly kosongConfig: IKosongConfigService,
    @IModelCatalog private readonly modelCatalog: IModelCatalog,
    @IAgentIdentity private readonly identity: IAgentIdentity,
  ) {}

  private async outboundUserAgent(): Promise<string> {
    return (await this.identity.resolved()).outboundUserAgent;
  }

  async listModelsDevProviders(): Promise<ModelsDevProviderItem[]> {
    const catalog = await getModelsDevCatalog(await this.outboundUserAgent());
    return Object.entries(catalog).map(([id, entry]) => toModelsDevProviderItem(id, entry));
  }

  async getModelsDevProvider(catalogId: string): Promise<ModelsDevProviderItem> {
    const catalog = await getModelsDevCatalog(await this.outboundUserAgent());
    const entry = modelsDevEntry(catalog, catalogId);
    if (entry === undefined) {
      throw new Error2(
        codes.CATALOG_ENTRY_NOT_FOUND,
        `catalog entry ${catalogId} does not exist`,
      );
    }
    return toModelsDevProviderItem(catalogId, entry);
  }

  importModelsDevProvider(
    options: ImportModelsDevProviderOptions,
  ): Promise<ImportModelsDevProviderResult> {
    return this.enqueueWrite(() => this.doImportModelsDevProvider(options));
  }

  importCustomRegistry(
    options: ImportCustomRegistryOptions,
  ): Promise<ImportCustomRegistryResult> {
    return this.enqueueWrite(() => this.doImportCustomRegistry(options));
  }

  private enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
    const run = this.writeChain.then(task, task);
    this.writeChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async readyConfig(): Promise<IConfigService> {
    await this.config.ready;
    await this.kosongConfig.ready;
    return this.config;
  }

  private async doImportModelsDevProvider(
    options: ImportModelsDevProviderOptions,
  ): Promise<ImportModelsDevProviderResult> {
    const { catalogId } = options;
    const catalog = await getModelsDevCatalog(await this.outboundUserAgent());
    const entry = modelsDevEntry(catalog, catalogId);
    if (entry === undefined) {
      throw new Error2(
        codes.CATALOG_ENTRY_NOT_FOUND,
        `catalog entry ${catalogId} does not exist`,
      );
    }

    const resolution = resolveModelsDevImport(entry, options.baseUrl);
    if (resolution.kind === 'invalid') {
      throw new Error2(
        codes.CATALOG_IMPORT_INVALID,
        `catalog entry ${catalogId} cannot be imported: ${resolution.reason}`,
      );
    }
    if (resolution.kind === 'needs-base-url') {
      throw new Error2(
        codes.CATALOG_IMPORT_INVALID,
        `catalog entry ${catalogId} requires a base_url`,
      );
    }

    const models = modelsDevProviderModels(entry);
    if (models.length === 0) {
      throw new Error2(
        codes.CATALOG_IMPORT_INVALID,
        `catalog entry ${catalogId} has no importable models`,
      );
    }

    const targetId = options.id ?? catalogId;
    if (!PROVIDER_ID_PATTERN.test(targetId)) {
      throw new Error2(
        codes.CATALOG_IMPORT_INVALID,
        `catalog entry id ${targetId} cannot be used as a provider id`,
      );
    }

    const config = await this.readyConfig();
    await config.reload();
    const providers = config.inspect<ProvidersSection>(PROVIDERS_SECTION).userValue ?? {};
    const existing = Object.hasOwn(providers, targetId) ? providers[targetId] : undefined;
    if (existing !== undefined && options.replaceExisting === false) {
      throw new Error2(codes.CATALOG_IMPORT_INVALID, `provider ${targetId} already exists`);
    }
    if (existing?.oauth !== undefined) {
      throw new Error2(
        codes.PROVIDER_OAUTH_MANAGED,
        `provider ${targetId} is managed by OAuth login; use POST /oauth/logout instead`,
      );
    }

    if (options.apiKeyEnv !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(options.apiKeyEnv)) {
      throw new Error2(codes.CATALOG_IMPORT_INVALID, 'Invalid inference API key environment variable name.');
    }
    const provider: ProviderConfig = { type: resolution.wire, baseUrl: resolution.baseUrl };
    const credential = reconcileProviderCredentialUpdate(
      existing?.source?.['kind'] === 'apiJson' ? {} : existing ?? {},
      { apiKey: options.apiKey, apiKeyEnv: options.apiKeyEnv },
      targetId,
    );
    if (!credential.ok) {
      throw new Error2(codes.CATALOG_IMPORT_INVALID, credential.message);
    }
    provider.apiKey = credential.apiKey;
    provider.apiKeyEnv = credential.apiKeyEnv;
    const records = config.inspect<ModelsSection>(MODELS_SECTION).userValue;
    const modelsForProvider = Object.entries(records ?? {}).filter(([, record]) => record.provider === targetId);
    const nextModels = Object.fromEntries(
      models.map(model => [`${targetId}/${model.id}`, modelsDevModelToRecord(targetId, model)]),
    );
    const sections: Record<string, unknown> = {
      [PROVIDERS_SECTION]: { [targetId]: provider },
      [MODELS_SECTION]: nextModels,
    };
    const expectedValues: Record<string, unknown> = {
      [PROVIDERS_SECTION]: providers,
      [MODELS_SECTION]: records,
    };
    const currentDefault = config.inspect<string>(DEFAULT_MODEL_SECTION).userValue;
    if (!currentDefault?.trim()) {
      sections[DEFAULT_MODEL_SECTION] = `${targetId}/${models[0]!.id}`;
      expectedValues[DEFAULT_MODEL_SECTION] = currentDefault;
    }
    await config.replaceSections(sections, undefined, {
      preserveUnknown: false,
      exactKeys: {
        [PROVIDERS_SECTION]: [targetId],
        [MODELS_SECTION]: [...new Set([...modelsForProvider.map(([key]) => key), ...Object.keys(nextModels)])],
      },
      expectedValues,
    });

    const imported = await this.modelCatalog.getProvider(targetId);
    return { provider: imported, modelsImported: models.length };
  }

  private async doImportCustomRegistry(
    options: ImportCustomRegistryOptions,
  ): Promise<ImportCustomRegistryResult> {
    const { url } = options;
    const config = await this.readyConfig();
    const initialProviders = config.inspect<ProvidersSection>(PROVIDERS_SECTION).userValue ?? {};
    if (options.apiKeyEnv !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(options.apiKeyEnv)) {
      throw new Error2(codes.REGISTRY_IMPORT_INVALID, 'Invalid registry API key environment variable name.');
    }
    if (options.apiKeyEnv !== undefined && options.apiKey !== undefined) {
      throw new Error2(codes.REGISTRY_IMPORT_INVALID, 'Choose one registry authentication method.');
    }
    const priorSource = Object.values(initialProviders)
      .map(readCustomRegistrySource)
      .find((candidate) => candidate?.url === url);
    const source: CustomRegistrySource = {
      kind: 'apiJson',
      url,
      apiKeyEnv: options.apiKeyEnv ?? priorSource?.apiKeyEnv,
      apiKey: priorSource?.apiKey,
    };

    let entries: Record<string, CustomRegistryProviderEntry>;
    try {
      entries = await fetchCustomRegistry(source, {
        fetchImpl: upstreamFetch(),
        userAgent: await this.outboundUserAgent(),
        apiKey: options.apiKey,
      });
    } catch (error) {
      throw new Error2(
        codes.REGISTRY_IMPORT_INVALID,
        `Custom registry cannot be imported: ${truncateUpstreamMessage(error)}`,
        {
          details: {
            phase: 'fetch',
            status: error instanceof CustomRegistryApiError ? error.status : undefined,
          },
        },
      );
    }
    if (Object.keys(entries).length === 0) {
      throw new Error2(
        codes.REGISTRY_IMPORT_INVALID,
        'The registry has no importable providers.',
        { details: { phase: 'empty' } },
      );
    }

    await config.reload();
    const providers = config.inspect<ProvidersSection>(PROVIDERS_SECTION).userValue ?? {};
    for (const entry of Object.values(entries)) {
      if (providers[entry.id]?.oauth !== undefined) {
        throw new Error2(
          codes.PROVIDER_OAUTH_MANAGED,
          `provider ${entry.id} is managed by OAuth login; use POST /oauth/logout instead`,
        );
      }
    }

    const previousDefault = config.inspect<string>(DEFAULT_MODEL_SECTION).userValue;
    const previousDefaultProvider = config.inspect<string>(DEFAULT_PROVIDER_SECTION).userValue;
    const previousThinking =
      config.inspect<RegistryConfigShape['thinking']>(THINKING_SECTION).userValue;
    const next = {
      providers: { ...providers },
      models: { ...config.inspect<ModelsSection>(MODELS_SECTION).userValue },
    } as RegistryConfigShape;
    next.defaultModel = previousDefault;
    next['defaultProvider'] = previousDefaultProvider;
    next.thinking = previousThinking;
    const replacementKeys = customRegistryReplacementKeys(next, entries, source);
    try {
      applyCustomRegistryEntries(next, entries, source);
    } catch (error) {
      throw new Error2(
        codes.REGISTRY_IMPORT_INVALID,
        `Custom registry cannot be imported: ${truncateUpstreamMessage(error)}`,
      );
    }

    const firstEntry = Object.values(entries)[0];
    const firstModelKey = firstEntry === undefined ? undefined : Object.keys(firstEntry.models)[0];
    const hadDefault = previousDefault !== undefined && previousDefault.trim().length > 0;
    if (
      options.setDefaultWhenUnset !== false &&
      !hadDefault && firstEntry !== undefined && firstModelKey !== undefined
    ) {
      next.defaultModel = `${firstEntry.id}/${firstModelKey}`;
    }
    const sections: Record<string, unknown> = {
      [PROVIDERS_SECTION]: next.providers,
      [MODELS_SECTION]: next.models,
    };
    const expectedValues: Record<string, unknown> = {
      [PROVIDERS_SECTION]: providers,
      [MODELS_SECTION]: config.inspect<ModelsSection>(MODELS_SECTION).userValue,
    };
    if (next.defaultModel !== previousDefault) {
      sections[DEFAULT_MODEL_SECTION] = next.defaultModel;
      expectedValues[DEFAULT_MODEL_SECTION] = previousDefault;
    }
    if (next['defaultProvider'] !== previousDefaultProvider) {
      sections[DEFAULT_PROVIDER_SECTION] = next['defaultProvider'];
      expectedValues[DEFAULT_PROVIDER_SECTION] = previousDefaultProvider;
    }
    if (JSON.stringify(next.thinking) !== JSON.stringify(previousThinking)) {
      sections[THINKING_SECTION] = next.thinking;
      expectedValues[THINKING_SECTION] = previousThinking;
    }
    try {
      await config.replaceSections(sections, undefined, {
        preserveUnknown: false,
        exactKeys: replacementKeys,
        expectedValues,
      });
    } catch (error) {
      throw new Error2(
        codes.REGISTRY_IMPORT_INVALID,
        `Custom registry cannot be imported: ${truncateUpstreamMessage(error)}`,
      );
    }

    const imported = [];
    for (const entry of Object.values(entries)) {
      imported.push(await this.modelCatalog.getProvider(entry.id));
    }
    const modelsImported = Object.values(entries).reduce(
      (total, entry) => total + Object.keys(entry.models).length,
      0,
    );
    return {
      providers: imported,
      modelsImported,
      credentialEnv: credentialEnvHints(Object.values(entries)),
    };
  }
}

function truncateUpstreamMessage(err: unknown, limit = 300): string {
  const text = err instanceof Error ? err.message : String(err);
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

registerScopedService(
  LifecycleScope.App,
  IModelsDevImportService,
  ModelsDevImportService,
  ScopeActivation.OnScopeCreated,
  'kosongConfig',
);
