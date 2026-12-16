import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from 'jose';
import { z } from 'zod';
import { withRegistration, type Registration } from './chatgpt-storage';

const issuer = 'https://auth.openai.com';
const resource = 'https://api.openai.com/v1';
const sharing = 'chatgpt.tokens.use.direct';
const reconnect = 'Run coderai --setup and choose Sign in with ChatGPT. Approve plan sharing to use models.';
const registrationId = z.string().regex(/^[a-zA-Z0-9_-]{1,200}$/).refine(id => id !== 'dynamic_agent_client');
const endpoint = z.string().url().refine(value => {
  const url = new URL(value);
  return url.origin === issuer && !url.username && !url.password && !url.hash;
});
const provider = z.object({
  issuer: z.literal(issuer),
  authorization_endpoint: endpoint,
  token_endpoint: endpoint,
  jwks_uri: endpoint,
  revocation_endpoint: endpoint.optional(),
});
type Provider = z.infer<typeof provider>;
const tokens = z.object({
  token_type: z.string().regex(/^Bearer$/i),
  scope: z.string(),
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().positive(),
  id_token: z.string().min(1).optional(),
});

async function authRequest(url: string, signal: AbortSignal, body?: URLSearchParams) {
  try {
    return await fetch(url, {
      method: body ? 'POST' : 'GET', body, headers: { Accept: 'application/json' },
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]), redirect: 'error',
    });
  } catch {
    signal.throwIfAborted();
    throw new Error('Could not reach OpenAI sign-in. Check your connection and retry.');
  }
}

async function discover(signal: AbortSignal) {
  const response = await authRequest(issuer + '/.well-known/openid-configuration', signal);
  const info = provider.safeParse(await response.json().catch(() => null));
  if (!response.ok || !info.success) throw new Error('Could not verify OpenAI sign-in endpoints.');
  return info.data;
}

async function exchange(
  info: Provider, registration: Registration, grant: Record<string, string>, signal: AbortSignal, nonce?: string,
): Promise<Registration> {
  const form = new URLSearchParams({ ...grant, client_id: registration.clientId, resource });
  const response = await authRequest(info.token_endpoint, signal, form);
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    if (response.status === 429 || response.status >= 500) throw new Error('ChatGPT sign-in is temporarily unavailable. Try again later.');
    throw new Error('ChatGPT authorization expired or was declined. ' + reconnect);
  }
  const granted = z.object({ scope: z.string() }).safeParse(data);
  if (granted.success && !granted.data.scope.split(/\s+/).includes(sharing)) {
    throw new Error('ChatGPT plan sharing was not granted. Check your account and workspace eligibility. ' + reconnect);
  }
  const parsed = tokens.safeParse(data);
  if (!parsed.success) throw new Error('OpenAI returned incomplete credentials. ' + reconnect);
  const token = parsed.data;
  let subject = registration.subject;
  if (token.id_token) {
    const keys = await authRequest(info.jwks_uri, signal);
    try {
      if (!keys.ok) throw new Error();
      const verify = createLocalJWKSet(await keys.json() as JSONWebKeySet);
      const { payload } = await jwtVerify(token.id_token, verify, {
        issuer, audience: registration.clientId, algorithms: ['RS256'],
        requiredClaims: ['sub', 'exp', 'iat'], clockTolerance: 30,
      });
      if (!payload.sub || (subject && payload.sub !== subject) ||
          (nonce && payload['nonce'] !== nonce) ||
          (payload['azp'] !== undefined && payload['azp'] !== registration.clientId) ||
          (Array.isArray(payload.aud) && payload.aud.length > 1 && !payload['azp'])) throw new Error();
      subject = payload.sub;
    } catch {
      throw new Error('Could not verify the ChatGPT account. Check your clock or sign out before switching accounts.');
    }
  } else if (nonce || !subject) {
    throw new Error('OpenAI did not verify your ChatGPT identity. ' + reconnect);
  }
  const refresh = token.refresh_token ?? (nonce ? undefined : registration.session?.refresh);
  return {
    clientId: registration.clientId, subject,
    session: { access: token.access_token, refresh, expires: Date.now() + token.expires_in * 1000 },
  };
}

