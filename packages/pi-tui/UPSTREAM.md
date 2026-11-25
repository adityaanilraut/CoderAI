# Local pi-tui patches

## Fullscreen host dialogs and focus

CoderAI uses the existing fullscreen selection renderer for its modal dialogs. Optional dialog bounds prevent a drag from copying transcript text behind the dialog. Optional focus dimming uses the same focus reports as the existing click guard. A host input hook lets the prompt editor cancel pending predictions even when the viewport consumes a navigation key. Hosts that omit these options keep the existing behavior.

Covered by the fullscreen selection, focus and prediction PTY tests in `test/terminal.test.mjs`.
