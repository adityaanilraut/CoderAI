import { LifecycleScope } from '#/app/scopes';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { Error2 } from '#/_base/errors/errors';

import { AuthErrors } from '#/app/auth/errors';
import { IModelOAuthTokens } from '#/llm-adapter/model/model-oauth';
import type { OAuthRef } from '#/llm-adapter/provider/provider';

/**
 * Legacy OAuth model token adapter. External account sign-in uses dedicated
 * provider adapters (for example ChatGPT); generic OAuth refs are unsupported.
 */
export class ModelOAuthTokenAdapter implements IModelOAuthTokens {
  declare readonly _serviceBrand: undefined;

  async hasCachedAccessToken(_provider: string, _oauthRef: OAuthRef): Promise<boolean> {
    return false;
  }

  async getAccessToken(
    provider: string,
    _oauthRef: OAuthRef,
    _options?: { readonly force?: boolean },
  ): Promise<string> {
    throw new Error2(
      AuthErrors.codes.AUTH_LOGIN_REQUIRED,
      `OAuth provider "${provider}" is not supported. Configure an API key or use Sign in with ChatGPT.`,
    );
  }
}

registerScopedService(
  LifecycleScope.App,
  IModelOAuthTokens,
  ModelOAuthTokenAdapter,
  ScopeActivation.OnScopeCreated,
  'kosongConfig',
);
