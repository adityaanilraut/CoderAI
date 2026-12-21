# pi-tui

This package is a vendored fork of [`earendil-works/pi`](https://github.com/earendil-works/pi)'s `packages/tui`. Keep local patches minimal so upstream syncs stay straightforward.

Before modifying this package, read [UPSTREAM.md](./UPSTREAM.md).

## Modifying this package

Keep CoderAI product behavior inside `apps/coderai/src/tui` (composition, subclassing, host callbacks). Only modify `packages/pi-tui` when the public API cannot express the behavior.

Local patches must:

1. Fix a library defect (crash, rendering error) or add an extension point the host cannot reach.
2. Be additive: optional parameters, callbacks, or flags that default off.
3. Add an intent card in `UPSTREAM.md` and a test that fails without the change.

## Tests

Run `bun run test` from the repository root.
