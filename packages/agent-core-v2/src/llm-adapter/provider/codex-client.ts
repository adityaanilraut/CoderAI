import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import spawn from 'cross-spawn';

type Message = { id?: number | string; method?: string; params?: unknown; result?: unknown; error?: unknown };
const install = 'Install or update the official OpenAI Codex CLI (npm install -g @openai/codex) and check your PATH.';
const signIn = 'Sign in to ChatGPT through CoderAI setup. API keys cannot be used for this connection.';

// One short-lived app-server per operation. Only one RPC is outstanding at a time.
// Keep authentication and configuration separate from the user's own Codex CLI.
export async function openCodex(signal: AbortSignal) {
  const home = join(process.env['KIMI_CODE_HOME'] ?? join(homedir(), '.coderai'), 'codex');
  const cwd = join(home, 'empty');
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  signal.throwIfAborted();
  const env: NodeJS.ProcessEnv = { CODEX_HOME: home };
  for (const name of ['PATH', 'Path', 'PATHEXT', 'HOME', 'USERPROFILE', 'SystemRoot', 'APPDATA', 'LOCALAPPDATA',
    'TEMP', 'TMP', 'TMPDIR', 'LANG', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'SSL_CERT_FILE']) {
    if (process.env[name]) env[name] = process.env[name];
  }
  const args = ['app-server', '-c', 'model_provider="openai"', '-c', 'forced_login_method="chatgpt"',
    '-c', 'web_search="disabled"', '-c', 'analytics.enabled=false'];
  for (const feature of ['shell_tool', 'unified_exec', 'apps', 'plugins', 'hooks', 'multi_agent', 'view_image', 'image_generation']) {
    args.push('-c', `features.${feature}=false`);
  }
  const child = spawn('codex', args, { cwd, env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  const lines = createInterface({ input: child.stdout!, crlfDelay: Infinity });
  const iterator = lines[Symbol.asyncIterator]();
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    signal.removeEventListener('abort', close);
    lines.close();
    child.stdin!.destroy();
    child.kill();
  }
  child.once('error', close);
  child.stdin!.once('error', close);
  child.stdout!.once('error', close);
  signal.addEventListener('abort', close, { once: true });
  let sequence = 0;
  async function next(): Promise<Message> {
    const line = await iterator.next();
    signal.throwIfAborted();
    if (line.done) throw new Error(`Codex app-server stopped. ${install}`);
    try {
      const value = JSON.parse(line.value);
      if (value && typeof value === 'object') return value;
    } catch { /* Never surface protocol contents, which may contain account details. */ }
    throw new Error('Invalid response from Codex app-server.');
  }
  async function call<T>(method: string, params: object): Promise<T> {
    const id = ++sequence;
    child.stdin!.write(JSON.stringify({ id, method, params }) + '\n');
    for (;;) {
      const message = await next();
      if (message.method && message.id !== undefined) throw new Error('Unexpected request from Codex app-server.');
      if (message.id !== id) continue;
      if (message.error) {
        // Never echo arbitrary server errors, which can contain request data.
        const { code, message: detail } = message.error as { code?: number; message?: string };
        if (method === 'thread/start' && typeof detail === 'string' && detail.startsWith('dynamic tool name is reserved:')) {
          throw new Error('Codex rejected a reserved tool name. Check the connected tools and update CoderAI.');
        }
        if (code === -32600 || code === -32602) {
          throw new Error(`Codex rejected the ${method} request (${code}). Check CoderAI and Codex CLI compatibility.`);
        }
        throw new Error(`Codex ${method} failed. Check your account and Codex CLI version.`);
      }
      return message.result as T;
    }
  }
  async function account() {
    const result = await call<{ account: { type: string; planType?: string } | null }>('account/read', { refreshToken: false });
    return result.account;
  }
  async function requireChatGPT() {
    const current = await account();
    if (current?.type !== 'chatgpt') throw new Error(signIn);
    return current;
  }
  try {
    await call('initialize', { clientInfo: { name: 'coderai', version: '1' }, capabilities: { experimentalApi: true } });
    child.stdin!.write('{"method":"initialized"}\n');
    return { call, next, close, account, requireChatGPT };
  } catch (error) {
    close();
    throw error;
  }
}

export async function readChatGPTAccount(signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(15_000);
  const client = await openCodex(signal ? AbortSignal.any([signal, timeout]) : timeout);
  try { return await client.requireChatGPT(); } finally { client.close(); }
}

export async function connectChatGPT(method: 'chatgpt' | 'chatgptDeviceCode', display: (message: string) => void, signal: AbortSignal) {
  const client = await openCodex(AbortSignal.any([signal, AbortSignal.timeout(300_000)]));
  try {
    if ((await client.account())?.type !== 'chatgpt') {
      const login = await client.call<{ loginId: string; verificationUrl?: string; userCode?: string; authUrl?: string }>('account/login/start', { type: method });
      const url = new URL(login.authUrl ?? login.verificationUrl ?? '');
      if (url.protocol !== 'https:' || url.username || url.password || !['auth.openai.com', 'chatgpt.com'].includes(url.hostname)) throw new Error('Unexpected Codex login address.');
      display(`Open ${url.href}`);
      if (login.userCode) display(`Enter this one-time code yourself and never share it: ${login.userCode}`);
      for (;;) {
        const event = await client.next();
        if (event.method !== 'account/login/completed') continue;
        const result = event.params as { loginId: string; success: boolean };
        if (result.loginId !== login.loginId) continue;
        if (!result.success) throw new Error('ChatGPT sign-in failed. Try again in setup.');
        break;
      }
    }
    return await client.requireChatGPT();
  } finally { client.close(); }
}

export async function disconnectChatGPT() {
  const client = await openCodex(AbortSignal.timeout(15_000));
  try { await client.call('account/logout', {}); } finally { client.close(); }
}

interface CodexModel {
  model: string;
  displayName?: string;
  hidden?: boolean;
  isDefault?: boolean;
  supportedReasoningEfforts?: unknown[];
  inputModalities?: string[];
  contextWindow?: number;
}

export async function listChatGPTModels(signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(15_000);
  const client = await openCodex(signal ? AbortSignal.any([signal, timeout]) : timeout);
  try {
    await client.requireChatGPT();
    const models = new Map<string, CodexModel>();
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const page: { data: CodexModel[]; nextCursor?: string } = await client.call('model/list', { cursor, limit: 100, includeHidden: false });
      if (!Array.isArray(page?.data)) throw new Error('Invalid model list from Codex.');
      for (const item of page.data) {
        if (item && !item.hidden && typeof item.model === 'string' && item.model.trim() && !/[\x00-\x1f\x7f-\x9f]/.test(item.model)) models.set(item.model, item);
      }
      cursor = page.nextCursor;
      if (cursor && (seen.has(cursor) || seen.size >= 19)) throw new Error('Invalid pagination from Codex.');
      if (cursor) seen.add(cursor);
    } while (cursor);
    return [...models.values()].sort((a, b) => Number(!!b.isDefault) - Number(!!a.isDefault));
  } finally { client.close(); }
}
