# CoderAI Phase 2 & Phase 3 Implementation Plan

## 1. Header & Baseline State

- **Repository:** `/Users/aditya/Desktop/CoderAI` (pure CLI agent tool, Bun `1.4.4`, bundled CLI `dist/coderai.mjs` + standalone native executable via `scripts/build-bun.mjs`).
- **Phase 1 Status (Complete & Verified):**
  - Rebased onto upstream `MoonshotAI/kimi-code` `c6dec96a` (post-`v2.7.3`): `packages/kosong` removed and replaced by `packages/core`; `agent-core-v2`, `node-sdk`, `klient`, `pi-tui`, and `oauth` rebased/cherry-picked onto upstream with `@coderai/*` scoping; `minidb`, `session-import`, and `tree-sitter-bash` retained.
  - All 7 workspace packages (`agent-core-v2`, `node-sdk`, `session-import`, `pi-tui`, `klient`, `oauth`, `core`) pass `bun x tsc --noEmit`.
  - Root `bun run typecheck`, `bun run build`, `bun run test` (**292 pass / 4 skip / 0 fail** across 42 files), `bun run test:native` (`test/native.test.mjs` 4/4 pass + native PTY `test/phase56-features.test.mjs` 5/5 pass), and the hygiene check (`@moonshot-ai/|@coderai/kosong|kimi-code-product`) all pass with exit code `0`.
- **Gap Summary:** The engine and SDK foundations for Phases 2 and 3 already live inside `packages/*`, while the user-facing CLI/TUI wiring in `apps/coderai/src/` (plus a small number of missing SDK/RPC surface wrappers in `packages/node-sdk/src/` and `packages/agent-core-v2/`) remains to be implemented and tested.

---

## 2. Non-Negotiable CoderAI Constraints & Invariants

1. **Pure CLI Agent Tool Only:** Exclude desktop, VS Code, web/server (`kap-server`), remote relay/QR control, Kimi Cloud OAuth/billing/feedback surveys, telemetry pipelines, and legacy `~/.kimi` migration features.
2. **Security, Privacy & Isolation Hardening:**
   - Keep `~/.coderai` and `.coderai/` config/state isolation and `0o700`/`0o600` file/directory modes.
   - Preserve `proper-lockfile` + atomic temp-file writes for `config.toml`, `tui.toml`, and `session_index.jsonl`.
   - Keep telemetry off by default (and reject telemetry enablement).
   - Preserve MCP credential-grant env stripping (`[[mcp.credential_grants]]`, `SAFE_INHERITED_VARIABLES`, `inheritEnv: false`), file-tool symlink/TOCTOU/credential-path guards, plugin ZIP size/entry/mode limits, and transactional `/undo` (`revertFiles` + checkpoint quiescence).
3. **Unbundled Bun Test Loader Rule:** Any `apps/coderai/src/` file directly imported by unbundled `.test.mjs` tests **must use `import type` only** from `@coderai/sdk` (never runtime value imports from `@coderai/sdk`), because Bun v1.4.4 fails to resolve `#/*` subpath imports inside `packages/node-sdk/package.json` across workspace symlinks when unbundled.
4. **Build Before CLI/PTY Tests:** Always run `bun run build` before running CLI or PTY tests — `test/fixture.mjs` executes the built `dist/coderai.mjs` bundle rather than raw TypeScript sources.
5. **Native Bundle License Compliance:** Any newly bundled npm dependency whose package root lacks a `LICENSE`/`NOTICE` file must have a matching fallback file placed at `third-party-licenses/<name-with-hyphens>-<version>.LICENSE` so `scripts/native-licenses.mjs` and `bun run test:native` pass.

---

## 3. Phase 2 — High-Impact Pure-CLI Features