async function authorize(
  info: Provider, saved: Registration | undefined, display: (message: string) => void, signal: AbortSignal,
) {
  const state = randomBytes(32).toString('base64url');
  const nonce = randomBytes(32).toString('base64url');
  const verifier = randomBytes(32).toString('base64url');
  type Callback = { code: string; clientId: string };
  let accept!: (value: Callback) => void;
  let reject!: (error: Error) => void;
  const callback = new Promise<Callback>((resolve, fail) => { accept = resolve; reject = fail; });
  let origin = '';
  let accepted = false;
  const server = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    res.setHeader('Connection', 'close');
    const url = URL.parse(req.url ?? '', origin);
    if (accepted || req.method !== 'GET' || !url || url.origin !== origin ||
        'http://' + req.headers.host !== origin || url.pathname !== '/auth/callback' ||
        url.searchParams.getAll('state').length !== 1 || url.searchParams.get('state') !== state) {
      res.writeHead(400).end('Invalid sign-in request.');
      return;
    }
    accepted = true;
    const params = url.searchParams;
    const code = params.get('code');
    const id = registrationId.safeParse(params.get('client_id') ?? saved?.clientId);
    if (params.has('error') || !code || params.getAll('code').length !== 1 ||
        params.getAll('client_id').length > 1 || !id.success || (saved && saved.clientId !== id.data)) {
      res.writeHead(400).end('Sign-in failed. Return to CoderAI.');
      reject(new Error('ChatGPT sign-in was declined or the callback was invalid.'));
      return;
    }
    res.end('Return to CoderAI to finish signing in. You can close this tab.');
    accept({ code, clientId: id.data });
  });
  const cancel = () => reject(signal.reason);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Cannot start the local sign-in listener.');
    origin = 'http://127.0.0.1:' + address.port;
    const redirect = origin + '/auth/callback';
    const auth = new URL(info.authorization_endpoint);
    auth.search = new URLSearchParams({
      client_id: saved?.clientId ?? 'dynamic_agent_client',
      ...(saved ? { prompt: 'consent' } : { agent_name_hint: 'CoderAI' }),
      redirect_uri: redirect, response_type: 'code', resource, state, nonce,
      scope: 'openid profile email offline_access resource.invoke ' + sharing,
      code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    }).toString();
    signal.throwIfAborted();
    signal.addEventListener('abort', cancel, { once: true });
    display('Open this link on this computer and approve plan sharing');
    display(auth.href);
    const { code, clientId } = await callback;
    return { code, clientId, nonce, redirect_uri: redirect, code_verifier: verifier };
  } finally {
    signal.removeEventListener('abort', cancel);
    server.close();
    server.closeAllConnections();
  }
}

export async function connectChatGPT(display: (message: string) => void, cancel: AbortSignal) {
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(300_000)]);
  await withRegistration(async (saved, persist) => {
    const info = await discover(signal);
    const { clientId, nonce, ...grant } = await authorize(info, saved, display, signal);
    const registration = saved ?? { clientId };
    if (!saved) await persist(registration);
    const result = await exchange(info, registration, { grant_type: 'authorization_code', ...grant }, signal, nonce);
    await persist(result);
  });
}

async function accessToken(signal: AbortSignal, rejected?: string) {
  return withRegistration(async (saved, persist) => {
    signal.throwIfAborted();
    if (!saved?.session || !saved.subject) throw new Error(reconnect);
    const { access, expires, refresh } = saved.session;
    if (access !== rejected && expires > Date.now() + (refresh ? 60_000 : 0)) return access;
    if (!refresh) throw new Error(reconnect);
    const renewed = await exchange(await discover(signal), saved, {
      grant_type: 'refresh_token', refresh_token: refresh,
    }, signal);
    await persist(renewed);
    return renewed.session!.access;
  });
}

export async function readChatGPTAccount(signal = AbortSignal.timeout(30_000)) {
  await accessToken(signal);
}

export async function disconnectChatGPT() {
  return withRegistration(async (saved, persist) => {
    if (!saved?.session) return true;
    const { refresh, access } = saved.session;
    await persist({ clientId: saved.clientId });
    const signal = AbortSignal.timeout(10_000);
    try {
      const url = (await discover(signal)).revocation_endpoint;
      if (!url) return false;
      const result = await authRequest(url, signal, new URLSearchParams({
        client_id: saved.clientId, token: refresh ?? access,
        token_type_hint: refresh ? 'refresh_token' : 'access_token',
      }));
      return result.ok;
    } catch { return false; }
  });
}

// No ambient API keys, organization/project headers, custom hosts or redirects.
export async function chatGPTRequest(path: 'models' | 'responses', signal: AbortSignal, body?: string) {
  let rejected: string | undefined;
  for (;;) {
    const access = await accessToken(signal, rejected);
    const response = await fetch(resource + '/' + path, {
      signal, redirect: 'error', method: body ? 'POST' : 'GET', body,
      headers: {
        Authorization: 'Bearer ' + access,
        ...(body ? { Accept: 'text/event-stream', 'Content-Type': 'application/json' } : { Accept: 'application/json' }),
      },
    }).catch(() => {
      signal.throwIfAborted();
      throw new Error('Could not reach the ChatGPT API. Check your network connection.');
    });
    if (response.ok) return response;
    await response.body?.cancel().catch(() => {});
    if (response.status === 401 && !rejected) { rejected = access; continue; }
    if (response.status === 401) throw new Error(reconnect);
    if (response.status === 403) throw new Error('ChatGPT access denied. Check plan sharing, workspace permissions and model access.');
    if (response.status === 429) throw new Error('ChatGPT usage or rate limit reached. Check https://chatgpt.com/settings/usage');
    if (response.status === 404) throw new Error('ChatGPT model unavailable. Refresh models with /model.');
    throw new Error('ChatGPT request failed (HTTP ' + response.status + '). Check your model and try again.');
  }
}
