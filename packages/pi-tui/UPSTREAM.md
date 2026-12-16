# Local pi-tui patches

## Fullscreen host dialogs and focus

CoderAI uses the existing fullscreen selection renderer for its modal dialogs. Optional dialog bounds prevent a drag from copying transcript text behind the dialog. Optional focus dimming uses the same focus reports as the existing click guard. A host input hook lets the prompt editor cancel pending predictions even when the viewport consumes a navigation key. Hosts that omit these options keep the existing behavior.

Covered by the fullscreen selection, focus and prediction PTY tests in `test/terminal.test.mjs`.

## Transcript search entry point

The host keeps `openTranscriptSearch(query?)` when incorporating Kimi Code's Ctrl+F search. It strips terminal control sequences from prefilled queries and leaves active host dialogs in focus.

Covered by the fullscreen search tests in `test/phase56-features.test.mjs` and `test/terminal-safety.test.mjs`.
