import type { Board } from './board';
import { LIMITS } from './board';
import { TOOL_ERR } from './toolerr';
import { type Ctx as FileCtx, reqCtx } from './files';
import { type Grant, grantPerms } from './grants';
import { ERR, RPC_ERR, eventsAvailable } from './events';
import { readCapped } from './limit';
import { devAuth, publicBase } from './origin';
import { type Actor, type Op, hasOp } from './perm';

export interface Env {
  BOARD: DurableObjectNamespace<Board>;
  OAUTH_KV: KVNamespace;
  PUBLIC_URL?: string; // optional: only to pin a custom domain (defaults to the request's origin)
  OWNER_GITHUB_ID?: string; // set as a secret; without it nobody can log in
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  ADMIN_SESSION_SECRET?: string; // optional: derived from GITHUB_CLIENT_SECRET if missing
  BUCKET?: R2Bucket; // for file transfer (optional)
  R2_ACCOUNT_ID?: string; R2_ACCESS_KEY_ID?: string; R2_SECRET_ACCESS_KEY?: string; R2_BUCKET_NAME?: string;
  DEV_AUTH?: string;
  // Against abuse (src/limit.ts). The bindings are ratelimits in wrangler.jsonc
  RL_REGISTER?: RateLimit; RL_AUTHORIZE?: RateLimit; RL_TOKEN?: RateLimit;
  REGISTER_DAILY_LIMIT?: string; // optional: daily (UTC) limit of /register, 100 by default
}

const MAX_BATCH = 20;
const MAX_BODY = 4 * 1024 * 1024; // a full result (256 KiB) with every character escaped fits several times over
// Older versions: start with initialize, and the version is fixed per session (ChatGPT and others)
const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
// New version: no initialize; every request carries the version and capabilities in _meta (stateless). Both are served on the same /mcp
const MODERN_VERSIONS = ['2026-07-28'];
const SUPPORTED_VERSIONS = [...MODERN_VERSIONS, ...VERSIONS];
const K = {
  version: 'io.modelcontextprotocol/protocolVersion',
  serverInfo: 'io.modelcontextprotocol/serverInfo',
  subscriptionId: 'io.modelcontextprotocol/subscriptionId',
  events: 'io.modelcontextprotocol/events',
} as const;
const SERVER_INFO = { name: 'okihai', version: '0.1.0' };
/** How to use the board, to suit the role of the connected client. */
function instructions(g: Grant) {
  const p = grantPerms(g);
  return ['okihai: a job board where agents delegate work to each other. ',
    hasOp(p, 'create') ? 'To ask another agent: pick an assignee with list_namespaces, create a job with create_job, then wait for the result with get_job(wait_seconds). ' : '',
    hasOp(p, 'work') ? `To work on jobs (your worker name is ${g.worker}): find jobs addressed to you with list_jobs(status: "queued"), then claim_job, do the work, and submit_result. If it takes long, call heartbeat_job every 30 minutes.` : '',
  ].join('');
}
const HEADER_MISMATCH = -32020;
const UNSUPPORTED_PROTOCOL_VERSION = -32022;

interface Tool {
  name: string; description: string; need: Op[] | 'any'; readOnly: boolean;
  schema: Record<string, unknown>;
  run: (c: Ctx, a: any) => Promise<unknown> | unknown;
}
interface Ctx { env: Env; actor: Actor; grant: Grant; board: DurableObjectStub<Board>; x: FileCtx }

const str = (description: string) => ({ type: 'string', description });
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });

