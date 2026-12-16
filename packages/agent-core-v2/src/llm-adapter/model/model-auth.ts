import { Error2 } from '#/_base/errors/errors';
import { isRegistryCredential, readCustomRegistrySource } from '@coderai/oauth';
import {
  credentialConflictMessage,
  declaredProviderCredential,
} from '@coderai/oauth/provider-credential';
import {
  BUDGET_THINKING_EFFORTS,
  matchKnownAnthropicModelProfile,
  matchUnknownClaudeProfile,
} from '@coderai/core/llm/builtin/protocol/anthropic/legalize';
import {
  bedrockWireProtocolOf,
  inferBedrockProtocol,
  resolveBedrockBaseUrl,
  stripBedrockInferenceProfilePrefix,
} from '@coderai/core/llm/builtin/provider/bedrock/routing';

import { CONFIG_INVALID_ERROR_CODE } from '../contract/errors';
import { ProtocolSchema, type Protocol } from '../protocol/protocol';
import type { IProviderService, ProviderConfig, ProvidersSection } from '../provider/provider';
import { explainProviderEndpoint, getProviderDefinition, usesVertexAI } from '../provider/provider-definition';

import type { IModelService, ModelRecord, ModelsSection } from './model';
import type { ResolvedModelAuthMaterial } from './model.types';
import { drivesThinkingThroughTraits } from './thinking';

export function resolveModelAuthMaterial(args: {
  readonly modelId: string;
  readonly model: ModelRecord;
  readonly provider: ProviderConfig | undefined;
  readonly providerName: string;
}): ResolvedModelAuthMaterial {
  if (args.provider?.type === 'chatgpt') {
    if (args.provider.apiKey || args.provider.apiKeyEnv || args.provider.baseUrl || args.provider.oauth ||
        args.model.apiKey || args.model.baseUrl || args.model.oauth ||
        (args.model.protocol && args.model.protocol !== 'openai_responses')) {
      throw new Error2(CONFIG_INVALID_ERROR_CODE, 'ChatGPT requires direct sign-in without a custom endpoint, protocol or API key.');
    }
    return {};
  }
  const modelApiKey = nonEmpty(args.model.apiKey);
  const registry = readCustomRegistrySource(args.provider);
  const credentialError = () => new Error2(
    CONFIG_INVALID_ERROR_CODE,
    `Provider "${args.providerName}" requires inference credentials separate from its registry authentication. Configure an inference API key in /setup or with providers update.`,
  );
  if (modelApiKey !== undefined && args.model.oauth !== undefined) {
    throw new Error2(
      CONFIG_INVALID_ERROR_CODE,
      credentialConflictMessage('Model', args.modelId, 'apiKey', 'oauth'),
    );
  }
  if (modelApiKey !== undefined) {
    if (isRegistryCredential(args.provider, modelApiKey)) throw credentialError();
    return { apiKey: modelApiKey };
  }
  if (args.model.oauth !== undefined) {
    return {
      oauth: args.model.oauth,
      oauthProviderKey: args.model.providerId ?? args.model.provider,
    };
  }

  const providerAuthType = endpointTypeForModel(args.model, args.provider);
  const providerEndpoint =
    providerAuthType === undefined
      ? {}
      : explainProviderEndpoint(
          providerAuthType,
          args.provider?.env ?? {},
          resolveModelProtocol(args.model, args.provider),
        );
  const providerKey = nonEmpty(args.provider?.apiKey);
  const usesRegistryKey = providerKey !== undefined && isRegistryCredential(args.provider, providerKey);
  const declared = declaredProviderCredential(
    usesRegistryKey ? { ...args.provider, apiKey: undefined } : args.provider ?? {},
    args.providerName,
  );
  if (declared.kind === 'conflict') {
    throw new Error2(CONFIG_INVALID_ERROR_CODE, declared.message);
  }
  if (declared.kind === 'inline') {
    return { apiKey: declared.apiKey };
  }
  if (declared.kind === 'env') {
    if (
      registry?.apiKeyEnv === declared.apiKeyEnv ||
      isRegistryCredential(args.provider, process.env[declared.apiKeyEnv]?.trim() ?? '', declared.apiKeyEnv)
    ) {
      throw credentialError();
    }
    return { apiKeyEnv: declared.apiKeyEnv };
  }
  if (registry !== undefined) throw credentialError();
  const endpointApiKey = nonEmpty(providerEndpoint.apiKey);
  if (endpointApiKey !== undefined && args.provider?.oauth !== undefined) {
    throw new Error2(
      CONFIG_INVALID_ERROR_CODE,
      credentialConflictMessage('Provider', args.providerName, 'apiKey', 'oauth'),
    );
  }
  if (endpointApiKey !== undefined) {
    return { apiKey: endpointApiKey };
  }
  if (args.provider?.oauth !== undefined) {
    return {
      oauth: args.provider.oauth,
      oauthProviderKey: args.model.providerId ?? args.model.provider,
    };
  }
  if (args.provider?.type === 'bedrock') {
    const bearer = nonEmpty(process.env['AWS_BEARER_TOKEN_BEDROCK']);
    if (bearer !== undefined) return { apiKey: bearer };
    const env = args.provider.env ?? {};
    const region = nonEmpty(env['AWS_REGION']) ?? nonEmpty(env['AWS_DEFAULT_REGION']);
    const profile = nonEmpty(env['AWS_PROFILE']);
    return {
      aws: {
        region: region ?? process.env['AWS_REGION'] ?? process.env['AWS_DEFAULT_REGION'],
        profile: profile ?? process.env['AWS_PROFILE'],
      },
    };
  }
  if (providerAuthType === undefined) return {};
  const standard = explainProviderEndpoint(
    providerAuthType,
    process.env,
    resolveModelProtocol(args.model, args.provider),
  );
  if (standard.apiKey !== undefined) return { apiKey: standard.apiKey };
  return {};
}

