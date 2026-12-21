export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface RegistryOAuthRef {
  readonly storage: 'file' | 'keyring';
  readonly key: string;
  readonly oauthHost?: string | undefined;
}

export interface RegistryModelAliasOverrides {
  readonly maxContextSize?: number | undefined;
  readonly maxOutputSize?: number | undefined;
  readonly capabilities?: readonly string[] | undefined;
  readonly [key: string]: unknown;
}

export interface RegistryModelAliasUpgrade {
  readonly model: string;
  readonly migrationMarkdown: string;
  readonly retirementAt?: string | undefined;
}

export interface RegistryModelAlias {
  provider: string;
  model: string;
  maxContextSize: number;
  maxOutputSize?: number | undefined;
  capabilities?: readonly string[] | undefined;
  displayName?: string | undefined;
  supportEfforts?: readonly string[] | undefined;
  defaultEffort?: string | undefined;
  upgrade?: RegistryModelAliasUpgrade | undefined;
  overrides?: RegistryModelAliasOverrides | undefined;
  [key: string]: unknown;
}

export interface RegistryThinkingConfig {
  enabled?: boolean | undefined;
  effort?: string | undefined;
  keep?: string | undefined;
  [key: string]: unknown;
}

export interface RegistryConfigShape {
  providers: Record<string, unknown>;
  models?: Record<string, unknown> | undefined;
  defaultModel?: string | undefined;
  defaultProvider?: string | undefined;
  thinking?: RegistryThinkingConfig | undefined;
  [key: string]: unknown;
}
