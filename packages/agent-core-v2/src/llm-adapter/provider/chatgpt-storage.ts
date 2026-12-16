import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import lockfile from 'proper-lockfile';
import { z } from 'zod';

const registration = z.object({
  clientId: z.string().regex(/^[a-zA-Z0-9_-]{1,200}$/),
  subject: z.string().min(1).optional(),
  session: z.object({
    access: z.string().min(1),
    refresh: z.string().min(1).optional(),
    expires: z.number().positive(),
  }).optional(),
});
export type Registration = z.infer<typeof registration>;

interface Keychain {
  get(options: { service: string; name: string }): Promise<string | null>;
  set(options: { service: string; name: string; value: string }): Promise<void>;
}

// Keep only a small wrapping key in the macOS Keychain. OAuth responses can
// exceed the platform's secret size limit. Never downgrade to plaintext on Mac.
async function macKey(path: string, create: boolean) {
  const secrets = (globalThis as { Bun?: { secrets?: Keychain } }).Bun?.secrets;
  if (!secrets) throw new Error('ChatGPT sign-in needs the Bun runtime for macOS Keychain access.');
  const item = { service: 'CoderAI ChatGPT', name: createHash('sha256').update(path).digest('hex') };
  let key = await secrets.get(item);
  if (!key && create) {
    key = randomBytes(32).toString('base64');
    await secrets.set({ ...item, value: key });
  }
  if (!key) throw new Error('The ChatGPT Keychain entry is missing.');
  return Buffer.from(key, 'base64');
}

async function load(path: string): Promise<Registration | undefined> {
  let bytes: Buffer;
  try { bytes = await readFile(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new Error('Cannot read the ChatGPT credential file.');
  }
  try {
    if (process.platform === 'darwin') {
      const decipher = createDecipheriv('aes-256-gcm', await macKey(path, false), bytes.subarray(0, 12));
      decipher.setAuthTag(bytes.subarray(12, 28));
      bytes = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]);
    }
    return registration.parse(JSON.parse(bytes.toString()));
  } catch {
    throw new Error('Cannot unlock the ChatGPT connection. Check credential storage and Keychain access.');
  }
}

async function save(path: string, data: Registration) {
  let bytes: Buffer = Buffer.from(JSON.stringify(data));
  if (process.platform === 'darwin') {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', await macKey(path, true), iv);
    const encrypted = Buffer.concat([cipher.update(bytes), cipher.final()]);
    bytes = Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
  }
  const temp = path + '.' + randomBytes(8).toString('hex');
  try {
    await writeFile(temp, bytes, { flag: 'wx', mode: 0o600 });
    await rename(temp, path);
  } finally { await unlink(temp).catch(() => {}); }
}

// Serialize rotating refresh tokens across CLI sessions. Release before any
// inference request, so concurrent agents can still stream independently.
export async function withRegistration<T>(
  run: (data: Registration | undefined, persist: (data: Registration) => Promise<void>) => Promise<T>,
) {
  const dir = join(process.env['KIMI_CODE_HOME'] ?? join(homedir(), '.coderai'), 'credentials', 'chatgpt');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, 'connection');
  const release = await lockfile.lock(path, {
    realpath: false, stale: 30_000, retries: { retries: 40, minTimeout: 100, maxTimeout: 500 },
  });
  try { return await run(await load(path), data => save(path, data)); }
  finally { await release(); }
}
