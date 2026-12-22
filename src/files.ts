import type { Env } from './mcp';
import { r2Ready } from './secrets';
import { presign } from './sigv4';
import { rpcFailTool } from './toolerr';

export const FILE_LIM = { perJob: 10, maxBytes: 100_000_000, maxBytesR2: 1024 ** 3, urlTtlSec: 3600, uploadWindowMs: 3600_000 };
export const validFileName = (s: unknown): s is string => typeof s === 'string' && /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/.test(s);
// / in a namespace becomes ~ (so that the key prefix of a job in "a" cannot collide with a namespace called "a/jobs/<id>")
const nsKey = (ns: string) => ns.replaceAll('/', '~');
export const objectKey = (ns: string, jobId: string, kind: 'in' | 'out', name: string) => `ns/${nsKey(ns)}/jobs/${jobId}/${kind}/${name}`;
export const jobPrefix = (ns: string, jobId: string) => `ns/${nsKey(ns)}/jobs/${jobId}/`;

/** Per-request information (passed to the Durable Object): the public URL, for links to files. */
export interface Ctx { base: string }

/** How files travel: through the Worker (the default), or straight to R2 if an R2 API token is set (for files over 100 MB). null: no bucket. */
export type Mode = 'worker' | 'r2' | null;
export const mode = (env: Env): Mode => (!env.BUCKET ? null : r2Ready(env) ? 'r2' : 'worker');
/** Cloudflare refuses request bodies over 100 MB on its free plan, before they reach the Worker. */
export const maxBytes = (env: Env) => (mode(env) === 'r2' ? FILE_LIM.maxBytesR2 : FILE_LIM.maxBytes);
export function requireFiles(env: Env) {
  if (!mode(env)) rpcFailTool('File transfer is not set up on this board (it needs an R2 bucket)');
}

const enc = new TextEncoder();
const hmacKey = (raw: string, use: 'sign' | 'verify') => crypto.subtle.importKey('raw', enc.encode(raw), { name: 'HMAC', hash: 'SHA-256' }, false, [use]);
const signedText = (method: string, key: string, size: string, exp: string) => enc.encode(JSON.stringify([method, key, size, exp]));

/** URL for one file, one operation and one hour. For PUT the declared size is part of the signature. secret: see Board.fileSecret. */
export async function fileUrl(env: Env, c: Ctx, secret: string, method: 'GET' | 'PUT', key: string, size?: number): Promise<string> {
  if (mode(env) === 'r2') {
    return presign({
      method, host: `${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`, path: `/${env.R2_BUCKET_NAME}/${key}`,
      accessKeyId: env.R2_ACCESS_KEY_ID!, secretAccessKey: env.R2_SECRET_ACCESS_KEY!, expiresSec: FILE_LIM.urlTtlSec, contentLength: method === 'PUT' ? size : undefined,
    });
  }
  const exp = String(Math.floor(Date.now() / 1000) + FILE_LIM.urlTtlSec); const n = method === 'PUT' ? String(size) : '';
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(secret, 'sign'), signedText(method, key, n, exp)));
  return `${c.base}/files/${key}?${new URLSearchParams({ ...(n ? { size: n } : {}), exp, sig: [...sig].map((x) => x.toString(16).padStart(2, '0')).join('') })}`;
}

let secretCache: string | undefined; // the same for the whole board, and it never changes
/** /files/<key>: the other end of fileUrl. Bodies are streamed, never read here (that would use up the CPU time of the free plan). */
export async function serveFile(env: Env, request: Request): Promise<Response> {
  const no = (status: number, text: string) => new Response(text, { status, headers: { 'cache-control': 'no-store' } });
  const u = new URL(request.url); const { method } = request; const q = (k: string) => u.searchParams.get(k) ?? '';
  if (method !== 'GET' && method !== 'PUT') return no(405, 'Method Not Allowed');
  const m = /^\/files\/(ns\/[a-z0-9~-]+\/jobs\/([0-9a-f-]{36})\/(?:in|out)\/([^/]+))$/.exec(u.pathname);
  if (!m || !validFileName(m[3]) || !env.BUCKET) return no(404, 'Not Found');
  const [, key, jobId] = m; const [size, exp, sig] = [q('size'), q('exp'), q('sig')];
  if (!/^[0-9a-f]{64}$/.test(sig) || !/^[0-9]{1,12}$/.test(exp)) return no(403, 'Invalid URL');
  if (Number(exp) * 1000 < Date.now()) return no(403, 'This URL has expired. Get a new one from the board');
  const board = env.BOARD.get(env.BOARD.idFromName('main'));
  secretCache ??= await board.fileSecret();
  const bytes = new Uint8Array(sig.match(/../g)!.map((x) => parseInt(x, 16)));
  if (!(await crypto.subtle.verify('HMAC', await hmacKey(secretCache, 'verify'), bytes, signedText(method, key, method === 'PUT' ? size : '', exp)))) return no(403, 'Invalid URL');
  if (method === 'PUT') {
    if (request.headers.get('content-length') !== size || !request.body) return no(400, `Content-Length must be the declared size (${size} bytes)`);
    if (!(await board.jobExists(jobId))) return no(404, 'The job is gone'); // nothing would delete the file later
    await env.BUCKET.put(key, request.body);
    return new Response(null, { status: 200 });
  }
  const range = request.headers.has('range');
  const o = await env.BUCKET.get(key, range ? { range: request.headers } : {});
  if (!o) return no(404, 'Not Found');
  return sendObject(o, range, new Headers({
    'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${m[3]}"`,
    'content-security-policy': "default-src 'none'; sandbox", 'x-content-type-options': 'nosniff', 'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer',
  }));
}

/** The body of an R2 object as a response, with 206 if a range was asked for. */
export function sendObject(o: R2ObjectBody, range: boolean, h: Headers): Response {
  h.set('accept-ranges', 'bytes');
  const rg = (o as R2ObjectBody & { range?: { offset?: number; length?: number } }).range;
  if (range && rg && 'offset' in rg) {
    const off = rg.offset ?? 0; const len = rg.length ?? o.size - off;
    h.set('content-range', `bytes ${off}-${off + len - 1}/${o.size}`); h.set('content-length', String(len));
    return new Response(o.body, { status: 206, headers: h });
  }
  h.set('content-length', String(o.size));
  return new Response(o.body, { headers: h });
}

export async function deletePrefix(bucket: R2Bucket, prefix: string) {
  let cursor: string | undefined;
  do {
    const l = await bucket.list({ prefix, cursor });
    if (l.objects.length) await bucket.delete(l.objects.map((o) => o.key));
    cursor = l.truncated ? l.cursor : undefined;
  } while (cursor);
}