### 2.1 Amazon Bedrock Provider & Vertex AI Ergonomics
- **Existing Foundation:** `ProviderTypeSchema` in `packages/node-sdk/src/config/schema.ts` already supports `'bedrock'` (`baseUrl` is optional; `project`, `location`, and `env` fields are already defined in `ProviderConfigSchema`), alongside `'vertexai'` ADC and Bedrock signing in `packages/core`.
- **Implementation:**
  - Add `'bedrock'` to `providerTypes` in `apps/coderai/src/config-commands.ts`.
  - Allow `baseUrl` to be optional for `bedrock` (and `vertexai` when using defaults/location), and allow default AWS credential chain / Google ADC without requiring a dummy `apiKeyEnv` when using ambient credentials.
  - Add an **Amazon Bedrock** preset and protocol option in `apps/coderai/src/setup.ts` (`presets` and `protocols`), plus any matching CLI provider options in `apps/coderai/src/main.ts` (`providers add/update`).

### 2.2 `Ctrl+B` Foreground-to-Background Detach & Foreground Agents in `/tasks`
- **Existing Foundation:** `Session.detachBackgroundTask(taskId)` and `Session.listBackgroundTasks()` already exist in `packages/node-sdk/src/session.ts`.
- **Implementation:**
  - In `apps/coderai/src/tui/app.ts` (`view.onTaskBrowser` and active-turn keybinding handling), when a turn is `busy` with a running detachable foreground Bash command or subagent, bind `Ctrl+B` to detach it via `session.detachBackgroundTask(taskId)` (opening `/tasks` only when idle or when no detachable foreground task is active).
  - Add a subtle status/hint indicator after ~10 seconds of foreground Bash/agent execution reminding the user of `Ctrl+B`.
  - Update `/tasks` in `apps/coderai/src/tui/commands.ts` so live foreground agents appear alongside background tasks with inspect / detach / stop actions.

### 2.3 Persistent User & Project Permission Rules in Approval Dialog
- **Existing Foundation:** `IAgentPermissionRulesService.addRules(rules)` (`packages/agent-core-v2/src/agent/permissionRules/permissionRulesService.ts`) and `IProjectPermissionRulesService.appendRules(rules)` (`packages/agent-core-v2/src/agent/permissionRules/projectPermissionRulesService.ts`) already support `'session-runtime'`, `'project'` (`.coderai/local.toml`), and `'user'` (`~/.coderai/config.toml`), and load persisted rules on session startup. However, `ApprovalScope` (`packages/node-sdk/src/interaction.ts` and `packages/agent-core-v2/src/agent/interaction/approval.ts`) currently only permits `'session'`, and `Session` does not yet expose `addPermissionRules` or multi-scope approval persistence.
- **Implementation:**
  - Extend `ApprovalScope` (in `packages/agent-core-v2/src/agent/interaction/approval.ts`, `packages/agent-core-v2/src/agent/toolApproval/toolApprovalService.ts`, and `packages/node-sdk/src/interaction.ts`) to support `'session' | 'project' | 'user'` (and/or expose `session.addPermissionRules(rules)` on `Session` / `SDKRpcClientV2` if direct rule edits are needed).
  - Update `apps/coderai/src/tui/approval-dialog.ts` and `apps/coderai/src/tui/app.ts` to offer `"Always (this session)"`, `"Always (this project)"`, and `"Always (user)"` with clear persistence labels, while preserving existing `yes`, `always`, `/yolo`, `feedback`, and `no` shortcuts/inputs so existing PTY tests remain intact.
  - Ensure `'project'` rule persistence checks/respects workspace trust before loading or writing `.coderai/local.toml`.

### 2.4 `follow_up_behavior` (`queue` vs `steer`) & Mid-Request Steering UX
- **Existing Foundation:** `Session.steer(text)` (`packages/node-sdk/src/session.ts`) triggers immediate mid-request interruption via `Loop.sendNow`, and `apps/coderai/src/runtime.ts` already handles `steeredPending` across `turn.ended` (`continuation === 'turn'`).
- **Implementation:**
  - Add `follow_up_behavior: 'queue' | 'steer'` (default `'queue'` so existing behavior and tests are preserved by default) to `apps/coderai/src/tui/config.ts` (`tui.toml` schema + `TuiConfig`) and `apps/coderai/src/tui/settings.ts` (`/settings`).
  - Wire busy Enter submission in `apps/coderai/src/tui/app.ts` to follow `follow_up_behavior`, keep explicit steer (`Ctrl+S` / `/steer`) and an opposite-action binding (`Ctrl+Q` / `Mod+Enter`) working, and render pending steered messages distinctly/faded in the transcript until adopted.

