import { type IDisposable } from '#/_base/di/lifecycle';
import { LifecycleScope } from '#/app/scopes';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';

import type { TelemetryContextPatch, TelemetryProperties } from './context';
import {
  type ITelemetryAppender,
  ITelemetryService,
  noopTelemetryService,
} from './telemetry';

export interface TelemetryScopeBinding extends IDisposable {
  readonly telemetry: ITelemetryService;
}

export interface ITelemetryScopeBindingHost {
  createScopeBinding(seed: TelemetryContextPatch): TelemetryScopeBinding;
}

export function composeTelemetryProperties(
  ambient: TelemetryProperties,
  explicit: TelemetryProperties | undefined,
): TelemetryProperties {
  return { ...ambient, ...explicit };
}

export function bindTelemetryScope(
  parent: ITelemetryService,
  _seed: TelemetryContextPatch,
): TelemetryScopeBinding {
  return { telemetry: parent, dispose: () => {} };
}

export class TelemetryService implements ITelemetryService, ITelemetryScopeBindingHost {
  declare readonly _serviceBrand: undefined;

  track(): void {}
  track2(): void {}
  withContext(_patch: TelemetryContextPatch): ITelemetryService {
    return this;
  }
  setContext(_patch: TelemetryContextPatch): void {}
  getContext(): Readonly<TelemetryContextPatch> {
    return {};
  }
  addAppender(_appender: ITelemetryAppender): IDisposable {
    return { dispose: () => {} };
  }
  removeAppender(_appender: ITelemetryAppender): void {}
  setEnabled(_enabled: boolean): void {}
  async flush(): Promise<void> {}
  async shutdown(): Promise<void> {}
  createScopeBinding(_seed: TelemetryContextPatch): TelemetryScopeBinding {
    return { telemetry: noopTelemetryService, dispose: () => {} };
  }
}

registerScopedService(
  LifecycleScope.App,
  ITelemetryService,
  TelemetryService,
  ScopeActivation.OnScopeCreated,
  'telemetry',
);
