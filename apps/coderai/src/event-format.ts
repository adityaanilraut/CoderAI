import type { Event } from '@coderai/sdk';
import { browserUrl } from './browser.js';

const MCP_OAUTH_AUTHORIZATION_URL_TOOL_UPDATE = 'mcp.oauth.authorization_url';

type Of<T extends Event['type']> = Extract<Event, { type: T }>;

export function formatHookResult(event: Of<'hook.result'>): string {
  return `${event.hookEvent} hook${event.blocked === true ? ' blocked' : ''}\n\n${event.content.trim() || '(empty)'}`;
}

export function formatInterruption(event: Of<'turn.step.interrupted'>): string | undefined {
  if (event.reason === 'error') return undefined; // The error event carries the diagnosis.
  if (!event.reason || event.reason === 'aborted') return event.message || 'Interrupted by user';
  return event.reason === 'max_steps' ? 'reached per-turn step limit (max_steps)' : `step interrupted (${event.reason})`;
}

export function formatCron(event: Of<'cron.fired'>): string {
  const data = event.origin;
  const detail = [data.cron, data.jobId && `job ${data.jobId}`, data.recurring === false ? 'one-shot' : data.recurring === true ? 'recurring' : '',
    data.coalescedCount && data.coalescedCount > 1 ? `${data.coalescedCount} fires coalesced` : '',
    data.stale ? 'final delivery' : ''].filter(Boolean).join(' | ');
  return `Scheduled reminder fired${detail ? `\n${detail}` : ''}\n${event.prompt}`;
}

export function parseMcpAuthorization(fields: Readonly<Record<string, unknown>> | undefined): { serverName: string; authorizationUrl: string } | undefined {
  const data = fields?.[MCP_OAUTH_AUTHORIZATION_URL_TOOL_UPDATE];
  if (!data || typeof data !== 'object' || Array.isArray(data)) return;
  const { serverName, authorizationUrl } = data as Record<string, unknown>;
  if (typeof serverName !== 'string' || !serverName || typeof authorizationUrl !== 'string' || !authorizationUrl) return;
  try { browserUrl(authorizationUrl); return { serverName, authorizationUrl }; } catch { return; }
}

/** One browser attempt per call/URL, even when the server repeats a tool update. */
export class McpAuthorizationOpener {
  private readonly seen = new Set<string>();
  constructor(private readonly show: (text: string) => void, private readonly open?: (url: string) => Promise<boolean>) {}
  handle(event: Of<'tool.updated'>): void {
    const data = parseMcpAuthorization(event.fields);
    if (!data) return;
    const key = JSON.stringify([event.agentId, event.toolCallId, data.authorizationUrl]);
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.show(`Authorize MCP server ${data.serverName}:\n${data.authorizationUrl}`);
    if (this.open) void this.open(data.authorizationUrl).then(opened => {
      if (!opened) this.show('The browser could not open. Use the authorization URL above.');
    }).catch(() => this.show('The browser could not open. Use the authorization URL above.'));
  }
  clear(): void { this.seen.clear(); }
}

export function toolUpdateText(event: Pick<Of<'tool.updated'>, 'output' | 'fields'>): { text: string; replace: boolean } | undefined {
  if (event.output !== undefined) {
    return event.output.text.length > 0 ? { text: event.output.text, replace: false } : undefined;
  }
  const progress = event.fields['progress'];
  if (progress && typeof progress === 'object' && !Array.isArray(progress)) {
    const record = progress as Record<string, unknown>;
    if (typeof record['text'] === 'string' && record['text'].length > 0) {
      return { text: record['text'], replace: record['replace'] === true };
    }
  }
  const status = event.fields['status'];
  if (typeof status === 'string' && status.length > 0) {
    return { text: status, replace: event.fields['statusReplace'] === true };
  }
  return undefined;
}

/** Deduplicates cumulative non-output field snapshots across tool.updated events. */
export class ToolUpdateReader {
  private readonly statuses = new Map<string, string>();
  read(event: Of<'tool.updated'>): { text: string; replace: boolean } | undefined {
    const next = toolUpdateText(event);
    if (!next) return undefined;
    if (event.output !== undefined) return next;
    const key = `${event.agentId}\0${event.toolCallId}`;
    if (this.statuses.get(key) === next.text) return undefined;
    this.statuses.set(key, next.text);
    return next;
  }
  finish(agentId: string, toolCallId: string): void {
    this.statuses.delete(`${agentId}\0${toolCallId}`);
  }
  clear(): void { this.statuses.clear(); }
}

export function eventNotice(event: Event): string | undefined {
  switch (event.type) {
    case 'hook.result': return formatHookResult(event);
    case 'cron.fired': return formatCron(event);
    case 'turn.step.interrupted': return formatInterruption(event);
    case 'plugin_command.activated': return `Plugin command activated: /${event.pluginId}:${event.commandName}${event.commandArgs ? ` ${event.commandArgs}` : ''}`;
    case 'tool.list.updated': return `Tools updated: ${event.serverName} · ${event.reason}`;
    case 'warning': return `Warning: ${event.message}`;
  }
}

/** Notices occupy their own transcript position; subsequent deltas need a new text block. */
export function renderEventNotice(view: { beginAssistant(newTurn?: boolean): void; message(text: string): void }, event: Event): boolean {
  const notice = eventNotice(event);
  if (!notice) return false;
  view.beginAssistant(false);
  view.message(notice);
  return true;
}
