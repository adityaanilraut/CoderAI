import { LifecycleScope } from '#/app/scopes';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { IConfigService } from '#/app/config/config';
import {
  effectiveModelConfig,
  nonEmpty,
  resolveModelProtocol,
  resolveModelAuthMaterial,
  resolveModelForReady,
  providerNameFromFlatModel,
  type ModelReadyFailureReason,
} from '#/llm-adapter/model/model-auth';
import { IModelService, type ModelRecord } from '#/llm-adapter/model/model';
import { IProviderService } from '#/llm-adapter/provider/provider';
import { readChatGPTAccount } from '#/llm-adapter/provider/chatgpt-auth';
import { usesVertexAI } from '#/llm-adapter/provider/provider-definition';
import { ITelemetryService } from '#/app/telemetry/telemetry';

import {
  AuthCredentialEnvMissingError,
  AuthModelNotResolvedError,
  AuthProvisioningRequiredError,
  AuthTokenMissingError,
  type AuthStatus,
  IAuthSummaryService,
} from './auth';

export class AuthSummaryService implements IAuthSummaryService {
  declare readonly _serviceBrand: undefined;

  constructor(
    @IConfigService private readonly config: IConfigService,
    @IProviderService private readonly providerService: IProviderService,
    @IModelService private readonly modelService: IModelService,
    @ITelemetryService private readonly telemetry: ITelemetryService,
  ) {}

  async summarize(): Promise<readonly AuthStatus[]> {
    const statuses: AuthStatus[] = [];
    const providers = this.providerService.list();
    for (const [name, provider] of Object.entries(providers)) {
      if (provider.type === 'chatgpt') {
        try {
          await readChatGPTAccount();
          statuses.push({ loggedIn: true, provider: name });
        } catch {
          statuses.push({ loggedIn: false, provider: name });
        }
      }
    }
    return statuses;
  }

  async ensureReady(modelOverride?: string): Promise<void> {
    try {
      await this.config.reload();
      const providers = this.providerService.list();
      const models = this.modelService.list();
      const modelId = modelOverride ?? this.modelService.getDefaultModel();
      const configured = modelId === undefined || modelId === '' ? undefined : models[modelId];
      if (Object.keys(providers).length === 0 && !isProviderlessModel(configured)) {
        throw new AuthProvisioningRequiredError();
      }
      const resolution = resolveModelForReady(
        modelId,
        models,
        providers,
        this.providerService.getDefaultProvider(),
      );
      if (!resolution.resolved) {
        throw unresolvedModelError(modelId, resolution.reason, configured);
      }

      const model = effectiveModelConfig(configured as ModelRecord);
      const providerId =
        model.providerId ?? model.provider ?? this.providerService.getDefaultProvider();
      const provider = providerId === undefined ? undefined : this.providerService.get(providerId);
      const providerName = (providerId ?? providerNameFromFlatModel(model)) as string;

      const auth = resolveModelAuthMaterial({
        modelId: modelId as string,
        model,
        provider,
        providerName,
      });
      if (provider?.type === 'chatgpt') {
        await readChatGPTAccount();
        return;
      }
      if (auth.apiKey !== undefined) return;
      if (auth.aws !== undefined) return;
      if (auth.apiKeyEnv !== undefined) {
        if (nonEmpty(process.env[auth.apiKeyEnv]) !== undefined) return;
        throw new AuthCredentialEnvMissingError(providerName, auth.apiKeyEnv);
      }
      if (resolveModelProtocol(model, provider) === 'google-genai' && usesVertexAI(provider, model.baseUrl)) {
        return;
      }
      throw new AuthTokenMissingError(providerName);
    } catch (error) {
      this.telemetry.track2('auth_ensure_ready_failed', {
        reason: ensureReadyFailureReason(error) ?? 'unexpected',
        has_model_override: modelOverride !== undefined,
      });
      throw error;
    }
  }
}

function unresolvedModelError(
  modelId: string | undefined,
  reason: ModelReadyFailureReason,
  configured: ModelRecord | undefined,
): AuthModelNotResolvedError {
  if (reason === 'no-default') {
    return new AuthModelNotResolvedError(undefined);
  }
  if (reason === 'provider-missing' && configured !== undefined) {
    const model = effectiveModelConfig(configured);
    return new AuthModelNotResolvedError(modelId, model.providerId ?? model.provider);
  }
  return new AuthModelNotResolvedError(modelId);
}

function ensureReadyFailureReason(
  error: unknown,
): 'provisioning_required' | 'model_not_resolved' | 'token_missing' | undefined {
  if (error instanceof AuthProvisioningRequiredError) return 'provisioning_required';
  if (error instanceof AuthModelNotResolvedError) return 'model_not_resolved';
  if (error instanceof AuthTokenMissingError) return 'token_missing';
  if (error instanceof AuthCredentialEnvMissingError) return 'token_missing';
  return undefined;
}

function isProviderlessModel(model: ModelRecord | undefined): boolean {
  if (model === undefined) return false;
  const effective = effectiveModelConfig(model);
  return (
    effective.providerId === undefined &&
    effective.provider === undefined &&
    providerNameFromFlatModel(effective) !== undefined
  );
}

registerScopedService(
  LifecycleScope.App,
  IAuthSummaryService,
  AuthSummaryService,
  ScopeActivation.OnScopeCreated,
  'auth',
);
