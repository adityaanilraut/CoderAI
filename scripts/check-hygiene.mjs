import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';

const roots = ['apps', 'packages', 'scripts', 'test'];
const allowFiles = new Set([
  'packages/core/src/llm/builtin/provider/bedrock/routing.ts',
  'packages/pi-tui/LICENSE',
  'scripts/check-hygiene.mjs',
  'apps/coderai/src/config-commands.ts',
  'test/runtime-guard.cjs',
]);
const skipDirs = new Set(['node_modules', 'dist', 'dist-bun', '.git']);
const textExts = /\.(?:[cm]?[jt]sx?|json|md)$/i;
const pattern = /\b(?:kimi|moonshot)[A-Za-z0-9_.-]*/gi;

async function walk(dir, found = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (skipDirs.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) await walk(full, found);
    else if (textExts.test(entry.name)) found.push(full);
  }
  return found;
}

const hits = [];
for (const root of roots) {
  for (const file of await walk(root)) {
    const rel = relative('.', file).replaceAll('\\', '/');
    if (allowFiles.has(rel)) continue;
    const lines = (await readFile(file, 'utf8')).split(/\r?\n/);
    lines.forEach((line, index) => {
      if (pattern.test(line)) hits.push(`${rel}:${index + 1}: ${line.trim()}`);
      pattern.lastIndex = 0;
    });
  }
}

if (hits.length) {
  console.error(`Hygiene check failed (${hits.length} unexpected references):`);
  for (const hit of hits) console.error(`  ${hit}`);
  process.exit(1);
}
console.log('Hygiene check passed.');
