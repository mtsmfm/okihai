// Shared by the end-to-end tests: requests to a local wrangler dev (DEV_AUTH=1), and connecting a client
import { createHash, randomBytes } from 'node:crypto';
export const BASE = process.env.BASE ?? 'http://localhost:8787';
let fails = 0;
export const done = () => { console.log(fails ? `\n${fails} FAILED` : '\nall passed'); process.exit(fails ? 1 : 0); };
export const check = (name, cond, extra = '') => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond ? '' : ' ' + extra}`); if (!cond) fails++; };
export const b64u = (b) => b.toString('base64url');
// The OAuth endpoints have per-IP limits (src/limit.ts). Locally cf-connecting-ip is trusted as is, so
// each connection pretends to come from its own IP (documentation ranges, one per test file), to keep the run as a whole under the limit of one IP
let testIp = 0;
export const nextIp = () => { testIp++; };
const net = process.argv[1].endsWith('e2e.mjs') ? '198.51.100' : '192.0.2';
const ipNow = () => `${net}.${testIp % 250 + 1}`;
const realFetch = globalThis.fetch;
globalThis.fetch = (url, init = {}) => {
  if (!String(url).startsWith(BASE)) return realFetch(url, init);
  const headers = new Headers(init.headers);
  if (!headers.has('accept-language')) headers.set('accept-language', 'ja'); // page checks are written against the Japanese UI (English is covered at the end)
  if (!headers.has('cf-connecting-ip')) headers.set('cf-connecting-ip', ipNow());
  return realFetch(url, { ...init, headers });
};

// The consent page is only for the logged-in owner
export const ownerCookie = (await fetch(`${BASE}/admin/login`, { redirect: 'manual' })).headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');

export async function connect(name, worker, perms, opts = {}) {
  testIp++;
  const redirect = opts.redirect ?? 'http://127.0.0.1:53682/callback';
  const reg = await (await fetch(`${BASE}/register`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: name, redirect_uris: [redirect], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }) })).json();
  const verifier = b64u(randomBytes(32));
  const challenge = b64u(createHash('sha256').update(verifier).digest());
  const q = new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: 'S256', state: 'st', resource: `${BASE}/mcp`, scope: 'offline_access' });
  const page = await fetch(`${BASE}/authorize?${q}`, { headers: { cookie: ownerCookie } });
  const cookies = [ownerCookie, ...page.headers.getSetCookie().map((c) => c.split(';')[0])].join('; ');
  const handle = /name="handle" value="([^"]+)"/.exec(await page.text())?.[1];
  const form = new URLSearchParams({ handle, decision: 'approve', worker, perms: perms.join('\n'), ...(opts.role ? { role: opts.role, ns: opts.ns ?? 'team' } : {}), ...(opts.revokeOld ? { revoke_old: '1' } : {}) });
  const post = await fetch(`${BASE}/authorize`, { method: 'POST', body: form, redirect: 'manual', headers: { cookie: cookies } });
  const cb = post.headers.get('location');
  const cookies2 = [...post.headers.getSetCookie().map((c) => c.split(';')[0]), cookies].join('; ');
  const done = await fetch(cb, { redirect: 'manual', headers: { cookie: cookies2 } });
  const loc = new URL(done.headers.get('location'));
  check(`${name}: redirect has code and iss`, loc.searchParams.get('code') && loc.searchParams.get('iss'), String(loc));
  const tok = await (await fetch(`${BASE}/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code: loc.searchParams.get('code'), client_id: reg.client_id, redirect_uri: redirect, code_verifier: verifier, resource: `${BASE}/mcp` }) })).json();
  check(`${name}: token response has scope`, typeof tok.scope === 'string' && tok.scope.includes('ns:') && tok.refresh_token, JSON.stringify(tok));
  console.log('     scope:', tok.scope);
  // Refresh with just grant_type, client_id and refresh_token (no resource or scope), twice in a row
  let rt = tok.refresh_token, at = tok.access_token;
  for (let i = 1; i <= 2; i++) {
    const r = await (await fetch(`${BASE}/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', client_id: reg.client_id, refresh_token: rt }) })).json();
    check(`${name}: refresh #${i} without resource`, r.access_token && r.refresh_token, JSON.stringify(r));
    rt = r.refresh_token ?? rt; at = r.access_token ?? at;
  }
  let n = 0;
  const call = async (method, params) => {
    const r = await fetch(`${BASE}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${at}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method, params }) });
    return r.json();
  };
  const tool = async (name, args) => { const j = await call('tools/call', { name, arguments: args }); if (j.error) return { err: true, data: j.error.message }; const r = j.result; return { err: !!r.isError, data: r.isError ? r.content[0].text : r.structuredContent }; };
  const refresh = async (scope) => { const r = await (await fetch(`${BASE}/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', client_id: reg.client_id, refresh_token: rt, ...(scope ? { scope } : {}) }) })).json(); if (r.refresh_token) rt = r.refresh_token; if (r.access_token) at = r.access_token; return r; };
  return { call, tool, token: () => at, refresh, loc: String(loc) };
}

export const waitFor = async (f, ms = 15000) => { const t = Date.now(); while (Date.now() - t < ms) { if (f()) return true; await new Promise((r) => setTimeout(r, 200)); } return false; };