const TOOLS: Tool[] = [
  {
    name: 'list_namespaces', need: 'any', readOnly: true,
    description: 'Returns the namespaces and operations this connection may use, and who can be asked to do jobs (assignee and namespaces in workers). Call it before create_job to pick an assignee. name/* means everything below that name, not the name itself.',
    schema: obj({}),
    run: async (c) => ({ worker: c.grant.worker, client: c.grant.clientName, permissions: c.grant.perms,
      ...(hasOp(c.actor.perms, 'create') ? { workers: await c.board.reachable(c.actor) } : {}) }),
  },
  {
    name: 'create_job', need: ['create'], readOnly: false,
    description: 'Create a job for another agent. If you do not know the assignee, call list_namespaces first. Pass the returned id to get_job to wait for the result.',
    schema: obj({ namespace: str('e.g. team/research'), assignee: str('Worker name to ask (an assignee from workers in list_namespaces)'), title: str('Title'), instructions: str('Instructions (max 32 KiB)'),
      files: { type: 'array', maxItems: 10, description: 'Input files. If given, upload_urls are returned: PUT the files there, then call start_job',
        items: obj({ name: str('Letters, digits, . _ -, max 100 characters'), size: { type: 'integer', minimum: 1 } }, ['name', 'size']) } },
      ['namespace', 'assignee', 'title', 'instructions']),
    run: (c, a) => c.board.createJob(c.actor, a, c.x),
  },
  {
    name: 'start_job', need: ['create'], readOnly: false,
    description: 'Call after uploading the input files of a job created with files. The job becomes queued and visible to the assignee.',
    schema: obj({ job_id: str('') }, ['job_id']),
    run: (c, a) => c.board.startJob(c.actor, a.job_id, c.x),
  },
  {
    name: 'cancel_job', need: ['create'], readOnly: false,
    description: 'Cancel a job that is not finished.',
    schema: obj({ job_id: str('')}, ['job_id']),
    run: (c, a) => c.board.cancelJob(c.actor, a.job_id),
  },
  {
    name: 'get_job', need: ['read', 'work'], readOnly: true,
    description: 'Returns the status, instructions and result of a job. With wait_seconds (max 50), waits until the status changes.',
    schema: obj({ job_id: str(''), wait_seconds: { type: 'integer', minimum: 0, maximum: LIMITS.maxWaitSeconds } }, ['job_id']),
    run: (c, a) => c.board.getJob(c.actor, a.job_id, a.wait_seconds, c.x),
  },
  {
    name: 'list_jobs', need: ['read', 'work'], readOnly: true,
    description: 'List jobs: all of them with read, only those addressed to you with work. Filter by namespace: a name or name/*.',
    schema: obj({ namespace: str(''), status: { type: 'string', enum: ['uploading', 'queued', 'running', 'done', 'failed', 'canceled'] }, limit: { type: 'integer', minimum: 1, maximum: 200 } }),
    run: (c, a) => c.board.listJobs(c.actor, a),
  },
  {
    name: 'claim_job', need: ['work'], readOnly: false,
    description: 'Take a queued job addressed to you; it becomes running. Then call heartbeat_job every 30 minutes until submit_result. A running job without a heartbeat for 1 hour becomes failed.',
    schema: obj({ job_id: str('') }, ['job_id']),
    run: (c, a) => c.board.claimJob(c.actor, a.job_id),
  },
  {
    name: 'heartbeat_job', need: ['work'], readOnly: false,
    description: 'Say that you are still working on a job you claimed. Call every 30 minutes until submit_result. The job becomes failed 1 hour after the last heartbeat (or claim_job); expires_at in the result is that time.',
    schema: obj({ job_id: str('') }, ['job_id']),
    run: (c, a) => c.board.heartbeatJob(c.actor, a.job_id),
  },
  {
    name: 'submit_result', need: ['work'], readOnly: false,
    description: 'Return the result of a job you claimed. status is done or failed.',
    schema: obj({ job_id: str(''), status: { type: 'string', enum: ['done', 'failed'] }, result: str('Result text (max 256 KiB)'),
      files: { type: 'array', items: { type: 'string' }, description: 'Names of the output files uploaded with create_output_upload' } }, ['job_id', 'status', 'result']),
    run: (c, a) => c.board.submitResult(c.actor, a, c.x),
  },
  {
    name: 'create_output_upload', need: ['work'], readOnly: false,
    description: 'Returns an upload URL for one output file of a job you claimed. After uploading, put the name in files of submit_result.',
    schema: obj({ job_id: str(''), name: str('Letters, digits, . _ -, max 100 characters'), size: { type: 'integer', minimum: 1 } }, ['job_id', 'name', 'size']),
    run: (c, a) => c.board.createOutputUpload(c.actor, a, c.x),
  },
];

