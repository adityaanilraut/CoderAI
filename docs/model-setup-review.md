# CoderAI setup and model review

## What went wrong

| Previous behavior | Consequence | Change |
| --- | --- | --- |
| The OpenAI preset always selected Chat Completions. Responses was buried under custom protocols. The legacy login command printed instructions. | There was no account-backed inference path. A user trying to use a ChatGPT subscription could end up using separately billed API requests. | Setup offers distinct ChatGPT and OpenAI API connections. Existing aliases keep their protocol. |
| Only the add-model wizard requested provider metadata. The conversation picker and CLI read saved aliases. | Users had to leave the picker to find a newly released model. A model could stay listed after losing access. | Each browse requests metadata. The conversation picker marks saved IDs missing from a successful response and offers new IDs for explicit selection. |
| Refresh delegated to the registry and managed-provider service, which skips ordinary API providers. An empty result produced a success message. | A skipped provider looked current. | Refresh checks remaining supported providers and reports model counts or failures. If no providers can be checked, it says so. |
| Discovery required an explicit URL, and compatible services could inherit a vendor key from the shell based on protocol alone. | A valid configuration could fail discovery, or an unrelated gateway could receive credentials during browsing. | Discovery resolves standard endpoints and requires explicit credentials on custom hosts. Redirects are rejected. Registry reads use the separate registry credential. |
| The dashboard counted models without checking for a missing named environment variable. Editing a connection offered to keep credentials even after a host change. | Setup could imply a model was usable or carry a credential to a different host. | Setup highlights missing variables, guides the next step and asks for credentials when changing a key-based provider's host. |
| Some model lists provide only identifiers. Capability detection in the engine recognizes a limited set of model families. | An ID alone cannot establish the context limit, supported inputs, pricing, or tool support. | Setup uses reported metadata, offers manual edits and labels the fallback ChatGPT budget. The ChatGPT catalog can report reasoning support and input modalities. |

## Refresh behavior

- The [model catalog service](../apps/coderai/src/model-catalog.ts) reads direct provider catalogs and custom registries for setup, the interactive pickers, and CLI model commands. Direct HTTP requests have a 10-second deadline. Google and Anthropic pagination is bounded. ChatGPT uses a 15-second discovery deadline and shows the entries marked visible in the signed-in account catalog. An empty response or provider error never removes a saved alias during browsing.
- [The conversation picker](../apps/coderai/src/tui/model-picker.ts) checks the provider when selected. The secondary picker and CLI listing check supported saved connections together. Setup checks providers with saved models when choosing a default and offers providers without models through the add-model flow. Ordinary prompts and direct alias switches do not trigger background polling.
- Only the selected ID becomes a new alias. The default and existing model settings stay intact unless explicitly changed. Explicit registry refresh retains its existing ownership and retirement rules and can update registry-managed aliases.
- Temporary environment overrides, providers marked static, Bedrock and Vertex AI are excluded from automatic browsing. Existing managed OAuth providers use their managed refresh path. A provider can cache its own list or restrict it by account, region or rollout. The public models.dev catalog remains a separate import source with a ten-minute cache and fallback data.

## ChatGPT integration and limits

The [sign-in flow](../packages/agent-core-v2/src/llm-adapter/provider/chatgpt-auth.ts) follows the [OpenAI Sign in with ChatGPT protocol](https://github.com/openai/sign-in-with-chatgpt-devkit). It uses browser authorization with PKCE, a one-time loopback callback, signed identity verification and explicit plan sharing. Each CoderAI home has one active connection. The app refreshes its credentials before expiry and retries authentication once on HTTP 401. It never sends plan credentials to a configurable endpoint or substitutes a Platform API key.

The [direct adapter](../packages/agent-core-v2/src/llm-adapter/provider/chatgpt-requester.ts) streams Responses requests with storage disabled. CoderAI owns tool execution, permissions and history. Local MCP tools use the same function calls as built-in tools. The old Codex thread and tool registration layer has been removed. Existing provider IDs and model aliases still work after a fresh sign-in if the account can access those models. The catalog is account-specific and may differ from Codex.

The CLI uses a protected credential directory, atomic writes and a cross-process refresh lock. On macOS the session file is encrypted with a Keychain-backed key. On other platforms it is unencrypted, with mode 0600 on POSIX. Sign-out removes local tokens and attempts OpenAI revocation. CoderAI never imports or removes credentials created by the previous integration.

Automated tests use a simulated OpenAI service, locally signed test identities, a real loopback listener and a local MCP server. They cover the terminal wizard, identity-only consent, nonce validation, token refresh, model discovery, tool dispatch and replay, streaming, usage errors and alias preservation. A live account is necessary to verify eligibility, actual model access and billing.
