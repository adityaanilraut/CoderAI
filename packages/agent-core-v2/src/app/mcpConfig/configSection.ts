import { z } from 'zod';

import { type EnvBindings, envBindings, stripEnvBoundFields } from '#/app/config/config';
import { registerConfigSection } from '#/app/config/configSectionContributions';
import {
  MAX_MCP_TIMEOUT_MS,
  MAX_STDIO_MESSAGE_BYTES,
  McpStdioMessageBytesSchema,
  McpTimeoutMsSchema,
} from '#/mcpCore/config-schema';

export const MCP_SECTION = 'mcp';

export const McpSectionSchema = z.object({
  startupTimeoutMs: McpTimeoutMsSchema.optional(),
  toolTimeoutMs: McpTimeoutMsSchema.optional(),
  maxStdioMessageBytes: McpStdioMessageBytesSchema.optional(),
  defaultDeferred: z.boolean().optional(),
  reconnectInitialDelayMs: McpTimeoutMsSchema.optional(),
  reconnectMaxDelayMs: McpTimeoutMsSchema.optional(),
  credentialGrants: z.array(z.object({
    server: z.string().min(1),
    origin: z.string().min(1),
    target: z.string().min(1),
    variables: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)).min(1),
  })).optional(),
});

export type McpSection = z.infer<typeof McpSectionSchema>;

export const MCP_STARTUP_TIMEOUT_ENV = 'CODERAI_MCP_STARTUP_TIMEOUT_MS';
export const MCP_TOOL_TIMEOUT_ENV = 'CODERAI_MCP_TOOL_TIMEOUT_MS';
export const MCP_MAX_STDIO_MESSAGE_BYTES_ENV = 'CODERAI_MCP_MAX_STDIO_MESSAGE_BYTES';
export const MCP_RECONNECT_INITIAL_DELAY_ENV = 'CODERAI_MCP_RECONNECT_INITIAL_DELAY_MS';
export const MCP_RECONNECT_MAX_DELAY_ENV = 'CODERAI_MCP_RECONNECT_MAX_DELAY_MS';

function parsePositiveIntEnv(raw: string, max: number): number | undefined {
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= max ? parsed : undefined;
}

function parseTimeoutMsEnv(raw: string): number | undefined {
  return parsePositiveIntEnv(raw, MAX_MCP_TIMEOUT_MS);
}

export const mcpEnvBindings: EnvBindings<McpSection> = envBindings(McpSectionSchema, {
  startupTimeoutMs: { env: MCP_STARTUP_TIMEOUT_ENV, parse: parseTimeoutMsEnv },
  toolTimeoutMs: { env: MCP_TOOL_TIMEOUT_ENV, parse: parseTimeoutMsEnv },
  maxStdioMessageBytes: {
    env: MCP_MAX_STDIO_MESSAGE_BYTES_ENV,
    parse: (raw) => parsePositiveIntEnv(raw, MAX_STDIO_MESSAGE_BYTES),
  },
  reconnectInitialDelayMs: { env: MCP_RECONNECT_INITIAL_DELAY_ENV, parse: parseTimeoutMsEnv },
  reconnectMaxDelayMs: { env: MCP_RECONNECT_MAX_DELAY_ENV, parse: parseTimeoutMsEnv },
});

export const stripMcpEnv = stripEnvBoundFields(mcpEnvBindings);

registerConfigSection(MCP_SECTION, McpSectionSchema, {
  env: mcpEnvBindings,
  stripEnv: stripMcpEnv,
});