### 2.5 Busy `/model`, `/effort`, `/compact`, `/fork` & In-Place `/goal edit`
- **Existing Foundation:** `Session.setModel`, `Session.setThinking`, `Session.compact`, `Session.editGoalObjective` (`packages/node-sdk/src/session.ts`), and `CoderaiHarness.forkSession` (`packages/node-sdk/src/coderai-harness.ts`).
- **Implementation:**
  - Allow `/model`, `/effort`, `/compact`, and `/fork` while `busy === true` in `apps/coderai/src/tui/app.ts` and `apps/coderai/src/tui/commands.ts` (applying model/effort cleanly on the next step/turn, queuing `/compact`, and forking cleanly without rejecting because a turn is running).
  - Add an interactive turn selector when `/fork` is invoked without a turn index argument.
  - Add `/goal edit <objective>` in `apps/coderai/src/tui/commands.ts` / `app.ts` calling `session.editGoalObjective({ objective })`.

### 2.6 `coderai providers catalog list|add` (`models.dev` CLI Import)
- **Existing Foundation:** `ModelsDevImportService` (`packages/agent-core-v2/src/app/kosongConfig/modelsDevImportService.ts`) and catalog helpers (`packages/node-sdk/src/catalog.ts`) are already present and preserve CoderAI's hardened security and concurrency controls.
- **Implementation:**
  - Expose thin wrappers on `CoderaiHarness` / `SDKRpcClientV2` (`listCatalogProviders`, `getCatalogProvider`, `importCatalogProvider`) in `packages/node-sdk/src/`.
  - Wire `coderai providers catalog list [providerId]` and `coderai providers catalog add <providerId>` in `apps/coderai/src/main.ts` and `apps/coderai/src/config-commands.ts` (and optionally `/provider catalog` in TUI), strictly preserving credential separation so registry keys are never silently reused as inference keys.

### 2.7 Subagent `primary` Alias Cleanup & Configurable Workspace Trust
- **Implementation:**
  - Review `apps/coderai/src/tui/commands.ts` (`/secondary-model` / `/subagent-model`) where `primary` is currently blocked — align with upstream where `primary` is an ordinary alias unless an explicit CoderAI guard is desired.
  - Verify `[workspace] require_trust = false` and git-repo implicit project trust inheritance (`#5204`) work coherently across `apps/coderai/src/runtime.ts`, `apps/coderai/src/main.ts`, and `test/trust-dialog.test.mjs`.

### Phase 2 Verification Tests
Add targeted unit, CLI, and PTY tests covering:
- Bedrock provider configuration validation and setup/CLI presets (`config-commands` / `setup`).
- `Ctrl+B` detaching a running foreground task + `/tasks` displaying foreground agents and background tasks.
- Approval dialog persisting rules to project (`.coderai/local.toml`, trust-gated) and user (`~/.coderai/config.toml`).
- `follow_up_behavior` setting persistence and Enter-to-steer vs Enter-to-queue behavior.
- Busy `/model`, `/effort`, `/compact`, `/fork` (with interactive picker), and `/goal edit`.
- `coderai providers catalog list|add` tested against a local HTTP fixture (no live network requests).

---

## 4. Phase 3 — Fullscreen TUI Polish & Optional Power Features

### 3.1 Fullscreen Transcript Folding & Visual Polish
- Add `[transcript]` config (`tool_call_density`: `'compact' | 'balanced' | 'detailed' | 'ungrouped'`, and `thinking`: `'grouped' | 'ungrouped'`) to `apps/coderai/src/tui/config.ts` and `/settings` (`apps/coderai/src/tui/settings.ts`) with live transcript preview.
- Highlight the `Thinking` header with an elapsed timer, support live `Ctrl+O` thinking expansion while streaming, display turn duration and completion timestamp, adopt `@coderai/pi-tui`'s shared `animation-frame` clock (`packages/pi-tui/src/animation-frame.ts`) + `KIMI_CODE_TUI_ANIMATION_FPS`, and fall back automatically from fullscreen on `tmux -CC`, Termux, or `TERM=dumb`.