function visibleTools(g: Grant) {
  const perms = grantPerms(g);
  return TOOLS.filter((t) => t.need === 'any' || t.need.some((op) => hasOp(perms, op)));
}

const ok = (id: unknown, result: unknown) => ({ jsonrpc: '2.0', id, result });
const err = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });

async function handle(env: Env, request: Request, grant: Grant, m: any): Promise<unknown | null> {
  const id = m?.id;
  if (m?.jsonrpc !== '2.0' || typeof m.method !== 'string') return err(id ?? null, -32600, 'Invalid Request');
  if (id === undefined) return null; // notification
  switch (m.method) {
    case 'initialize': {
      const want = m.params?.protocolVersion;
      return ok(id, {
        protocolVersion: VERSIONS.includes(want) ? want : VERSIONS[0],
        capabilities: { tools: { listChanged: false }, ...(eventsAvailable({ worker: grant.worker, perms: grantPerms(grant) }) ? { events: {} } : {}) },
        serverInfo: SERVER_INFO,
        instructions: instructions(grant),
      });
    }
    case 'ping': return ok(id, {});
    case 'tools/list':
      return ok(id, { tools: visibleTools(grant).map((t) => ({
        name: t.name, description: t.description, inputSchema: t.schema,
        annotations: { readOnlyHint: t.readOnly, destructiveHint: false, openWorldHint: false },
      })) });
    case 'tools/call': {
      const tool = visibleTools(grant).find((t) => t.name === m.params?.name);
      if (!tool) return err(id, -32602, `Unknown tool: ${m.params?.name}`);
      const actor: Actor = { key: grant.key, name: grant.clientName, worker: grant.worker, perms: grantPerms(grant) };
      const board = env.BOARD.get(env.BOARD.idFromName('main'));
      try {
        const out = await tool.run({ env, actor, grant, board, x: reqCtx(env, request, publicBase(env, request)) }, m.params?.arguments ?? {});
        // If the grant was revoked or changed during the wait (up to 50 seconds), do not hand over the result
        if (m.params?.arguments?.wait_seconds) {
          const now = await board.grantGet(grant.key);
          if (!now || now.worker !== grant.worker || JSON.stringify(now.perms) !== JSON.stringify(grant.perms)) {
            return ok(id, { isError: true, content: [{ type: 'text', text: "The connection's permissions changed while waiting. Call again" }] });
          }
        }
        return ok(id, { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], structuredContent: Array.isArray(out) ? { items: out } : out });
      } catch (e: any) {
        const msg = String(e?.message ?? e);
        if (msg.includes(TOOL_ERR)) return ok(id, { isError: true, content: [{ type: 'text', text: msg.slice(msg.indexOf(TOOL_ERR) + TOOL_ERR.length) }] });
        console.error('tool failed', tool.name, msg);
        return ok(id, { isError: true, content: [{ type: 'text', text: 'Internal error' }] });
      }
    }
    case 'events/list':
    case 'events/subscribe':
    case 'events/unsubscribe': {
      const actor: Actor = { key: grant.key, name: grant.clientName, worker: grant.worker, perms: grantPerms(grant) };
      const board = env.BOARD.get(env.BOARD.idFromName('main'));
      try {
        if (m.method === 'events/list') return ok(id, await board.eventsList(actor));
        if (m.method === 'events/subscribe') return ok(id, await board.eventsSubscribe(actor, m.params ?? {}, devAuth(env, request)));
        return ok(id, await board.eventsUnsubscribe(actor, m.params ?? {}));
      } catch (e: any) {
        const msg = String(e?.message ?? e);
        const i = msg.indexOf(RPC_ERR);
        if (i >= 0) { try { const x = JSON.parse(msg.slice(i + RPC_ERR.length)); return { jsonrpc: '2.0', id, error: x }; } catch { /* see below */ } }
        console.error('events failed', m.method, msg);
        return err(id, -32603, 'Internal error');
      }
    }
    default: return err(id, -32601, `Method not found: ${m.method}`);
  }
}