export function effectiveModelConfig(
  model: ModelRecord,
  providerType?: string,
): ModelRecord {
  const { overrides, ...base } = model;
  const effective: ModelRecord = overrides === undefined ? model : { ...base, ...overrides };
  if (
    overrides?.supportEfforts !== undefined &&
    overrides.defaultEffort === undefined &&
    effective.defaultEffort !== undefined &&
    !overrides.supportEfforts.includes(effective.defaultEffort)
  ) {
    delete effective.defaultEffort;
  }
  const clamped =
    effective.maxInputSize !== undefined &&
    effective.maxContextSize !== undefined &&
    effective.maxInputSize > effective.maxContextSize
      ? { ...effective, maxInputSize: effective.maxContextSize }
      : effective;
  return withAnthropicProfile(clamped, providerType);
}

export function withAnthropicProfile(model: ModelRecord, providerType?: string): ModelRecord {
  const rawWireName = model.name ?? model.model;
  const wireName =
    providerType === 'bedrock' && rawWireName !== undefined
      ? stripBedrockInferenceProfilePrefix(rawWireName)
      : rawWireName;
  const protocol = model.protocol ?? providerType;
  const profile =
    wireName === undefined
      ? undefined
      : providerType !== undefined && !drivesThinkingThroughTraits(providerType) && protocol === 'anthropic'
        ? (matchKnownAnthropicModelProfile(wireName) ?? matchUnknownClaudeProfile(wireName))
        : matchKnownAnthropicModelProfile(wireName);
  if (profile === undefined) return model;
  const capability = profile.canDisableThinking ? 'thinking' : 'always_thinking';
  const capabilities = model.capabilities ?? [];
  const hasCapability = capabilities.some(
    (candidate) => candidate.trim().toLowerCase() === capability,
  );
  const supportEfforts =
    model.supportEfforts ??
    (model.adaptiveThinking === false ? [...BUDGET_THINKING_EFFORTS] : [...profile.efforts]);
  return {
    ...model,
    capabilities: hasCapability ? capabilities : [...capabilities, capability],
    supportEfforts,
    defaultEffort:
      model.defaultEffort ?? (supportEfforts.includes('high') ? 'high' : undefined),
  };
}

export function deriveProviderId(baseUrl: string): string {
  try {
    const url = new URL(baseUrl);
    return url.host;
  } catch {
    return baseUrl;
  }
}

export function providerNameFromFlatModel(model: ModelRecord): string | undefined {
  const baseUrl = nonEmpty(model.baseUrl);
  return baseUrl === undefined ? undefined : deriveProviderId(baseUrl);
}

export function resolveModelProtocol(
  model: ModelRecord,
  provider: ProviderConfig | undefined,
): Protocol | undefined {
  if (model.protocol !== undefined) {
    return model.protocol;
  }
  const providerType = provider?.type;
  if (providerType !== undefined) {
    if (providerType === 'vertexai') return 'google-genai';
    const asProtocol = ProtocolSchema.safeParse(providerType);
    if (asProtocol.success) {
      return asProtocol.data;
    }
    const definition = getProviderDefinition(providerType);
    if (definition !== undefined) {
      if (providerType === 'bedrock') {
        const wireName = model.name ?? model.model;
        const inferred = wireName === undefined ? undefined : inferBedrockProtocol(wireName);
        if (inferred !== undefined) return inferred;
      }
      return definition.baseProtocol;
    }
  }
  return undefined;
}

