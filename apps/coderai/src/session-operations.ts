import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { sessionLock, type Runtime } from './runtime.js';
import { identity } from './identity.js';
import { exportMarkdownReplay } from './session-export.js';

async function withSavedSession<T>(runtime: Runtime, id: string, operation: () => Promise<T>): Promise<T> {
  const unlock = await sessionLock(runtime.harness.homeDir, id);
  try { return await operation(); }
  finally { await unlock(); }
}

export async function listSessions(runtime: Runtime, options: { all?: boolean; archived?: boolean; limit?: number; json?: boolean }): Promise<string> {
  const query = { workDir: options.all ? undefined : await realpath(resolve(runtime.options.cwd)), includeArchived: options.archived ? true : undefined };
  const sessions = options.limit === undefined
    ? await runtime.harness.listSessions(query)
    : (await runtime.harness.listSessionsPage({ ...query, limit: options.limit })).items;
  if (options.json) return JSON.stringify(sessions, null, 2);
  const clean = (value: string) => value.replaceAll(/[\x00-\x1f\x7f]+/g, ' ').trim();
  return sessions.map(s => `${new Date(s.updatedAt).toISOString()}\t${s.id}\t${clean(s.title ?? s.lastPrompt ?? '')}${s.archived ? ' [archived]' : ''}${options.all ? `\t${clean(s.workDir)}` : ''}`).join('\n') || 'No sessions found.';
}

export async function forkSession(runtime: Runtime, id: string, options: { turnIndex?: number; title?: string } = {}): Promise<string> {
  return withSavedSession(runtime, id, async () => (await runtime.harness.forkSavedSession({ id, ...options })).id);
}

export async function exportSessionMarkdown(runtime: Runtime, id: string, outputPath: string): Promise<string> {
  const path = resolve(runtime.options.cwd, outputPath);
  const { session, agents } = await withSavedSession(runtime, id, () => runtime.harness.readSavedSessionReplay(id));
  await exportMarkdownReplay(session, agents, path);
  return path;
}

export async function exportSessionZip(runtime: Runtime, id: string, outputPath?: string): Promise<string> {
  const result = await withSavedSession(runtime, id, () => runtime.harness.exportSession({
    id, version: identity.version,
    outputDirectory: resolve(runtime.options.cwd),
    outputPath: outputPath ? resolve(runtime.options.cwd, outputPath) : undefined,
  }));
  return result.zipPath;
}
