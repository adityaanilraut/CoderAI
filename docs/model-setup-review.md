# CoderAI setup and model review

## What went wrong

| Previous behavior | Consequence | Change |
| --- | --- | --- |
| The OpenAI preset always selected Chat Completions. Responses was buried under custom protocols. The legacy login command printed instructions. | There was no account-backed inference path. A user trying to use a ChatGPT subscription could end up using separately billed API requests. | Setup offers distinct ChatGPT and OpenAI API connections. Existing aliases keep their protocol. |
| Only the add-model wizard requested provider metadata. The conversation picker and CLI read saved aliases. | Users had to leave the picker to find a newly released model. A model could stay listed after losing access. | Each browse requests metadata. The conversation picker marks saved IDs missing from a successful response and offers new IDs for explicit selection. |
| Refresh delegated to the registry and managed-provider service, which skips ordinary API providers. An empty result produced a success message. | A skipped provider looked current. | Refresh checks remaining supported providers and reports model counts or failures. If no providers can be checked, it says so. |
| Discovery required an explicit URL, and compatible services could inherit a vendor key from the shell based on protocol alone. | A valid configuration could fail discovery, or an unrelated gateway could receive credentials during browsing. | Discovery resolves standard endpoints and requires explicit credentials on custom hosts. Redirects are rejected. Registry reads use the separate registry credential. |
| The dashboard counted models without checking for a missing named environment variable. Editing a connection offered to keep credentials even after a host change. | Setup could imply a model was usable or carry a credential to a different host. | Setup highlights missing variables, guides the next step and asks for credentials when changing a key-based provider's host. |
| Some model lists provide only identifiers. Capability detection in the engine recognizes a limited set of model families. | An ID alone cannot establish the context limit, supported inputs, pricing, or tool support. | Setup uses reported metadata, offers manual edits and labels the fallback ChatGPT budget. Codex exposes reasoning and input capabilities separately from the OpenAI API list. |

## Refresh behavior

- The [model discovery code](../apps/coderai/src/setup-models.ts) reads direct provider catalogs and custom registries. Direct HTTP requests have a 10-second deadline. Google and Anthropic pagination is bounded. The Codex list uses a 15-second deadline and follows cursors. An empty response or provider error never removes a saved alias during browsing.
- [The conversation picker](../apps/coderai/src/tui/model-picker.ts) checks the provider when selected. The secondary picker and CLI listing check supported saved connections together. Setup checks providers with saved models when choosing a default and offers providers without models through the add-model flow. Ordinary prompts and direct alias switches do not trigger background polling.
- Only the selected ID becomes a new alias. The default and existing model settings stay intact unless explicitly changed. Explicit registry refresh retains its existing ownership and retirement rules and can update registry-managed aliases.
- Temporary environment overrides, providers marked static, Bedrock and Vertex AI are excluded from automatic browsing. Existing managed OAuth providers use their managed refresh path. A provider can cache its own list or restrict it by account, region or rollout. The public models.dev catalog remains a separate import source with a ten-minute cache and fallback data.

## ChatGPT integration and limits

The [Codex client](../packages/agent-core-v2/src/llm-adapter/provider/codex-client.ts) talks to the official [Codex app-server](https://developers.openai.com/codex/app-server/) over standard input and output. It uses a dedicated Codex home and a restricted process environment. It checks the account type before model discovery and inference. The ChatGPT provider rejects custom endpoints and API keys. Keep the Codex installation and the local CoderAI home private.

The [request adapter](../packages/agent-core-v2/src/llm-adapter/provider/codex-requester.ts) starts a temporary read-only thread for each inference step and supplies the conversation history. It streams assistant text and returns one dynamic tool call at a time to CoderAI's normal permission checks. Replaying history and restarting Codex add latency and can consume more plan allowance. Usage events can be incomplete when a tool call precedes the final usage report. Treat the account's usage page as authoritative. The integration requires a recent CLI with experimental dynamic tools and thread history injection. Compatible versions can change.

Codex reserves the `mcp__` prefix for its own tools. Sending CoderAI's MCP names directly caused Codex to reject `thread/start` even for a greeting. The adapter assigns temporary names for registration and conversation history, then restores the original names for CoderAI's tool dispatch and permission checks. Only tools offered on the current request can be called.

OpenAI's [Sign in with ChatGPT DevKit](https://github.com/openai/sign-in-with-chatgpt-devkit) documents a separate integration for eligible local apps. With explicit plan sharing permission, these apps can call the Responses API directly. The Codex sign-in in this version does not grant that permission.

The automated tests use a simulated Codex server and local HTTP services. They cover the terminal wizard, paginated discovery, credential separation, tool handoff, streaming, failure handling and alias preservation. They do not establish a particular account's entitlements or verify a live bill.
