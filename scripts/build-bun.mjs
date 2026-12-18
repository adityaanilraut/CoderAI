import { spawnSync } from 'node:child_process';
import { mkdir, writeFile, copyFile, chmod, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve, join } from 'node:path';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { ZipFile } from 'yazl';
import { archiveSha256, nativeArtifactLicenses, thirdPartyLicenseFile } from './release-archive.mjs';
import { writeNativeLicenses } from './native-licenses.mjs';

const run = (cmd, args) => {
  const result = spawnSync(cmd, args, { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${cmd} failed with status ${result.status}`);
};
const target = `${process.platform}-${process.arch}`;
const executable = process.platform === 'win32' ? 'coderai.exe' : 'coderai';
const out = resolve('dist-bun', target);
await mkdir(out, { recursive: true });
run(process.execPath, ['scripts/build.mjs', '--bun-native']);
const require = createRequire(import.meta.url);
let clipboardRequire;
try { clipboardRequire = createRequire(require.resolve('@mariozechner/clipboard')); } catch { /* Clipboard support is optional. */ }
const targets = process.platform === 'darwin' ? [`darwin-${process.arch}`, 'darwin-universal']
  : process.platform === 'win32' ? [`win32-${process.arch}-msvc`]
  : process.platform === 'linux' ? [`linux-${process.arch}-${process.report.getReport().header.glibcVersionRuntime ? 'gnu' : 'musl'}`] : [];
let clipboard;
for (const name of targets) { try { clipboard = clipboardRequire?.resolve(`@mariozechner/clipboard-${name}`); break; } catch {} }
if (clipboardRequire && targets.length && !clipboard) throw new Error(`No native clipboard binary available for ${target}`);
if (clipboard) await copyFile(clipboard, 'dist-bun/clipboard.node');
const metafiles = JSON.parse(await readFile('dist-bun/metafiles.json', 'utf8'));
await writeNativeLicenses(out, metafiles, clipboard);
const entry = `import worker from './text-build-worker.mjs' with { type: 'file' };
${clipboard ? "import clipboard from './clipboard.node' with { type: 'file' };" : ''}
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
let dir;
function asset(source, name) {
  let pending;
  return () => pending ??= (async () => {
    const bytes = await Bun.file(source).arrayBuffer();
    if (!dir) {
      dir = mkdtempSync(join(tmpdir(), 'coderai-bun-'));
      process.once('exit', () => { try { rmSync(dir, { recursive: true, force: true }); } catch {} });
    }
    const destination = join(dir, name);
    writeFileSync(destination, new Uint8Array(bytes));
    return destination;
  })();
}
globalThis.__coderaiBundledAssets = {
  worker: asset(worker, 'text-build-worker.mjs'),
  ${clipboard ? "clipboard: asset(clipboard, 'clipboard.node')," : ''}
};
await import('./main.cjs');
`;
await writeFile('dist-bun/entry.ts', entry);
run(process.execPath, ['build', '--compile', '--format=esm', '--bytecode', '--bytecode-depth=2', 'dist-bun/entry.ts', '--outfile', join(out, executable)]);
if (process.platform !== 'win32') await chmod(join(out, executable), 0o755);
const zip = new ZipFile();
zip.addFile(join(out, executable), executable, { mode: 0o100755 });
for (const [src, name] of nativeArtifactLicenses) { await copyFile(src, join(out, name)); zip.addFile(src, name); }
zip.addFile(join(out, thirdPartyLicenseFile), thirdPartyLicenseFile);
zip.end();
const archive = resolve('dist-bun', `coderai-bun-${target}.zip`);
await pipeline(zip.outputStream, createWriteStream(archive));
await writeFile(`${archive}.sha256`, `${await archiveSha256(archive)}  coderai-bun-${target}.zip\n`);
run(join(out, executable), ['--help']);