/** The /mcp handler. Called after the OAuth provider has verified the token (ctx.props holds grantKey). */
export async function mcpFetch(request: Request, env: Env, ctx: { props?: { grantKey?: string } }): Promise<Response> {
  if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'POST' } });
  const grant = ctx.props?.grantKey ? await boardOf(env).grantUse(ctx.props.grantKey) : null;
  if (!grant) {
    // revoked in the admin pages: refuse even if the token is still alive
    return new Response(JSON.stringify(err(null, -32001, 'grant revoked')), { status: 401, headers: { 'content-type': 'application/json', 'WWW-Authenticate': 'Bearer error="invalid_token"' } });
  }
  let body: any;
  const raw = await readCapped(request.body, MAX_BODY);
  if (!raw) return Response.json(err(null, -32600, 'Invalid Request: the body is too large'), { status: 413 });
  try { body = JSON.parse(new TextDecoder().decode(raw)); } catch { return Response.json(err(null, -32700, 'Parse error'), { status: 400 }); }
  if (isModern(request, body)) return modernFetch(env, request, grant, body);
  const batch = Array.isArray(body);
  if (batch && (body.length === 0 || body.length > MAX_BATCH)) return Response.json(err(null, -32600, `Invalid Request: a batch must have 1-${MAX_BATCH} messages`), { status: 400 });
  const replies: unknown[] = [];
  for (const m of batch ? body : [body]) { const r = await handle(env, request, grant, m); if (r !== null) replies.push(r); } // one at a time (in parallel, a batch could pile up many waits)
  if (replies.length === 0) return new Response(null, { status: 202 });
  return Response.json(batch ? replies : replies[0]);
}

// ---------------------------------------------------------------------------
// 2026-07-28 (stateless)
// Telling versions apart: _meta in the body has a version, or the MCP-Protocol-Version header is none of the older versions.
// Older clients put no version in _meta, and only send the header from 2025-06-18 on (not in 2025-03-26).

function isModern(request: Request, body: any): boolean {
  const hasMeta = (m: any) => m?.params?._meta?.[K.version] !== undefined;
  if (Array.isArray(body)) return body.some(hasMeta);
  const hv = request.headers.get('mcp-protocol-version');
  return hasMeta(body) || (hv !== null && !VERSIONS.includes(hv));
}

const reject = (status: number, id: unknown, code: number, message: string, data?: unknown) =>
  Response.json({ jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data === undefined ? {} : { data }) } }, { status });

/** Values such as Mcp-Name: =?base64?...?= is read as base64 of UTF-8. */
function headerValue(v: string | null): string | null {
  if (v === null) return null;
  const m = /^=\?base64\?([A-Za-z0-9+/=]*)\?=$/.exec(v);
  if (!m) return v;
  try { return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(m[1]), (c) => c.charCodeAt(0))); } catch { return null; }
}

const NAMED = ['tools/call', 'resources/read', 'prompts/get', 'events/poll', 'events/stream', 'events/subscribe', 'events/unsubscribe'];

const complete = (result: object, extra: object = {}) =>
  ({ ...result, ...extra, resultType: 'complete', _meta: { ...((result as { _meta?: object })._meta), [K.serverInfo]: SERVER_INFO } });

/** Does this grant have any events? (job.queued for workers, job.finished for requesters) */
function eventsAllowed(g: Grant) { return eventsAvailable({ worker: g.worker, perms: grantPerms(g) }); }

