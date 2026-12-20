import { Event } from '#/_base/event';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { LifecycleScope } from '#/app/scopes';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';

import { ISessionToolPolicyGate } from './sessionToolPolicyGate';

export class NoopSessionToolPolicyGate implements ISessionToolPolicyGate {
  declare readonly _serviceBrand: undefined;

  readonly disabledTools: readonly string[];
  readonly onDidChange = Event.None as Event<void>;

  constructor(@IBootstrapService bootstrap?: IBootstrapService) {
    this.disabledTools = bootstrap?.args.disabledTools ?? [];
  }
}

registerScopedService(
  LifecycleScope.Session,
  ISessionToolPolicyGate,
  NoopSessionToolPolicyGate,
  ScopeActivation.OnScopeCreated,
  'sessionToolPolicyGate',
);
