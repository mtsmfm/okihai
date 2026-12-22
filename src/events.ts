// MCP Events. Specs: the MCP events extension (SEP-3415, io.modelcontextprotocol/events) and OpenAI's MCP Events.
// Older versions (2025-xx, starting with initialize) get webhooks only (for ChatGPT).
// 2026-07-28 gets poll, push (events/stream) and webhooks. All three use the same events table and cursor (seq).
import { createCipheriv, createDecipheriv } from 'node:crypto';
import { writeAudit } from './audit';
import { type Actor, type Perm, can, hasOp, nsFilter, validType } from './perm';
import { getGrant, grantPerms } from './grants';
import { readCapped } from './limit';
import type { Env } from './mcp';

// JSON-RPC errors lose their class when they cross Durable Object RPC, so they travel as a marker in the message.
export const RPC_ERR = '[rpc] ';
export const ERR = { InvalidParams: -32602, NotFound: -32023, Forbidden: -32024, ResourceExhausted: -32025, Unsupported: -32026,
  // OpenAI's docs say -32015, SEP-3415 says -32027. ChatGPT, which uses webhooks, expects -32015 in either version (OpenAI's MCP Events docs).
  CallbackEndpointError: -32015 } as const;
export function rpcFail(code: number, message: string, data?: unknown): never {
  throw new Error(RPC_ERR + JSON.stringify({ code, message, data }));
}

export const EVENT_NAME = 'job.queued';
export const FINISHED = 'job.finished';
export const EVENT_DEF = {
  name: EVENT_NAME,
  description: 'A job addressed to you became queued. data is only a summary (get the instructions with get_job).',
  delivery: ['webhook'] as string[],
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  payloadSchema: {
    type: 'object',
    properties: { job_id: { type: 'string' }, title: { type: 'string' }, assignee: { type: 'string' }, created_at: { type: 'integer', description: 'epoch ms' } },
    required: ['job_id', 'title', 'assignee', 'created_at'],
  },
};

/** Tells the requester that a job ended. No result text (use get_job). Not sent for canceled, since the requester is the one who cancels. */
export const FINISHED_DEF = {
  name: FINISHED,
  description: 'A job in a namespace you can read finished: done or failed (timeouts count as failed: running for 1 hour without a heartbeat, or not uploaded within 1 hour). data is only a summary (get the result with get_job). Without arguments: every job you can see; job_id: watch just that job; namespace: only that namespace. Jobs that finished before you subscribed are not delivered, so check the status with get_job before watching.',
  delivery: ['webhook'] as string[],
  inputSchema: {
    type: 'object',
    properties: {
      job_id: { type: 'string', description: 'Deliver only when this job finishes (the id returned by create_job)' },
      namespace: { type: 'string', description: 'Deliver only jobs in this namespace: a name, or name/* for everything below it' },
    },
    additionalProperties: false,
  },
  payloadSchema: {
    type: 'object',
    properties: {
      job_id: { type: 'string' }, ns: { type: 'string' }, title: { type: 'string' }, assignee: { type: 'string' },
      status: { type: 'string', enum: ['done', 'failed'] }, finished_at: { type: 'integer', description: 'epoch ms' },
    },
    required: ['job_id', 'ns', 'title', 'assignee', 'status', 'finished_at'],
  },
};

type Who = { worker: string | null; perms: Perm[] };
/** Event types and which grants may subscribe. matches() decides for each event whether to deliver it. */
type EventDef = { name: string; delivery: string[] } & Record<string, unknown>;
const KINDS: Record<string, { def: EventDef; allowed: (w: Who) => boolean }> = {
  [EVENT_NAME]: { def: EVENT_DEF, allowed: (w) => !!w.worker && hasOp(w.perms, 'work') }, // the worker side
  [FINISHED]: { def: FINISHED_DEF, allowed: (w) => hasOp(w.perms, 'read') }, // the requester side (grants that can see results)
};
/** Does this grant have any events? (Used to advertise the capability.) */
export const eventsAvailable = (w: Who) => Object.values(KINDS).some((k) => k.allowed(w));
/** Clients on 2026-07-28 also see poll and push (the extension is defined from that version on, so older ones see webhooks only). */
const MODERN_DELIVERY = ['poll', 'push', 'webhook'];

export const POLL = { nextPollMs: 15_000, defaultMaxEvents: 50, maxMaxEvents: 100, scan: 500 };