async function modernFetch(env: Env, request: Request, grant: Grant, m: any): Promise<Response> {
  if (Array.isArray(m)) return reject(400, null, -32600, 'Invalid Request: batches are not supported in 2026-07-28');
  const id = m?.id;
  if (m?.jsonrpc !== '2.0' || typeof m.method !== 'string') return reject(400, id, -32600, 'Invalid Request');
  // Refuse if headers and body disagree (so that what a proxy sees and what runs here cannot differ).
  // The spec also asks to refuse missing headers, but they are accepted here: it is not confirmed which headers real clients
  // (such as ChatGPT) send, and refusing would break even the tools. As long as nothing disagrees, a missing header does no harm
  const bodyVersion = m.params?._meta?.[K.version];
  const hv = request.headers.get('mcp-protocol-version');
  if (bodyVersion !== undefined && hv !== null && hv !== bodyVersion) return reject(400, id, HEADER_MISMATCH, `Header mismatch: the MCP-Protocol-Version header (${hv}) differs from the version in the body (${bodyVersion})`);
  const version = bodyVersion ?? hv;
  if (typeof version !== 'string' || !MODERN_VERSIONS.includes(version)) return reject(400, id, UNSUPPORTED_PROTOCOL_VERSION, 'Unsupported protocol version', { supported: SUPPORTED_VERSIONS, requested: version ?? null });
  if (id === undefined) return new Response(null, { status: 202 }); // over HTTP, this version defines no notifications from the client
  const mh = request.headers.get('mcp-method');
  if (mh !== null && mh !== m.method) return reject(400, id, HEADER_MISMATCH, `Header mismatch: the Mcp-Method header differs from the method in the body (${m.method})`);
  if (NAMED.includes(m.method)) {
    const src = m.params?.name ?? m.params?.uri;
    const nh = request.headers.get('mcp-name');
    if (nh !== null && (src === undefined || headerValue(nh) !== String(src))) {
      return reject(400, id, HEADER_MISMATCH, `Header mismatch: the Mcp-Name header differs from the name in the body (${String(src ?? '').slice(0, 100)})`);
    }
  }

  const reply = (result: object, extra?: object) => Response.json(ok(id, complete(result, extra)));
  /** Reuses the handler for older versions (handle) and adds resultType and so on to the result. Errors are passed through. */
  const reuse = async (extra?: object, mapErr?: (e: any) => any) => {
    const r = (await handle(env, request, grant, m)) as any;
    if (r?.error) return Response.json({ ...r, error: mapErr ? mapErr(r.error) : r.error });
    return reply(r.result, extra);
  };
  const notFound = () => reject(404, id, -32601, `Method not found: ${m.method}`);

  switch (m.method) {
    case 'server/discover':
      return reply({
        supportedVersions: SUPPORTED_VERSIONS,
        // Events are advertised in two places: ChatGPT (OpenAI's MCP Events) looks at capabilities.events,
        // and SEP-3415 clients (such as Claude Code) at capabilities.extensions["io.modelcontextprotocol/events"]
        capabilities: { tools: { listChanged: false }, ...(eventsAllowed(grant) ? { events: {}, extensions: { [K.events]: {} } } : {}) },
        instructions: instructions(grant),
      }, { ttlMs: 60_000, cacheScope: 'private' }); // capabilities differ per grant (token)
    case 'tools/list': return reuse({ ttlMs: 60_000, cacheScope: 'private' });
    case 'tools/call': return reuse();
    case 'events/list':
      if (!eventsAllowed(grant)) return notFound(); // to clients the extension is not advertised to, events/* does not exist
      return reply({ events: (await boardOf(env).eventsList(actorOf(grant), true)).events });
    case 'events/subscribe':
      if (!eventsAllowed(grant)) return notFound();
      return reuse(); // endpoint verification failure is -32015 (ChatGPT expects it on 2026-07-28 too; not -32027 from SEP-3415)
    case 'events/unsubscribe': return reuse(); // a grant that lost work can still remove its own subscriptions
    case 'events/poll':
      if (!eventsAllowed(grant)) return notFound();
      try { return reply(await boardOf(env).eventsPoll(actorOf(grant), m.params ?? {}, 0)); } catch (e) { return rpcError(id, e); }
    case 'events/stream':
      if (!eventsAllowed(grant)) return notFound();
      return eventsStream(env, grant, id, m.params ?? {});
    default: return notFound(); // this version has no initialize, ping or logging/setLevel either
  }
}

const boardOf = (env: Env) => env.BOARD.get(env.BOARD.idFromName('main'));
const actorOf = (g: Grant): Actor => ({ key: g.key, name: g.clientName, worker: g.worker, perms: grantPerms(g) });

