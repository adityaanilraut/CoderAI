import { apiKeyEnvMissingMessage } from '#/llm-adapter/registry/index';
import { LifecycleScope } from '#/app/scopes';
import { Error2 } from '#/_base/errors/errors';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { IAgentIdentity } from '#/app/agentIdentity/agentIdentity';
import { IConfigService } from '#/app/config/config';
import { CONFIG_INVALID_ERROR_CODE } from '#/llm-adapter/contract/errors';
import { IModelService, type ModelRecord } from '#/llm-adapter/model/model';
import {
  resolveActiveModelProvider,
  resolveModelAuthMaterial,
} from '#/llm-adapter/model/model-auth';
import type { ResolvedModelAuthMaterial } from '#/llm-adapter/model/model.types';
import { IProviderService, type ProviderConfig } from '#/llm-adapter/provider/provider';

import { SERVICES_SECTION, type ServicesConfig } from '../configSection';
import { HttpWebSearchProvider, type BearerTokenProvider } from './providers/http-web-search';
import type { WebSearchProvider } from '#/agent/tools/web-search/web-search';
import { IWebSearchProviderService } from './webSearch';

export class WebSearchProviderService implements IWebSearchProviderService {
  declare readonly _serviceBrand: undefined;

  constructor(
    @IProviderService private readonly providers: IProviderService,
    @IConfigService private readonly config: IConfigService,
    @IAgentIdentity private readonly identity: IAgentIdentity,
    @IModelService private readonly models: IModelService,
  ) {}

  getWebSearchProvider(modelAlias?: string): WebSearchProvider | undefined {
    const search = this.configuredSearch();
    if (search !== undefined) {
      return this.buildServicesSearchProvider(search);
    }
    return this.fromModelProvider(modelAlias);
  }

  hasWebSearchProvider(modelAlias?: string): boolean {
    return this.configuredSearch() !== undefined || this.modelSearchProvider(modelAlias) !== undefined;
  }

  private configuredSearch(): (ServicesConfig['webSearch'] & { baseUrl: string }) | undefined {
    const search = this.config.get<ServicesConfig>(SERVICES_SECTION)?.webSearch;
    if (nonEmptyString(search?.baseUrl) === undefined) return undefined;
    return search as ServicesConfig['webSearch'] & { baseUrl: string };
  }

  private modelSearchProvider(modelAlias?: string):
    | {
        modelId: string;
        model: ModelRecord;
        providerName: string;
        provider: ProviderConfig;
        searchUrl: string;
      }
    | undefined {
    const resolved = resolveActiveModelProvider(
      modelAlias,
      this.models,
      this.providers,
      this.config,
    );
    const searchUrl = nonEmptyString(resolved?.provider.searchUrl);
    if (resolved === undefined || searchUrl === undefined) return undefined;
    return { ...resolved, searchUrl };
  }

  private fromModelProvider(modelAlias?: string): WebSearchProvider | undefined {
    const resolved = this.modelSearchProvider(modelAlias);
    if (resolved === undefined) return undefined;
    const { modelId, model, providerName, provider, searchUrl } = resolved;
    const auth = resolveModelAuthMaterial({ modelId, model, provider, providerName });
    return new HttpWebSearchProvider({
      baseUrl: searchUrl,
      tokenProvider: this.providerTokenProvider(providerName, auth),
      apiKey: auth.apiKey,
      defaultHeaders: { ...this.identity.current().requestHeaders },
      customHeaders: provider.customHeaders,
    });
  }

  private providerTokenProvider(
    providerName: string,
    auth: ResolvedModelAuthMaterial,
  ): BearerTokenProvider | undefined {
    if (auth.apiKeyEnv !== undefined) {
      const envName = auth.apiKeyEnv;
      return {
        getAccessToken: async () => {
          const apiKey = nonEmptyString(process.env[envName]);
          if (apiKey === undefined) {
            throw new Error2(
              CONFIG_INVALID_ERROR_CODE,
              apiKeyEnvMissingMessage(providerName, envName),
            );
          }
          return apiKey;
        },
      };
    }
    return undefined;
  }

  private buildServicesSearchProvider(
    search: ServicesConfig['webSearch'] & { baseUrl: string },
  ): WebSearchProvider {
    return new HttpWebSearchProvider({
      baseUrl: search.baseUrl,
      apiKey: nonEmptyString(search.apiKey),
      defaultHeaders: { ...this.identity.current().requestHeaders },
      customHeaders: search.customHeaders,
    });
  }
}

function nonEmptyString(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
}

registerScopedService(
  LifecycleScope.App,
  IWebSearchProviderService,
  WebSearchProviderService,
  ScopeActivation.OnScopeCreated,
  'auth',
);