const LIM = {
  defaultTtlMs: 3600_000, maxTtlMs: 7 * 24 * 3600_000, subsPerGrant: 10,
  subscribesPerMinute: 30, // each may POST to an endpoint of the caller's choice
  pendingPerSub: 200, // deliveries waiting per subscription; beyond it the oldest are dropped
  parallel: 5, alarmMs: 30_000, maxChallengeBody: 4096,
  maxAttempts: 8, baseDelayMs: 5_000, maxDelayMs: 10 * 60_000, timeoutMs: 10_000,
  maxBody: 256 * 1024, retentionMs: 14 * 24 * 3600_000,
};

const b64 = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b)));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const hex = (b: ArrayBuffer | Uint8Array) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');

/** whsec_ + base64 (24-64 bytes). Made by the client, never by the server. */
export function parseSecret(s: unknown): Uint8Array {
  if (typeof s !== 'string' || !s.startsWith('whsec_')) return rpcFail(ERR.InvalidParams, 'delivery.secret must start with whsec_');
  let raw: Uint8Array;
  try { raw = unb64(s.slice(6)); } catch { return rpcFail(ERR.InvalidParams, 'delivery.secret is not valid base64'); }
  if (raw.length < 24 || raw.length > 64) rpcFail(ERR.InvalidParams, 'delivery.secret must be 24-64 bytes');
  return raw;
}

