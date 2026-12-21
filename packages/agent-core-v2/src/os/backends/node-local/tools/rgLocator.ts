import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';

import { join } from 'pathe';

import { abortable } from '#/_base/utils/abort';
import { ErrorCodes, Error2 } from '#/errors';
import { LOCAL_ENVIRONMENT_ID, type Environment } from '#/environment/environment';
import { getShareBinRgPath, isRemoteEnvironment, shareBinRgPath } from '#/environment/shareBinRg';

export { getShareBinRgPath } from '#/environment/shareBinRg';

export type RgResolutionSource = 'system-path' | 'vendor' | 'share-bin-cached';

export interface RgResolution {
  readonly path: string;
  readonly source: RgResolutionSource;
}

export interface RgProbe {
  exec(args: readonly string[]): Promise<{ readonly exitCode: number }>;
}

export interface EnsureRgPathOptions {
  readonly shareDir?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly allowCachedFallback?: boolean;
  readonly environment?: Environment | undefined;
}

function rgBinaryName(): string {
  return process.platform === 'win32' ? 'rg.exe' : 'rg';
}

function getShareDir(): string {
  const override = process.env['CODERAI_HOME'];
  if (override !== undefined && override !== '') return override;
  return join(homedir(), '.coderai');
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw new DOMException('Aborted', 'AbortError');
  }
}

export async function ensureRgPath(
  probe: RgProbe,
  options: EnsureRgPathOptions = {},
): Promise<RgResolution> {
  throwIfAborted(options.signal);
  const environment = options.environment;
  if (environment !== undefined && environment.identity.environmentId !== LOCAL_ENVIRONMENT_ID) {
    const resolution = ensureRemoteRgPath(probe, environment, options);
    return options.signal === undefined ? resolution : abortable(resolution, options.signal);
  }
  const shareDir = options.shareDir ?? getShareDir();
  const resolution = resolveRgPath(shareDir, options);
  return options.signal === undefined ? resolution : abortable(resolution, options.signal);
}

async function resolveRgPath(
  shareDir: string,
  options: EnsureRgPathOptions,
): Promise<RgResolution> {
  const existing = await findExistingRg(shareDir, options.allowCachedFallback === true);
  if (existing) return existing;
  throw new Error2(ErrorCodes.OS_FS_UNAVAILABLE, 'ripgrep (rg) is not available on PATH');
}

async function ensureRemoteRgPath(
  probe: RgProbe,
  environment: Environment,
  options: EnsureRgPathOptions,
): Promise<RgResolution> {
  throwIfAborted(options.signal);
  const system = await probe.exec(['rg', '--version']).catch(() => ({ exitCode: -1 }));
  if (system.exitCode === 0) return { path: 'rg', source: 'system-path' };
  if (options.allowCachedFallback === true) {
    const binPath = shareBinRgPath(environment);
    const cached = await probe.exec([binPath, '--version']).catch(() => ({ exitCode: -1 }));
    if (cached.exitCode === 0) return { path: binPath, source: 'share-bin-cached' };
  }
  throw new Error2(ErrorCodes.OS_FS_UNAVAILABLE, 'ripgrep (rg) is not available on PATH');
}

export async function findExistingRg(
  shareDir: string = getShareDir(),
  allowCachedFallback = true,
): Promise<RgResolution | undefined> {
  const system = await findRgOnPath();
  if (system !== undefined) return { path: system, source: 'system-path' };

  if (allowCachedFallback) {
    const cachePath = join(shareDir, 'bin', rgBinaryName());
    if (await isExecutableFile(cachePath)) {
      return { path: cachePath, source: 'share-bin-cached' };
    }
  }

  return undefined;
}

async function findRgOnPath(): Promise<string | undefined> {
  const pathEnv = process.env['PATH'] ?? '';
  const sep = process.platform === 'win32' ? ';' : ':';
  const binName = rgBinaryName();
  for (const dir of pathEnv.split(sep)) {
    if (dir === '') continue;
    const candidate = join(dir, binName);
    if (await isExecutableFile(candidate)) return candidate;
  }
  return undefined;
}

async function isExecutableFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

export function rgUnavailableMessage(cause: unknown, environment?: Environment): string {
  const detail =
    cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : 'unknown error';
  if (isRemoteEnvironment(environment)) {
    const shareBin = shareBinRgPath(environment);
    return (
      `ripgrep (rg) is not available on environment "${environment.identity.environmentId}".\n` +
      `\n` +
      `Error: ${detail}\n` +
      `\n` +
      `Fix options (install on the target):\n` +
      `  macOS:   brew install ripgrep\n` +
      `  Ubuntu:  sudo apt-get install ripgrep\n` +
      `  Other:   https://github.com/BurntSushi/ripgrep#installation\n` +
      `\n` +
      `Alternatively, place a static rg binary at ${shareBin} on the target`
    );
  }
  const shareBin = getShareBinRgPath();
  return (
    `ripgrep (rg) is not available on PATH.\n` +
    `\n` +
    `Error: ${detail}\n` +
    `\n` +
    `Fix options:\n` +
    `  macOS:   brew install ripgrep\n` +
    `  Ubuntu:  sudo apt-get install ripgrep\n` +
    `  Other:   https://github.com/BurntSushi/ripgrep#installation\n` +
    `\n` +
    `Alternatively, place a static rg binary at ${shareBin}`
  );
}
