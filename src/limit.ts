import type { Env } from './mcp';

// Protects the OAuth endpoints anyone can call (/register, /authorize, /callback, /token) from abuse.
// Every /register writes to KV. The free tier allows 1,000 KV writes a day, and once they are used up even the owner cannot connect.
// WAF rules cannot be applied to workers.dev, so the Worker itself refuses.
//
// - Per client IP: the Rate Limiting binding (ratelimits in wrangler.jsonc). Stops bursts.
//   The count is approximate and per data center
// - /register per day in total: counted in the Durable Object, so changing IPs cannot use up KV either.
//   The owner registers a few clients a day at most, so reaching the limit only blocks new connections that day; existing ones keep working
// - Size of a /register body: each registration is stored for 30 days, so large ones could fill KV.
// /authorize writes nothing until the owner has logged in (src/auth.ts), and /token only for existing grants (src/index.ts).

const DEFAULT_REGISTER_DAILY = 100;
const REGISTER_MAX_BYTES = 16 * 1024;

/** The whole body, or null if it is larger than max (stops reading there; Content-Length is not trusted). */
export async function readCapped(body: ReadableStream<Uint8Array> | null, max: number): Promise<Uint8Array | null> {
  const parts: Uint8Array[] = []; let n = 0;
  const reader = body?.getReader();
  for (;;) {
    const x = await reader?.read();
    if (!x || x.done) break;
    n += x.value.byteLength;
    if (n > max) { void reader!.cancel().catch(() => {}); return null; }
    parts.push(x.value);
  }
  const out = new Uint8Array(n); let at = 0;
  for (const p of parts) { out.set(p, at); at += p.byteLength; }
  return out;
}

function tooMany(retryAfter: number, description: string): Response {
  return Response.json({ error: 'temporarily_unavailable', error_description: description },
    { status: 429, headers: { 'retry-after': String(retryAfter), 'cache-control': 'no-store' } });
}

function limiterFor(env: Env, req: Request, path: string): RateLimit | undefined {
  if (path === '/register' && req.method === 'POST') return env.RL_REGISTER;
  if (path === '/token' && req.method === 'POST') return env.RL_TOKEN;
  if (path === '/authorize' || path === '/callback') return env.RL_AUTHORIZE;
  return undefined;
}

/** Returns a response to refuse, or the request to pass on. Without the binding (removed from the config) there is no per-IP limit. */
export async function guard(env: Env, req: Request): Promise<Response | Request> {
  const path = new URL(req.url).pathname;
  const ip = req.headers.get('cf-connecting-ip') ?? 'unknown';
  const rl = limiterFor(env, req, path);
  if (rl && !(await rl.limit({ key: `${path}:${ip}` })).success) return tooMany(60, 'Too many requests. Wait about a minute and try again.');
  if (path === '/register' && req.method === 'POST') {
    const body = await readCapped(req.body, REGISTER_MAX_BYTES);
    if (!body) return Response.json({ error: 'invalid_client_metadata', error_description: `The registration is too large (max ${REGISTER_MAX_BYTES} bytes)` }, { status: 413, headers: { 'cache-control': 'no-store' } });
    const max = Number(env.REGISTER_DAILY_LIMIT ?? DEFAULT_REGISTER_DAILY);
    const limit = Number.isInteger(max) && max >= 0 ? max : DEFAULT_REGISTER_DAILY;
    const ok = await env.BOARD.get(env.BOARD.idFromName('main')).takeDaily('register', limit);
    if (!ok) {
      const now = new Date();
      const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
      return tooMany(Math.ceil((midnight - now.getTime()) / 1000), "Client registrations reached today's limit. Try again tomorrow (UTC).");
    }
    return new Request(req.url, { method: 'POST', headers: req.headers, body });
  }
  return req;
}