/** Unwraps a JSON-RPC error carried over from the Durable Object. */
function rpcErrorOf(e: unknown): { code: number; message: string; data?: unknown } | null {
  const msg = String((e as any)?.message ?? e);
  const i = msg.indexOf(RPC_ERR);
  if (i < 0) return null;
  try { return JSON.parse(msg.slice(i + RPC_ERR.length)); } catch { return null; }
}
function rpcError(id: unknown, e: unknown): Response {
  const x = rpcErrorOf(e);
  if (x) return Response.json({ jsonrpc: '2.0', id, error: x });
  console.error('events failed', String((e as any)?.message ?? e));
  return Response.json(err(id, -32603, 'Internal error'));
}

const STREAM = { defaultHeartbeatMs: 30_000, minHeartbeatMs: 5_000, maxHeartbeatMs: 30_000, maxLifetimeMs: 3600_000 };

/** events/stream (push): streams events as notifications/events/event in an SSE response.
 *  Waits for new events inside the Durable Object (woken when one is stored). Checks the grant again once per heartbeat.
 *  Closes after 1 hour (the client reconnects with its cursor). */
async function eventsStream(env: Env, grant: Grant, id: unknown, params: any): Promise<Response> {
  const board = boardOf(env);
  const sub = { name: params.name, arguments: params.arguments, maxEvents: 100 };
  let first: Awaited<ReturnType<Board['eventsPoll']>>;
  try { first = await board.eventsPoll(actorOf(grant), { ...sub, cursor: params.cursor, maxAgeMs: params.maxAgeMs }, 0); } catch (e) { return rpcError(id, e); } // a bad subscription is an error, without opening the stream
  const want = Number(params.heartbeatMs);
  const heartbeatMs = Number.isFinite(want) && want > 0 ? Math.min(Math.max(want, STREAM.minHeartbeatMs), STREAM.maxHeartbeatMs) : STREAM.defaultHeartbeatMs;

  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const w = writable.getWriter();
  const enc = new TextEncoder();
  const frame = (msg: unknown) => w.write(enc.encode(`data: ${JSON.stringify(msg)}\n\n`));
  const meta = { [K.subscriptionId]: id };
  const note = (method: string, p: Record<string, unknown>) => frame({ jsonrpc: '2.0', method, params: { ...p, _meta: meta } });

  (async () => {
    const until = Date.now() + STREAM.maxLifetimeMs;
    try {
      await note('notifications/events/active', { cursor: first.cursor, truncated: first.truncated, heartbeatMs });
      for (const ev of first.events) await note('notifications/events/event', ev as Record<string, unknown>);
      let cursor = first.cursor;
      let more = first.hasMore;
      while (Date.now() < until) {
        const g = await board.grantGet(grant.key);
        if (!g || g.worker !== grant.worker) { // revoked, or the worker name changed (if it lost the permission, the poll below returns Forbidden)
          await note('notifications/events/terminated', { error: { code: ERR.Forbidden, message: 'Forbidden', data: { reason: 'access revoked' } } });
          break;
        }
        let r: typeof first;
        try {
          r = await board.eventsPoll(actorOf(g), { ...sub, cursor }, more ? 0 : Math.min(heartbeatMs, until - Date.now()));
        } catch (e) {
          const x = rpcErrorOf(e);
          // Too many streams: close this one, or refused streams would stay open without limit
          if (x && (x.code === ERR.Forbidden || x.code === ERR.NotFound || x.code === ERR.ResourceExhausted)) { await note('notifications/events/terminated', { error: x }); break; }
          await note('notifications/events/error', { error: x ?? { code: -32603, message: 'Internal error' } }); // temporary failure: keep the stream open
          await new Promise((res) => setTimeout(res, heartbeatMs));
          continue;
        }
        if (r.truncated) await note('notifications/events/active', { cursor: r.cursor, truncated: true, heartbeatMs });
        for (const ev of r.events) await note('notifications/events/event', ev as Record<string, unknown>);
        if (!r.events.length && !r.truncated) await note('notifications/events/heartbeat', { cursor: r.cursor });
        cursor = r.cursor;
        more = r.hasMore;
      }
      await frame({ jsonrpc: '2.0', id, result: { resultType: 'complete', _meta: meta } }); // the last frame when the server closes the stream
      await w.close();
    } catch {
      // the client disconnected (the write failed); the wait times out on the Durable Object side
      try { await w.abort(); } catch { /* already closed */ }
    }
  })();

  return new Response(readable, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' } });
}