async function sign(secret: Uint8Array, id: string, ts: number, body: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return 'v1,' + b64(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${id}.${ts}.${body}`)));
}

/** Callback endpoints must be https on a public host name. IP literals, localhost, internal names and credentials are refused. */
export function checkCallbackUrl(raw: unknown, allowInsecureLocal: boolean): URL {
  let u: URL;
  try { u = new URL(String(raw)); } catch { return rpcFail(ERR.InvalidParams, 'Invalid delivery.url'); }
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
  if (allowInsecureLocal && local && (u.protocol === 'http:' || u.protocol === 'https:')) return u; // local tests only
  if (u.protocol !== 'https:') rpcFail(ERR.InvalidParams, 'delivery.url must be https');
  if (u.username || u.password || u.hash) rpcFail(ERR.InvalidParams, 'delivery.url must not contain credentials or a fragment');
  const h = u.hostname.toLowerCase().replace(/\.+$/, ''); // so that a trailing dot cannot get around the checks
  if (u.port && u.port !== '443') rpcFail(ERR.InvalidParams, 'delivery.url must use port 443');
  const bad = h === 'localhost' || /^[0-9.]+$/.test(h) || h.includes(':') || !h.includes('.') ||
    /\.(local|localhost|internal|lan|home|corp|intranet)$/.test(h);
  if (bad) rpcFail(ERR.InvalidParams, 'delivery.url must be a public host name');
  return u;
}

type SubRow = { id: string; grant_key: string; name: string; args: string; worker: string; url: string; secret: string; expires_at: number; verified: number;
  created_at: number; last_delivery_at: number | null; last_error: string | null; active: number };
type SubArgs = { job_id?: string; namespace?: string };
/** Normalized JSON of the arguments (sorted keys). Part of a subscription's identity. */
const canonical = (args: SubArgs) => JSON.stringify(Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined).sort(([x], [y]) => x.localeCompare(y))));
type EventRow = { seq: number; event_id: string; name: string; ns: string; assignee: string; data: string; ts: number };

const unhex = (s: string) => new Uint8Array(s.match(/../g)!.map((x) => parseInt(x, 16)));

export class Events {
  private sql: SqlStorage;
  constructor(private ctx: DurableObjectState, private env: Env, private reschedule: () => void) {
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS subs (
      id TEXT PRIMARY KEY, grant_key TEXT NOT NULL, worker TEXT NOT NULL, url TEXT NOT NULL, secret TEXT NOT NULL,
      expires_at INTEGER NOT NULL, verified INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
      last_delivery_at INTEGER, last_error TEXT, active INTEGER NOT NULL DEFAULT 1, name TEXT NOT NULL DEFAULT 'job.queued', args TEXT NOT NULL DEFAULT '{}')`);
    // Tables from when there was one event type have no name column: add it (existing subscriptions are job.queued)
    const cols = this.sql.exec(`SELECT name FROM pragma_table_info('subs')`).toArray().map((r) => r.name);
    if (!cols.includes('name')) this.sql.exec(`ALTER TABLE subs ADD COLUMN name TEXT NOT NULL DEFAULT 'job.queued'`);
    if (!cols.includes('args')) this.sql.exec(`ALTER TABLE subs ADD COLUMN args TEXT NOT NULL DEFAULT '{}'`); // subscription arguments (normalized JSON)
    this.sql.exec(`CREATE TABLE IF NOT EXISTS events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL, name TEXT NOT NULL, ns TEXT NOT NULL,
      assignee TEXT NOT NULL, data TEXT NOT NULL, ts INTEGER NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS deliveries (
      id INTEGER PRIMARY KEY AUTOINCREMENT, sub_id TEXT NOT NULL, seq INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER NOT NULL, UNIQUE(sub_id, seq))`);
    this.sql.exec("INSERT OR IGNORE INTO meta (name,value) VALUES ('cursor_key', ?)", hex(crypto.getRandomValues(new Uint8Array(16))));
    this.cursorKey = unhex(String(this.sql.exec("SELECT value FROM meta WHERE name='cursor_key'").one().value));
  }

  // seq counts the events of the whole board, so showing it would reveal activity in namespaces the client cannot see.
  // A cursor is one encrypted block: seq (6 bytes), random (6), zeros (4, to tell a forged one)
  private cursorKey: Uint8Array;
  private toCursor(seq: number): string {
    const b = crypto.getRandomValues(new Uint8Array(16)); const v = new DataView(b.buffer);
    v.setUint16(0, Math.floor(seq / 2 ** 32)); v.setUint32(2, seq >>> 0); v.setUint32(12, 0);
    return hex(createCipheriv('aes-128-ecb', this.cursorKey, null).setAutoPadding(false).update(b));
  }
  /** The seq in a cursor. '0' means everything still kept. Other plain numbers (cursors from before they were encrypted) are lost: null. */
  private fromCursor(v: unknown): number | null {
    const s = String(v);
    if (s === '0') return 0;
    if (/^\d{1,15}$/.test(s)) return null;
    if (typeof v !== 'string' || !/^[0-9a-f]{32}$/.test(s)) return rpcFail(ERR.InvalidParams, 'Invalid cursor');
    const b = createDecipheriv('aes-128-ecb', this.cursorKey, null).setAutoPadding(false).update(unhex(s));
    const d = new DataView(b.buffer, b.byteOffset, b.byteLength);
    return b.byteLength === 16 && d.getUint32(12) === 0 ? d.getUint16(0) * 2 ** 32 + d.getUint32(2) : rpcFail(ERR.InvalidParams, 'Invalid cursor');
  }

  /** Subscription id, derived from (grant, endpoint, name, arguments). Arguments are normalized JSON, so key order does not matter. */
  private async subId(grantKey: string, url: string, name: string, args = '{}') {
    return 'sub_' + hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode([grantKey, url, name, args].join('\n')))).slice(0, 16);
  }

  list(a: Actor, modern = false) {
    return { events: Object.values(KINDS).filter((k) => k.allowed(a)).map((k) => (modern ? { ...k.def, delivery: MODERN_DELIVERY } : k.def)) };
  }

  /** Check a subscription's name and arguments: NotFound for an unknown name, Forbidden for a type this grant may not use, InvalidParams for bad arguments.
   *  The returned args are normalized (empty values dropped, keys sorted). */
  private kindOf(a: Actor, p: any): { name: string; args: SubArgs } {
    const k = typeof p?.name === 'string' ? KINDS[p.name] : undefined;
    if (!k) return rpcFail(ERR.NotFound, `unknown event: ${p?.name}`, { kind: 'event' });
    if (!k.allowed(a)) rpcFail(ERR.Forbidden, p.name === EVENT_NAME ? `${p.name} needs a connection with a worker name and the work permission` : `${p.name} needs a connection with the read permission`);
    return { name: p.name, args: this.parseArgs(p.name, p.arguments) };
  }

  /** Check and normalize arguments (does not look at permissions). */
  private parseArgs(name: string, given: unknown): SubArgs {
    const raw = (given ?? {}) as Record<string, unknown>;
    if (typeof raw !== 'object' || Array.isArray(raw)) rpcFail(ERR.InvalidParams, 'arguments must be an object');
    const keys = Object.keys(raw).filter((x) => raw[x] !== undefined && raw[x] !== null && raw[x] !== '');
    if (name === EVENT_NAME) {
      if (keys.length) rpcFail(ERR.InvalidParams, `${name} takes no arguments`);
      return {};
    }
    const bad = keys.filter((x) => x !== 'job_id' && x !== 'namespace');
    if (bad.length) rpcFail(ERR.InvalidParams, `${name} accepts only job_id and namespace (got ${bad.join(', ')})`);
    const args: SubArgs = {};
    if (keys.includes('job_id')) {
      if (typeof raw.job_id !== 'string' || raw.job_id.length > 64) rpcFail(ERR.InvalidParams, 'Invalid job_id');
      args.job_id = raw.job_id;
    }
    if (keys.includes('namespace')) {
      if (!validType(raw.namespace)) rpcFail(ERR.InvalidParams, 'namespace must be a name or name/* (e.g. team, team/*)');
      args.namespace = raw.namespace as string;
    }
    return args;
  }

  /** May this event go to a subscription with this grant and these arguments?
   *  job.queued: addressed to it, has work, still queued. job.finished: has read, and matches job_id and namespace if given. */
  private matches(a: Actor, name: string, e: EventRow, args: SubArgs = {}): boolean {
    if (e.name !== name) return false;
    if (name === FINISHED) {
      if (!can(a.perms, 'read', e.ns)) return false;
      if (args.namespace && !nsFilter(args.namespace)(e.ns)) return false;
      return !args.job_id || (JSON.parse(e.data) as { job_id: string }).job_id === args.job_id;
    }
    if (!a.worker || e.assignee !== a.worker || !can(a.perms, 'work', e.ns)) return false;
    const job = this.sql.exec('SELECT status FROM jobs WHERE id=?', (JSON.parse(e.data) as { job_id: string }).job_id).toArray()[0] as { status: string } | undefined;
    return job?.status === 'queued';
  }

  /** events/poll (and one round of push). cursor is where to continue (see toCursor); null means "from now".
   *  Returns only events that pass matches(), the same condition as webhooks. */
  poll(a: Actor, p: any) {
    const { name, args } = this.kindOf(a, p);
    const now = Date.now();
    const maxAge = p.maxAgeMs === undefined || p.maxAgeMs === null ? null : Number(p.maxAgeMs);
    if (maxAge !== null && (!Number.isFinite(maxAge) || maxAge < 0)) rpcFail(ERR.InvalidParams, 'Invalid maxAgeMs');
    const maxEvents = p.maxEvents === undefined || p.maxEvents === null ? POLL.defaultMaxEvents : Number(p.maxEvents);
    if (!Number.isInteger(maxEvents) || maxEvents < 1) rpcFail(ERR.InvalidParams, 'Invalid maxEvents');
    const cap = Math.min(maxEvents, POLL.maxMaxEvents);

    const head = this.sql.exec('SELECT COALESCE(MAX(seq),0) m FROM events').one().m as number;
    const done = (events: unknown[], cursor: number, truncated: boolean, hasMore: boolean) =>
      ({ events, cursor: this.toCursor(cursor), truncated, hasMore, nextPollMs: POLL.nextPollMs });
    if (p.cursor === undefined || p.cursor === null) return done([], head, false, false); // from now (maxAgeMs is ignored)
    const given = this.fromCursor(p.cursor); const c = given ?? Infinity;

    let start = c;
    let truncated = false;
    const minSeq = this.sql.exec('SELECT COALESCE(MIN(seq),0) m FROM events').one().m as number;
    if (c > head) { start = head; truncated = true; } // an old cursor, or the store was recreated: from now
    else if (c > 0 && minSeq > 0 && c < minSeq - 1) { start = minSeq - 1; truncated = true; } // older events are past retention and gone
    if (maxAge !== null) {
      // Skip events older than maxAgeMs; truncated is set if any were skipped
      const skipped = this.sql.exec('SELECT MAX(seq) m FROM events WHERE seq>? AND ts<?', start, now - maxAge).one().m as number | null;
      if (skipped !== null) { start = skipped; truncated = true; }
    }

    const rows = this.sql.exec('SELECT * FROM events WHERE seq>? ORDER BY seq LIMIT ?', start, POLL.scan).toArray() as unknown as EventRow[];
    const out: unknown[] = [];
    let cursor = start;
    let hasMore = rows.length === POLL.scan;
    for (let i = 0; i < rows.length; i++) {
      const e = rows[i];
      if (this.matches(a, name, e, args)) {
        if (out.length === cap) { hasMore = true; break; }
        out.push(this.occurrence(e));
      }
      cursor = e.seq;
    }
    return done(out, cursor, truncated, hasMore);
  }

  private occurrence(e: EventRow) {
    return { eventId: e.event_id, name: e.name, timestamp: new Date(e.ts).toISOString(), data: JSON.parse(e.data), cursor: this.toCursor(e.seq) };
  }

  /** For push: wait until a new event is stored, or for ms. */
  private listeners = new Set<() => void>();
  waitForEvent(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => { clearTimeout(t); this.listeners.delete(done); resolve(); };
      const t = setTimeout(done, ms);
      this.listeners.add(done);
    });
  }

  /** Make waiting streams look again (new event, or their grant changed). */
  wake() { for (const f of [...this.listeners]) f(); }

  private subscribes = new Map<string, number[]>();
  async subscribe(a: Actor, p: any, allowInsecureLocal: boolean) {
    const { name, args } = this.kindOf(a, p);
    const argsJson = canonical(args);
    const worker = a.worker ?? '';
    const now = Date.now();
    this.cleanup(now);
    const d = p.delivery;
    if (!d || d.mode !== 'webhook') rpcFail(ERR.Unsupported, 'Only webhook is supported', { feature: 'delivery.mode' });
    const url = checkCallbackUrl(d.url, allowInsecureLocal);
    const secret = parseSecret(d.secret);
    const ttl = p.ttlMs === undefined || p.ttlMs === null ? LIM.defaultTtlMs : Number(p.ttlMs);
    if (!Number.isFinite(ttl) || ttl <= 0) rpcFail(ERR.InvalidParams, 'Invalid ttlMs');
    const grantedTtl = Math.min(ttl, LIM.maxTtlMs);

    const maxAge = p.maxAgeMs === undefined || p.maxAgeMs === null ? null : Number(p.maxAgeMs);
    if (maxAge !== null && (!Number.isFinite(maxAge) || maxAge < 0)) rpcFail(ERR.InvalidParams, 'Invalid maxAgeMs');

    const recent = (this.subscribes.get(a.key) ?? []).filter((x) => now - x < 60_000);
    if (recent.length >= LIM.subscribesPerMinute) rpcFail(ERR.ResourceExhausted, 'Too many subscriptions. Try again shortly', { limit: 'subscribes_per_minute', max: LIM.subscribesPerMinute });
    recent.push(now); this.subscribes.set(a.key, recent);

    const id = await this.subId(a.key, url.toString(), name, argsJson);
    const secretB64 = b64(secret);
    const quota = () => {
      const n = this.sql.exec('SELECT COUNT(*) c FROM subs WHERE grant_key=? AND id<>?', a.key, id).one().c as number;
      if (n >= LIM.subsPerGrant) rpcFail(ERR.ResourceExhausted, 'Too many subscriptions', { limit: 'subscriptions_per_grant', max: LIM.subsPerGrant });
    };
    quota();
    // Verify the endpoint (draft (a): challenge). Not repeated for a verified (grant, URL) with the same secret.
    const before = this.sql.exec('SELECT * FROM subs WHERE id=?', id).toArray()[0] as unknown as SubRow | undefined;
    if (!before?.verified || before.secret !== secretB64) await this.verify(url, secret, id);
    // Other calls can come in during the await, so check the limit again afterwards. The write is an upsert.
    quota();
    this.sql.exec(
      `INSERT INTO subs (id,grant_key,name,args,worker,url,secret,expires_at,verified,created_at) VALUES (?,?,?,?,?,?,?,?,1,?)
       ON CONFLICT(id) DO UPDATE SET secret=excluded.secret, expires_at=excluded.expires_at, verified=1, active=1, worker=excluded.worker`,
      id, a.key, name, argsJson, worker, url.toString(), secretB64, now + grantedTtl, now);

    // Resend missed events (cursor). null means "from now".
    const head = (this.sql.exec('SELECT COALESCE(MAX(seq),0) m FROM events').one().m as number);
    let truncated = false;
    if (p.cursor !== undefined && p.cursor !== null) {
      const given = this.fromCursor(p.cursor); const c = given ?? Infinity;
      const minSeq = this.sql.exec('SELECT COALESCE(MIN(seq),0) m FROM events').one().m as number;
      if (c > head || (c > 0 && minSeq > 0 && c < minSeq - 1)) truncated = true;
      const floor = maxAge !== null ? now - maxAge : 0; // 0 means "nothing older than 0 ms", so nothing is resent
      if (c <= head) {
        const missed: number[] = [];
        for (const e of this.sql.exec('SELECT * FROM events WHERE seq>? AND ts>=? AND name=? ORDER BY seq DESC', c, floor, name) as unknown as Iterable<EventRow>) {
          if (!this.matches(a, name, e, args)) continue;
          if (missed.length === LIM.pendingPerSub) { truncated = true; break; } // only the newest
          missed.push(e.seq);
        }
        for (const seq of missed) this.sql.exec('INSERT OR IGNORE INTO deliveries (sub_id,seq,next_at) VALUES (?,?,?)', id, seq, now);
      }
      this.schedule();
    }
    // Renewing does not go to the history: clients do it often, and it says nothing new
    if (!before || before.secret !== secretB64) writeAudit(this.sql, 'event.subscribe', { key: a.key, name: a.name, worker: a.worker }, { detail: `${name}${argsJson === '{}' ? '' : ' ' + argsJson} → ${new URL(url).host} (${id})` });
    const s = this.sql.exec('SELECT * FROM subs WHERE id=?', id).one() as unknown as SubRow;
    return {
      id, refreshBefore: new Date(s.expires_at).toISOString(), cursor: this.toCursor(head), truncated,
      deliveryStatus: { active: !!s.active, lastDeliveryAt: s.last_delivery_at ? new Date(s.last_delivery_at).toISOString() : null, lastError: s.last_error },
    };
  }

  /** Idempotent. Accepts both OpenAI's form (name, arguments, delivery.url) and a bare id. Someone else's subscription is not removed (and nothing says it exists). */
  async unsubscribe(a: Actor, p: any) {
    // A grant that lost work can still remove its own subscriptions (so no permission check from kindOf())
    let url = '';
    try { url = new URL(String(p?.delivery?.url ?? '')).toString(); } catch { /* bare id */ }
    let row: SubRow | undefined;
    if (p?.id) row = this.sql.exec('SELECT * FROM subs WHERE id=? AND grant_key=?', String(p.id), a.key).toArray()[0] as unknown as SubRow | undefined;
    else if (typeof p?.name === 'string' && KINDS[p.name]) {
      // Identified by name, arguments and endpoint. If the arguments cannot be read, the first one with that name and endpoint
      let argsJson: string | null = null;
      try { argsJson = canonical(this.parseArgs(p.name, p.arguments)); } catch { /* see below */ }
      row = argsJson !== null
        ? this.sql.exec('SELECT * FROM subs WHERE id=? AND grant_key=?', await this.subId(a.key, url, p.name, argsJson), a.key).toArray()[0] as unknown as SubRow | undefined
        : this.sql.exec('SELECT * FROM subs WHERE url=? AND grant_key=? AND name=?', url, a.key, p.name).toArray()[0] as unknown as SubRow | undefined;
    } else row = this.sql.exec('SELECT * FROM subs WHERE url=? AND grant_key=?', url, a.key).toArray()[0] as unknown as SubRow | undefined;
    if (row) {
      this.sql.exec('DELETE FROM deliveries WHERE sub_id=?', row.id);
      this.sql.exec('DELETE FROM subs WHERE id=?', row.id);
      writeAudit(this.sql, 'event.unsubscribe', { key: a.key, name: a.name, worker: a.worker }, { detail: row.id });
    }
    return {};
  }

  /** A job became queued: queue deliveries to subscriptions (the alarm sends them). */
  private lastCleanup = 0;
  emitQueued(job: { id: string; ns: string; assignee: string; title: string; created_at: number }) {
    this.emit(EVENT_NAME, job, { job_id: job.id, title: job.title, assignee: job.assignee, created_at: job.created_at });
  }

  /** A job became done or failed: to the subscriptions of the requester side (grants with read). */
  emitFinished(job: { id: string; ns: string; assignee: string; title: string; status: string }, now = Date.now()) {
    this.emit(FINISHED, job, { job_id: job.id, ns: job.ns, title: job.title, assignee: job.assignee, status: job.status, finished_at: now });
  }

  private emit(name: string, job: { ns: string; assignee: string }, payload: Record<string, unknown>) {
    const now = Date.now();
    if (now - this.lastCleanup > 600_000) { this.lastCleanup = now; this.cleanup(now); } // so that events do not pile up without subscriptions
    const eventId = 'evt_' + crypto.randomUUID().replace(/-/g, '');
    const seq = this.sql.exec('INSERT INTO events (event_id,name,ns,assignee,data,ts) VALUES (?,?,?,?,?,?) RETURNING seq', eventId, name, job.ns, job.assignee, JSON.stringify(payload), now).one().seq as number;
    // Queue deliveries. Whether the grant may see this namespace is checked when sending, by reading the grant again
    const subs = name === EVENT_NAME
      ? this.sql.exec('SELECT id FROM subs WHERE active=1 AND name=? AND worker=? AND expires_at>?', name, job.assignee, now)
      : this.sql.exec('SELECT id FROM subs WHERE active=1 AND name=? AND expires_at>?', name, now);
    for (const s of subs.toArray() as unknown as { id: string }[]) {
      this.sql.exec('INSERT OR IGNORE INTO deliveries (sub_id,seq,next_at) VALUES (?,?,?)', s.id, seq, now);
      this.sql.exec('DELETE FROM deliveries WHERE id IN (SELECT id FROM deliveries WHERE sub_id=? ORDER BY seq DESC LIMIT -1 OFFSET ?)', s.id, LIM.pendingPerSub);
    }
    this.schedule();
    this.wake();
  }

  /** When a grant is revoked, delete its subscriptions and pending deliveries. */
  purgeGrant(grantKey: string) {
    const ids = (this.sql.exec('SELECT id FROM subs WHERE grant_key=?', grantKey).toArray() as unknown as { id: string }[]).map((r) => r.id);
    for (const id of ids) this.sql.exec('DELETE FROM deliveries WHERE sub_id=?', id);
    this.sql.exec('DELETE FROM subs WHERE grant_key=?', grantKey);
    if (ids.length) writeAudit(this.sql, 'event.unsubscribe', { key: grantKey }, { detail: `removed ${ids.length} subscription(s) because the connection was revoked` });
    return ids.length;
  }

  /** For the admin pages. Never returns secrets. */
  adminList() {
    return (this.sql.exec('SELECT id, name, args, worker, url, expires_at, active, created_at, last_delivery_at, last_error, grant_key FROM subs ORDER BY created_at DESC').toArray() as unknown as Omit<SubRow, 'secret' | 'verified'>[]);
  }

  cleanup(now = Date.now()) {
    this.sql.exec('DELETE FROM deliveries WHERE sub_id IN (SELECT id FROM subs WHERE expires_at<=?)', now);
    this.sql.exec('DELETE FROM subs WHERE expires_at<=?', now);
    this.sql.exec('DELETE FROM events WHERE ts<?', now - LIM.retentionMs);
    this.sql.exec('DELETE FROM deliveries WHERE seq NOT IN (SELECT seq FROM events)');
  }

  /** When the next delivery is due (null if none). Board sets the alarm in one place, together with R2 deletions. */
  nextAt(): number | null { return this.sql.exec('SELECT MIN(next_at) m FROM deliveries').one().m as number | null; }
  private schedule() { this.reschedule(); }

  private async post(url: string, secret: Uint8Array, id: string, body: string, subId?: string): Promise<Response> {
    const ts = Math.floor(Date.now() / 1000);
    const headers: Record<string, string> = {
      'content-type': 'application/json', 'webhook-id': id, 'webhook-timestamp': String(ts),
      'webhook-signature': await sign(secret, id, ts, body), 'user-agent': 'okihai',
    };
    if (subId) headers['X-MCP-Subscription-Id'] = subId;
    return fetch(url, { method: 'POST', headers, body, redirect: 'manual', signal: AbortSignal.timeout(LIM.timeoutMs) });
  }

  private async verify(url: URL, secret: Uint8Array, subId: string) {
    const challenge = b64(crypto.getRandomValues(new Uint8Array(24)));
    const fail = (reason: string): never => rpcFail(ERR.CallbackEndpointError, `Could not verify the callback endpoint: ${reason}`, { reason });
    let res: Response;
    try {
      res = await this.post(url.toString(), secret, 'msg_verification_' + crypto.randomUUID().replace(/-/g, ''), JSON.stringify({ type: 'verification', challenge }), subId);
    } catch (e: any) {
      return fail(e?.name === 'TimeoutError' ? 'timeout' : 'connection_refused');
    }
    if (!res.ok) { void res.body?.cancel().catch(() => {}); return fail(res.status >= 500 ? 'http_5xx' : 'http_4xx'); }
    let got: unknown;
    try {
      const body = await readCapped(res.body, LIM.maxChallengeBody); // the endpoint is the client's: do not read whatever it sends
      got = (JSON.parse(new TextDecoder().decode(body ?? new Uint8Array())) as { challenge?: unknown } | null)?.challenge;
    } catch { return fail('challenge_failed'); }
    if (typeof got !== 'string' || got.length !== challenge.length || !timingEqual(got, challenge)) fail('challenge_failed');
  }

  /** Durable Object alarm: send the deliveries that are due. One at a time per grant, and without waiting for the others,
   *  so that a slow endpoint only delays its own. */
  async alarm() {
    this.cleanup();
    const end = Date.now() + LIM.alarmMs; const busy = new Map<string, Promise<void>>();
    try {
      for (;;) {
        if (Date.now() < end) for (const d of this.nextDue()) {
          if (busy.size >= LIM.parallel) break;
          if (busy.has(d.grant_key)) continue;
          // One failure must not stop the rest. A failed delivery stays, to be retried after a delay.
          busy.set(d.grant_key, this.deliver(d).catch((e) => { console.error('deliver failed', String(e?.message ?? e)); this.retryLater(d); }).finally(() => { busy.delete(d.grant_key); }));
        }
        if (!busy.size) break;
        await Promise.race([...busy.values(), this.waitForEvent(1000)]); // also look again when a new event arrives
      }
    } finally {
      this.schedule(); // always set the next alarm, whatever happens
    }
  }
  /** The oldest due delivery of each grant. */
  private nextDue() {
    return this.sql.exec(`SELECT d.id, d.sub_id, d.seq, d.attempts, COALESCE(s.grant_key, '') grant_key, MIN(d.next_at) at FROM deliveries d LEFT JOIN subs s ON s.id=d.sub_id
      WHERE d.next_at<=? GROUP BY COALESCE(s.grant_key, '') ORDER BY at`, Date.now()).toArray() as unknown as { id: number; sub_id: string; seq: number; attempts: number; grant_key: string }[];
  }

  private retryLater(d: { id: number; attempts: number }) {
    const attempts = d.attempts + 1;
    if (attempts >= LIM.maxAttempts) return void this.sql.exec('DELETE FROM deliveries WHERE id=?', d.id);
    this.sql.exec('UPDATE deliveries SET attempts=?, next_at=? WHERE id=?', attempts, Date.now() + Math.min(LIM.baseDelayMs * 2 ** d.attempts, LIM.maxDelayMs), d.id);
  }

  private async deliver(d: { id: number; sub_id: string; seq: number; attempts: number }) {
    const drop = () => this.sql.exec('DELETE FROM deliveries WHERE id=?', d.id);
    const sub = this.sql.exec('SELECT * FROM subs WHERE id=? AND active=1', d.sub_id).toArray()[0] as unknown as SubRow | undefined;
    const ev = this.sql.exec('SELECT * FROM events WHERE seq=?', d.seq).toArray()[0] as unknown as EventRow | undefined;
    if (!sub || !ev) return void drop();
    // The grant was revoked, lost the permission, or (for job.queued) the job is no longer queued: do not send
    const grant = getGrant(this.sql, sub.grant_key);
    const kind = KINDS[sub.name];
    const who = grant ? { key: grant.key, worker: grant.worker, perms: grantPerms(grant) } : null;
    if (!grant || !who || !kind || !kind.allowed(who) || (sub.name === EVENT_NAME && grant.worker !== sub.worker)) { // revoked, or lost the permission this type needs: remove the subscription
      this.sql.exec('DELETE FROM deliveries WHERE sub_id=?', sub.id);
      this.sql.exec('DELETE FROM subs WHERE id=?', sub.id);
      return;
    }
    let subArgs: SubArgs = {};
    try { subArgs = JSON.parse(sub.args ?? '{}'); } catch { /* old row */ }
    if (!this.matches(who, sub.name, ev, subArgs)) return void drop(); // e.g. no permission for just this namespace, or the arguments do not match

    const body = JSON.stringify(this.occurrence(ev));
    if (body.length > LIM.maxBody) return void drop();
    let category: string | null = null;
    try {
      const res = await this.post(sub.url, unb64(sub.secret), ev.event_id, body, sub.id);
      void res.body?.cancel().catch(() => {}); // only the status matters
      if (res.ok) {
        this.sql.exec('UPDATE subs SET last_delivery_at=?, last_error=NULL WHERE id=?', Date.now(), sub.id);
        writeAudit(this.sql, 'event.sent', { worker: sub.worker }, { job_id: JSON.parse(ev.data).job_id, ns: ev.ns, detail: `${sub.id} attempt ${d.attempts + 1}` });
        return void drop();
      }
      if (res.status === 410) { this.sql.exec(`UPDATE subs SET active=0, last_error='http_4xx' WHERE id=?`, sub.id); return void drop(); }
      if (res.status === 413) { this.sql.exec(`UPDATE subs SET last_error='http_4xx' WHERE id=?`, sub.id); return void drop(); }
      if (res.status >= 300 && res.status < 400) { this.sql.exec(`UPDATE subs SET last_error='http_4xx' WHERE id=?`, sub.id); return void drop(); } // redirects are neither followed nor retried
      category = res.status >= 500 ? 'http_5xx' : 'http_4xx';
    } catch (e: any) {
      category = e?.name === 'TimeoutError' ? 'timeout' : 'connection_refused';
    }
    const attempts = d.attempts + 1;
    this.sql.exec('UPDATE subs SET last_error=? WHERE id=?', category, sub.id);
    if (attempts >= LIM.maxAttempts) {
      writeAudit(this.sql, 'event.failed', { worker: sub.worker }, { job_id: JSON.parse(ev.data).job_id, ns: ev.ns, detail: `${sub.id} ${category}, gave up after ${attempts} attempts` });
      return void drop();
    }
    const delay = Math.min(LIM.baseDelayMs * 2 ** d.attempts, LIM.maxDelayMs);
    this.sql.exec('UPDATE deliveries SET attempts=?, next_at=? WHERE id=?', attempts, Date.now() + delay, d.id);
  }
}

function timingEqual(a: string, b: string): boolean {
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