export function resolveEndpointBaseUrl(
  model: ModelRecord,
  provider: ProviderConfig,
  providerId?: string,
): string | undefined {
  const fromModel = nonEmpty(model.baseUrl);
  if (fromModel !== undefined) {
    return fromModel;
  }
  const fromProvider = nonEmpty(provider.baseUrl);
  if (fromProvider !== undefined) {
    return fromProvider;
  }
  const endpointType = endpointTypeForModel(model, provider);
  const endpoint =
    endpointType === undefined
      ? {}
      : explainProviderEndpoint(endpointType, provider.env ?? {}, resolveModelProtocol(model, provider));
  const fromEndpoint = nonEmpty(endpoint.baseUrl);
  if (fromEndpoint !== undefined) return fromEndpoint;
  if (provider.type === 'bedrock') {
    const wireName = nonEmpty(model.name ?? model.model);
    const protocol =
      bedrockWireProtocolOf(model.protocol) ??
      (wireName === undefined ? undefined : inferBedrockProtocol(wireName)) ??
      'openai';
    const env = { ...process.env, ...Object.fromEntries(Object.entries(provider.env ?? {}).filter(([, value]) => nonEmpty(value) !== undefined)) };
    const baseUrl = resolveBedrockBaseUrl(protocol, env);
    if (baseUrl === undefined) {
      const id = providerId ?? 'bedrock';
      throw new Error2(
        CONFIG_INVALID_ERROR_CODE,
        `Provider "${id}" could not resolve an AWS region to build the endpoint URL. Set AWS_REGION (or AWS_DEFAULT_REGION) in the provider's [providers.${id}.env] sub-table, or export it in the environment.`,
      );
    }
    return baseUrl;
  }
  return undefined;
}

function endpointTypeForModel(model: ModelRecord, provider: ProviderConfig | undefined): string | undefined {
  const type = provider?.type ?? model.protocol;
  return type === 'google-genai' && usesVertexAI(provider, nonEmpty(model.baseUrl))
    ? 'vertexai'
    : type;
}

export type ModelReadyFailureReason =
  | 'no-default'
  | 'dangling-alias'
  | 'provider-missing'
  | 'unresolvable';

export type ModelReadyResolution =
  | { readonly resolved: true }
  | { readonly resolved: false; readonly reason: ModelReadyFailureReason };

export function resolveModelForReady(
  modelId: string | undefined,
  models: Readonly<Record<string, ModelRecord>>,
  providers: Readonly<Record<string, ProviderConfig>>,
  defaultProvider?: string,
): ModelReadyResolution {
  if (modelId === undefined || modelId.trim().length === 0) {
    return { resolved: false, reason: 'no-default' };
  }
  const configured = models[modelId];
  if (configured === undefined) {
    return { resolved: false, reason: 'dangling-alias' };
  }
  const model = effectiveModelConfig(configured);
  const fallbackProvider =
    defaultProvider === undefined || defaultProvider.trim().length === 0 ? undefined : defaultProvider;
  const providerId = model.providerId ?? model.provider ?? fallbackProvider;
  const provider = providerId === undefined ? undefined : providers[providerId];
  if (providerId !== undefined && provider === undefined) {
    return { resolved: false, reason: 'provider-missing' };
  }
  const providerName = providerId ?? providerNameFromFlatModel(model);
  if (providerName === undefined) {
    return { resolved: false, reason: 'unresolvable' };
  }
  if (nonEmpty(model.name ?? model.model) === undefined) {
    return { resolved: false, reason: 'unresolvable' };
  }
  const maxContextSize = model.maxContextSize;
  if (maxContextSize === undefined || maxContextSize <= 0) {
    return { resolved: false, reason: 'unresolvable' };
  }
  if (resolveModelProtocol(model, provider) === undefined) {
    return { resolved: false, reason: 'unresolvable' };
  }
  return { resolved: true };
}

export function resolveActiveModelProvider(
  modelAlias: string | undefined,
  models: Pick<IModelService, 'get'> & Partial<Pick<IModelService, 'getDefaultModel'>>,
  providers: Pick<IProviderService, 'get'> & Partial<Pick<IProviderService, 'getDefaultProvider'>>,
  config?: { get<T>(domain: string): T | undefined },
):
  | {
      readonly modelId: string;
      readonly model: ModelRecord;
      readonly providerName: string;
      readonly provider: ProviderConfig;
    }
  | undefined {
  const modelId =
    nonEmpty(modelAlias) ??
    nonEmpty(models.getDefaultModel?.()) ??
    nonEmpty(config?.get<string>('defaultModel'));
  if (modelId === undefined) return undefined;
  const model = models.get(modelId) ?? config?.get<ModelsSection>('models')?.[modelId];
  if (model === undefined) return undefined;
  const providerName =
    nonEmpty(model.providerId) ??
    nonEmpty(model.provider) ??
    nonEmpty(providers.getDefaultProvider?.()) ??
    nonEmpty(config?.get<string>('defaultProvider'));
  if (providerName === undefined) return undefined;
  const provider =
    providers.get(providerName) ?? config?.get<ProvidersSection>('providers')?.[providerName];
  if (provider === undefined) return undefined;
  return { modelId, model, providerName, provider };
}

export function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
}
