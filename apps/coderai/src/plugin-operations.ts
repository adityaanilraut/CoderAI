import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import type { CoderaiHarness, PluginInfo, PluginSummary, ReloadSummary } from '@coderai/sdk';

type PluginApi = Pick<CoderaiHarness, 'listPlugins' | 'getPluginInfo' | 'installPlugin' | 'setPluginEnabled' | 'setPluginMcpServerEnabled' | 'removePlugin' | 'reloadPlugins'>;
export const pluginApplyHint = 'Run /reload or /new to apply changes to this conversation.';
function pluginListText(plugins: readonly PluginSummary[]): string {
  return plugins.map(p => `${p.displayName} (${p.id})${p.version ? ` v${p.version}` : ''} · ${p.enabled ? 'enabled' : 'disabled'} · ${p.state} · ${p.skillCount} skills · ${p.commandCount} commands · ${p.hookCount} hooks · ${p.enabledMcpServerCount}/${p.mcpServerCount} MCP servers${p.hasErrors ? ' · needs attention' : ''}`).join('\n') || 'No plugins installed.';
}
export function pluginInfoText(p: PluginInfo): string {
  return [pluginListText([p]), `Source: ${p.originalSource ?? p.source}`, `Root: ${p.root}`, `Installed: ${p.installedAt}`,
    p.manifest?.description ?? '', `MCP SERVERS\n${p.mcpServers.map(s => `${s.name} · ${s.enabled ? 'enabled' : 'disabled'} · ${s.transport} · runtime ${s.runtimeName}`).join('\n') || 'None'}`,
    `DIAGNOSTICS\n${p.diagnostics.map(d => `${d.message}`).join('\n') || 'None'}`].filter(Boolean).join('\n\n');
}
function reloadText(result: ReloadSummary): string {
  return [`Plugins reloaded: ${result.added.length} added, ${result.removed.length} removed.`,
    ...result.errors.map(error => `${error.id}: ${error.message}`)].join('\n');
}
/** One mutation path shared by the terminal panel and CLI. */
export async function pluginAction(api: PluginApi, action: string, args: readonly string[]): Promise<string> {
  if (action === 'list' && !args.length) return pluginListText(await api.listPlugins());
  if (action === 'reload' && !args.length) return reloadText(await api.reloadPlugins());
  if (action === 'info' && args.length === 1) return pluginInfoText(await api.getPluginInfo(args[0]!));
  if (action === 'install' && args.length) { const p = await api.installPlugin(args.join(' ')); return `Plugin installed: ${p.displayName} (${p.id})${p.hasErrors ? ' with diagnostics; inspect plugin info.' : '.'}`; }
  if (['enable', 'disable', 'remove'].includes(action) && args.length === 1) {
    const id = args[0]!;
    if (action === 'remove') await api.removePlugin(id); else await api.setPluginEnabled(id, action === 'enable');
    return `Plugin ${id} ${action === 'remove' ? 'removed' : action === 'enable' ? 'enabled' : 'disabled'}.`;
  }
  if (action === 'mcp' && args.length === 3 && ['enable', 'disable'].includes(args[0]!)) {
    await api.setPluginMcpServerEnabled(args[1]!, args[2]!, args[0] === 'enable');
    return `MCP server ${args[2]} for ${args[1]} ${args[0] === 'enable' ? 'enabled' : 'disabled'}.`;
  }
  throw new Error('Usage: plugins list|info ID|install SOURCE|enable ID|disable ID|remove ID|reload|mcp enable|disable ID SERVER');
}

export function resolvePluginSource(source: string, workDir: string): string {
  const value = source.trim();
  if (/^https?:\/\//.test(value)) return value;
  if (value === '~') return homedir();
  if (value.startsWith('~/')) return join(homedir(), value.slice(2));
  return isAbsolute(value) ? value : resolve(workDir, value);
}