### 3.2 Fullscreen Mouse, Selection & Clipboard Upgrades
- Add `copy_on_select` preference in `tui.toml` and `/settings`.
- Support `Ctrl-C`/`Cmd-C` copy of selected text in fullscreen transcript, preserve/extend tmux & Linux clipboard compatibility (`apps/coderai/src/clipboard-text.ts`) with `KIMI_CODE_CLIPBOARD_OSC52=1` opt-in (system clipboard only outside SSH/mosh by default).
- Enable mouse text selection in fullscreen dialogs (approval, settings, permission, trust) and add focus fade + focus-regain click guard.

### 3.3 OSC 7501 Program Status Reporting
- Wire `formatProgramStatus` / `ProgramStatus` (`packages/pi-tui/src/index.ts`, `packages/pi-tui/src/program-status.ts`) into `apps/coderai/src/tui/` so main-session and subagent lifecycle states (`running`, awaiting approval, awaiting question, completed) emit OSC 7501 sequences cleanly on supported terminals and tmux passthrough.

### 3.4 Experimental Next-Prompt Predictions
- Render ghost-text next-prompt suggestions after completed turns (`Tab` / `Right Arrow` to accept; dismiss/cancel via `session.cancelPromptPrediction(predictionId, reason)` on typing or navigation), gated behind the existing `prompt_prediction` experimental flag.

### 3.5 Completion & Skill UX Polish
- Leverage faster bounded `fs:suggest` with opt-in hidden/gitignored matching and preview debounce in `@coderai/pi-tui`.
- Surface source labels when disambiguating same-name skills across user/project/plugin/additional workspace roots.

### 3.6 Optional Power Features (Confirm Scope Before Starting)
Decide explicitly at the start of Phase 3 (or split into follow-up PRs) which of these pure-CLI power features to include:
1. **Remote Execution Targets (`--environment`, `--environment-cwd`, `coderai exec-server --listen stdio`):** Engine support in `packages/agent-core-v2/src/remote/` and `packages/node-sdk/src/exec-server.ts` already exists (runs over system `ssh`/`docker` binaries with zero native addons); wire CLI flags & subcommand in `apps/coderai/src/main.ts` and security-audit credential/env forwarding.
2. **ACP Host Subcommand (`coderai acp`):** Port upstream's pure stdio `packages/acp-server` (over `@agentclientprotocol/sdk`, zero HTTP/web/desktop dependencies) with `~/.coderai` isolation and workspace-trust enforcement.
3. **`--output-format text|stream-json`:** Add optional compatibility alias/serializer in `apps/coderai/src/headless.ts` & `main.ts` while keeping CoderAI's `--json` NDJSON event schema backward-compatible.
4. **Structured Plugin Marketplace Installs & Targeted Doctor Subcommands:** Digest-verified plugin marketplace UX and `coderai doctor config|tui` subcommands.

---

## 5. Verification Gate (Required at End of Phase 2 and Phase 3)

Run all checks after final edits and confirm exit code `0`:

```sh
# 1. Per-package TypeScript check across all 7 workspace packages
for pkg in packages/agent-core-v2 packages/node-sdk packages/session-import packages/pi-tui packages/klient packages/oauth packages/core; do
  (cd "$pkg" && bun x tsc --noEmit) || exit 1
done

# 2. Root typecheck & production bundle
bun run typecheck && bun run build

# 3. Hygiene check (must print zero matches)
! grep -rnE '@moonshot-ai/|@coderai/kosong|kimi-code-product' packages/ apps/

# 4. Full test suite (42+ files)
bun run test

# 5. Standalone native binary build, license check, and tests
bun run test:native
```
