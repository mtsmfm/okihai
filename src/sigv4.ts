// AWS Signature V4 presigned URLs (query string form), for R2's S3-compatible API. No dependencies.
const enc = new TextEncoder();
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
const sha256 = async (s: string) => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
async function hmac(key: ArrayBuffer | Uint8Array, msg: string): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', k, enc.encode(msg));
}
export const uriEncode = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

export interface PresignOpts {
  method: 'GET' | 'PUT';
  host: string;
  path: string; // "/bucket/key..." (not encoded)
  accessKeyId: string;
  secretAccessKey: string;
  region?: string; // 'auto' for R2
  expiresSec: number;
  contentLength?: number; // for PUT, sign the size too (the sender must send the same Content-Length)
  now?: Date;
}

export async function presign(o: PresignOpts): Promise<string> {
  const region = o.region ?? 'auto';
  const now = o.now ?? new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, ''); // 20130524T000000Z
  const date = amzDate.slice(0, 8);
  const scope = `${date}/${region}/s3/aws4_request`;
  const headers: [string, string][] = [['host', o.host]];
  if (o.contentLength !== undefined) headers.push(['content-length', String(o.contentLength)]);
  headers.sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const signedHeaders = headers.map(([k]) => k).join(';');
  const q: [string, string][] = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'], ['X-Amz-Credential', `${o.accessKeyId}/${scope}`], ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', String(o.expiresSec)], ['X-Amz-SignedHeaders', signedHeaders],
  ];
  const canonicalQuery = q.map(([k, v]) => [uriEncode(k), uriEncode(v)] as const).sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('&');
  const canonicalPath = o.path.split('/').map(uriEncode).join('/');
  const canonicalRequest = [o.method, canonicalPath, canonicalQuery, headers.map(([k, v]) => `${k}:${v}\n`).join(''), signedHeaders, 'UNSIGNED-PAYLOAD'].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, await sha256(canonicalRequest)].join('\n');
  let k: ArrayBuffer = await hmac(enc.encode('AWS4' + o.secretAccessKey), date);
  for (const part of [region, 's3', 'aws4_request']) k = await hmac(k, part);
  const signature = hex(await hmac(k, stringToSign));
  return `https://${o.host}${canonicalPath}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}
