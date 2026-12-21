import { LifecycleScope } from '#/app/scopes';
import { registerScopedService, ScopeActivation } from '#/_base/di/scope';

import type { BashParseOptions, BashParseResult } from './bashParser';
import { IBashParserService } from './bashParser';

export class BashParserService implements IBashParserService {
  declare readonly _serviceBrand: undefined;

  parse(_source: string, _options: BashParseOptions = {}): BashParseResult {
    return { ok: false, reason: 'aborted' };
  }
}

registerScopedService(
  LifecycleScope.App,
  IBashParserService,
  BashParserService,
  ScopeActivation.OnDemand,
  'bashParser',
);
