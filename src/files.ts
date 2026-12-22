import { devAuth } from './origin';
import type { Env } from './mcp';
import { r2Ready } from './secrets';
import { presign } from './sigv4';
import { rpcFailTool } from './toolerr';

export const FILE_LIM = { perJob: 10, maxBytes: 1024 ** 3, urlTtlSec: 3600, uploadWindowMs: 3600_000 };
export const validFileName = (s: unknown): s is string => typeof s === 'string' && /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/.test(s);
// / in a namespace becomes ~ (so that the key prefix of a job in "a" cannot collide with a namespace called "a/jobs/<id>")
const nsKey = (ns: string) => ns.replaceAll('/', '~');
export const objectKey = (ns: string, jobId: string, kind: 'in' | 'out', name: string) => `ns/${nsKey(ns)}/jobs/${jobId}/${kind}/${name}`;
export const jobPrefix = (ns: string, jobId: string) => `ns/${nsKey(ns)}/jobs/${jobId}/`;

/** Per-request information (passed to the Durable Object). dev is the route for local tests (/dev-files, unsigned). */
export interface Ctx { base: string; dev: boolean }
export const reqCtx = (env: Env, request: Request, base: string): Ctx => ({ base, dev: devAuth(env, request) && !!env.BUCKET });

export type Mode = 'r2' | 'dev' | null;
export function mode(env: Env, c: Ctx): Mode {
  if (!env.BUCKET) return null;
  if (r2Ready(env)) return 'r2';
  return c.dev ? 'dev' : null;
}
export function requireFiles(env: Env, c: Ctx): Mode {
  const m = mode(env, c);
  if (!m) rpcFailTool('File transfer is not set up on this board (it needs an R2 bucket and API token)');
  return m;
}

/** Presigned URL (one file, one operation, one hour). For PUT the declared size is part of the signature. */
export async function fileUrl(env: Env, c: Ctx, method: 'GET' | 'PUT', key: string, size?: number): Promise<string> {
  if (mode(env, c) === 'dev') return `${c.base}/dev-files/${key}`;
  return presign({
    method, host: `${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`, path: `/${env.R2_BUCKET_NAME}/${key}`,
    accessKeyId: env.R2_ACCESS_KEY_ID!, secretAccessKey: env.R2_SECRET_ACCESS_KEY!, expiresSec: FILE_LIM.urlTtlSec, contentLength: method === 'PUT' ? size : undefined,
  });
}

export async function deletePrefix(bucket: R2Bucket, prefix: string) {
  let cursor: string | undefined;
  do {
    const l = await bucket.list({ prefix, cursor });
    if (l.objects.length) await bucket.delete(l.objects.map((o) => o.key));
    cursor = l.truncated ? l.cursor : undefined;
  } while (cursor);
}
