import { DurableObject } from 'cloudflare:workers';
import { type AuditKind, type Who, initAudit, pruneActors, pruneAudit, queryAudit, recentlyRead, writeAudit } from './audit';
import { ERR, Events, rpcFail } from './events';
import { type Grant, expiredGrants, getGrant, grantPerms, initGrants, listGrants, putGrant, reachableWorkers, touchGrant, workersFor } from './grants';
import { FILE_LIM, type Ctx as FileCtx, deletePrefix, fileUrl, jobPrefix, maxBytes, mode, objectKey, requireFiles, validFileName } from './files';
import type { Env } from './mcp';
import { TOOL_ERR } from './toolerr';
import { type Actor, type JobRow, can, canSee, validNamespace, validType } from './perm';

export const LIMITS = {
  instructions: 32 * 1024,
  result: 256 * 1024,
  title: 200,
  openPerNs: 20,
  runningTimeoutMs: 3600_000, // a running job fails 1 hour after its last heartbeat (the claim or heartbeat_job)
  heartbeatEveryMs: 30 * 60_000, // how often workers are told to send a heartbeat (documentation only)
  retentionMs: 14 * 24 * 3600_000,
  writesPerMinute: 30,
  maxWaitSeconds: 50,
  maxJobs: 5000, // total jobs kept
  jobsPerCreator: 1000, // of these, by one connection. Beyond it, its own oldest finished jobs make room, so that it cannot fill the board for others
  tokensPerDay: 200, // tokens issued to one connection (each writes to KV; a client normally refreshes about once an hour)
  readsPerMinute: 600,
  waitersPerGrant: 5,
  streamsPerGrant: 10, // concurrent events/stream (push) waits, counted apart from get_job waits
};

const fail = (m: string): never => { throw new Error(TOOL_ERR + m); };
const NOT_FOUND = 'No such job';
/** created_by of test jobs sent from the admin pages */
export const TEST_CREATOR = 'admin:test';
const ADMIN = { key: TEST_CREATOR, name: 'owner (admin)' };
const TEST_INSTRUCTIONS = 'This is a okihai connection test. No work is needed. Call submit_result with status "done" and result "ok".';

type View = Omit<JobRow, 'created_by'>;
const view = ({ created_by: _c, ...rest }: JobRow): View => rest;

export class Board extends DurableObject<Env> {
  private sql = this.ctx.storage.sql;
  private writes = new Map<string, number[]>();
  private events: Events;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    initAudit(this.sql); initGrants(this.sql);
    this.events = new Events(ctx, env, () => this.reschedule());
    this.sql.exec(`CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY, ns TEXT NOT NULL, assignee TEXT NOT NULL, title TEXT NOT NULL,
      instructions TEXT NOT NULL, status TEXT NOT NULL, result_text TEXT, claimed_by TEXT,
      created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, claimed_at INTEGER
    )`);
    this.sql.exec('CREATE INDEX IF NOT EXISTS jobs_ns_status ON jobs(ns, status)');
    // last sign of life (claim_job and heartbeat_job); added to old tables
    if (!this.sql.exec(`SELECT name FROM pragma_table_info('jobs')`).toArray().some((r) => r.name === 'alive_at')) this.sql.exec('ALTER TABLE jobs ADD COLUMN alive_at INTEGER');
    // so that sweep (run on every read and write) and lists do not scan every row
    this.sql.exec('CREATE INDEX IF NOT EXISTS jobs_status_claimed ON jobs(status, claimed_at)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS jobs_status_created ON jobs(status, created_at)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS jobs_updated ON jobs(updated_at)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS jobs_created ON jobs(created_at)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS jobs_creator ON jobs(created_by, updated_at)');
    this.sql.exec(`CREATE TABLE IF NOT EXISTS files (
      job_id TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, size INTEGER NOT NULL, confirmed INTEGER NOT NULL DEFAULT 0, etag TEXT,
      PRIMARY KEY (job_id, kind, name))`);
    // R2 objects waiting to be deleted. Queued before the rows go, deleted by the alarm (so it can retry if interrupted)
    // daily counters (only /register for now); day is YYYY-MM-DD in UTC
    this.sql.exec('CREATE TABLE IF NOT EXISTS quota (day TEXT NOT NULL, name TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, name))');
    this.sql.exec('CREATE TABLE IF NOT EXISTS purge (prefix TEXT NOT NULL, at INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (prefix, at))');
  }

  // ---- Connections (grants). Called by the Worker, which has checked the token or the owner's login ----
  /** For a request with a token: the grant, noting its use. null if it was revoked. */
  grantUse(key: string): Grant | null { touchGrant(this.sql, key); return getGrant(this.sql, key); }
  grantGet(key: string): Grant | null { return getGrant(this.sql, key); }
  grantsList() { return listGrants(this.sql); }
  grantAdd(x: Grant) { putGrant(this.sql, x); }
  /** Only changes a grant that still exists, so saving an old page cannot bring back a revoked one. */
  grantUpdate(key: string, worker: string | null, perms: string[]) {
    const x = getGrant(this.sql, key); if (!x) return;
    putGrant(this.sql, { ...x, worker, perms }); this.events.wake();
  }
  grantRevoke(key: string) {
    this.sql.exec('DELETE FROM grants WHERE key=?', key);
    this.events.purgeGrant(key); this.events.wake();
  }
  /** Why no token may be issued to this grant now, or null. */
  grantTokenRefusal(key: string): 'revoked' | 'too_many' | null {
    const x = getGrant(this.sql, key); if (!x) return 'revoked';
    return this.takeDaily(`tokens for ${x.worker ?? x.clientName.slice(0, 40)} (${key.slice(0, 8)})`, LIMITS.tokensPerDay) ? null : 'too_many';
  }
  /** Who can be asked to do jobs, for list_namespaces. */
  reachable(a: Actor) { this.readRate(a); return reachableWorkers(listGrants(this.sql), a.perms); }

  // Expire things. Called on every read and write (does not rely on the alarm).
  private log(a: Who | null, kind: AuditKind, j?: { id?: string; ns?: string }, detail?: string) {
    writeAudit(this.sql, kind, a && { key: (a as Actor).key, name: (a as Actor).name, worker: (a as Actor).worker }, { job_id: j?.id, ns: j?.ns, detail });
  }
  private deny(a: Actor, what: string, id: unknown): never {
    // An operation on a job that is missing or not permitted. Records who tried what; the caller cannot tell which it was
    writeAudit(this.sql, 'denied', { key: a.key, name: a.name, worker: a.worker }, { job_id: typeof id === 'string' ? id.slice(0, 64) : undefined, detail: what });
    return fail(NOT_FOUND);
  }

  private lastSweep = 0;
  private lastHourly = 0;
  private sweep(now = Date.now()) {
    if (now - this.lastSweep < 5000) return; // Do not run in full on every call or on every one-second check while waiting
    this.lastSweep = now;
    pruneAudit(this.sql, now);
    if (now - this.lastHourly > 3600_000) {
      this.lastHourly = now;
      pruneActors(this.sql);
      for (const k of expiredGrants(this.sql, now)) this.grantRevoke(k);
    }
    type Expired = { id: string; ns: string; assignee: string; title: string };
    const stale = this.sql.exec(`SELECT id, ns, assignee, title FROM jobs WHERE status='running' AND COALESCE(alive_at, claimed_at) < ?`, now - LIMITS.runningTimeoutMs).toArray() as unknown as Expired[];
    for (const r of stale) writeAudit(this.sql, 'job.expire', null, { job_id: r.id, ns: r.ns, detail: 'failed: running for 1 hour without a heartbeat' });
    this.sql.exec(
      `UPDATE jobs SET status='failed', result_text='Timed out (running for 1 hour without heartbeat_job)', updated_at=? WHERE status='running' AND COALESCE(alive_at, claimed_at) < ?`,
      now, now - LIMITS.runningTimeoutMs,
    );
    const unsent = this.sql.exec(`SELECT id, ns, assignee, title FROM jobs WHERE status='uploading' AND created_at < ?`, now - FILE_LIM.uploadWindowMs).toArray() as unknown as Expired[];
    for (const r of unsent) { writeAudit(this.sql, 'job.expire', null, { job_id: r.id, ns: r.ns, detail: 'input upload did not finish within 1 hour' }); this.queuePurge(r.ns, r.id); }
    this.sql.exec(`UPDATE jobs SET status='failed', result_text='The input files were not uploaded within 1 hour', updated_at=? WHERE status='uploading' AND created_at < ?`, now, now - FILE_LIM.uploadWindowMs);
    for (const r of [...stale, ...unsent]) this.events.emitFinished({ ...r, status: 'failed' }, now); // tell the requester
    const old = this.sql.exec('SELECT id, ns FROM jobs WHERE updated_at < ?', now - LIMITS.retentionMs).toArray() as unknown as { id: string; ns: string }[];
    for (const r of old) this.remove(r);
  }
  private remove(j: { id: string; ns: string }) {
    this.queuePurge(j.ns, j.id); // Delete the R2 objects too (in case there is no lifecycle rule), before the files rows go
    this.sql.exec('DELETE FROM files WHERE job_id=?', j.id);
    this.sql.exec('DELETE FROM jobs WHERE id=?', j.id);
  }

  /** Queue R2 deletions: once now, and once after the URLs expire (1 hour), to catch uploads made after a cancel. */
  private queuePurge(ns: string, id: string) {
    if (!this.env.BUCKET) return;
    if (!this.sql.exec('SELECT 1 FROM files WHERE job_id=? LIMIT 1', id).toArray().length) return; // jobs without files never touch R2
    const now = Date.now(); const p = jobPrefix(ns, id);
    this.sql.exec('INSERT OR IGNORE INTO purge (prefix, at) VALUES (?, ?), (?, ?)', p, now, p, now + (FILE_LIM.urlTtlSec + 60) * 1000);
    this.reschedule();
  }
  /** There is only one alarm, so set it to the earliest thing waiting (event deliveries, R2 deletions). */
  private reschedule() {
    const times = [this.events.nextAt(), this.sql.exec('SELECT MIN(at) m FROM purge').one().m as number | null].filter((t): t is number => t !== null);
    if (times.length) void this.ctx.storage.setAlarm(Math.max(Math.min(...times), Date.now()));
  }
  private async drainPurge() {
    const bucket = this.env.BUCKET; if (!bucket) return;
    const now = Date.now();
    for (const r of this.sql.exec('SELECT prefix, at, tries FROM purge WHERE at<=? LIMIT 20', now).toArray() as unknown as { prefix: string; at: number; tries: number }[]) {
      try { await deletePrefix(bucket, r.prefix); this.sql.exec('DELETE FROM purge WHERE prefix=? AND at=?', r.prefix, r.at); } catch (e: any) {
        console.error('purge failed', String(e?.message ?? e));
        this.sql.exec('DELETE FROM purge WHERE prefix=? AND at=?', r.prefix, r.at);
        if (r.tries + 1 < 10) this.sql.exec('INSERT OR IGNORE INTO purge (prefix, at, tries) VALUES (?, ?, ?)', r.prefix, Date.now() + 60_000, r.tries + 1); // retry in 1 minute (up to 10 times)
      }
    }
  }

  /** Key that signs file URLs (src/files.ts). Random, made on first use, and used for nothing else. */
  fileSecret(): string {
    this.sql.exec("INSERT OR IGNORE INTO meta (name,value) VALUES ('file_key', ?)", crypto.randomUUID() + crypto.randomUUID());
    return String(this.sql.exec("SELECT value FROM meta WHERE name='file_key'").one().value);
  }
  jobExists(id: string): boolean { return this.sql.exec('SELECT 1 FROM jobs WHERE id=?', id).toArray().length > 0; }
  private head = async (key: string) => { const o = await this.env.BUCKET!.head(key); return o ? { size: o.size, etag: o.etag } : null; };

  /** A job as shown to callers. Files get fresh download URLs. */
  private async present(j: JobRow, x: FileCtx) {
    const v = view(j);
    const rows = this.sql.exec('SELECT kind, name, size, etag FROM files WHERE job_id=? AND confirmed=1 ORDER BY kind, name', j.id).toArray() as unknown as { kind: 'in' | 'out'; name: string; size: number; etag: string | null }[];
    if (!rows.length) return v;
    if (!mode(this.env)) return { ...v, files_unavailable: true }; // status and result stay readable even if R2 is no longer configured
    // Compare with the ETag seen at confirmation, to catch a re-upload of the same size with different content
    const mk = (kind: 'in' | 'out') => Promise.all(rows.filter((r) => r.kind === kind).map(async (r) => {
      const key = objectKey(j.ns, j.id, kind, r.name);
      const o = await this.env.BUCKET!.head(key);
      if (!o || o.size !== r.size || (r.etag && o.etag !== r.etag)) return { name: r.name, size: r.size, error: o ? 'modified_after_upload' : 'missing' };
      return { name: r.name, size: r.size, download_url: await fileUrl(this.env, x, this.fileSecret(), 'GET', key) };
    }));
    return { ...v, input_files: await mk('in'), output_files: await mk('out') };
  }

  private reads = new Map<string, number[]>();
  private readRate(a: Actor) {
    const now = Date.now();
    const list = (this.reads.get(a.key) ?? []).filter((t) => now - t < 60_000);
    if (list.length >= LIMITS.readsPerMinute) fail('Too many reads. Try again shortly');
    list.push(now); this.reads.set(a.key, list);
  }
  private waiters = new Map<string, number>();

  private rate(a: Actor) {
    const now = Date.now();
    const list = (this.writes.get(a.key) ?? []).filter((t) => now - t < 60_000);
    if (list.length >= LIMITS.writesPerMinute) fail('Too many writes. Try again shortly');
    list.push(now);
    this.writes.set(a.key, list);
  }

  private get(id: string): JobRow | null {
    return (this.sql.exec('SELECT * FROM jobs WHERE id=?', id).toArray()[0] as unknown as JobRow) ?? null;
  }
  private visible(a: Actor, id: string): JobRow {
    const j = typeof id === 'string' ? this.get(id) : null;
    if (!j || !canSee(a, j)) return this.deny(a, 'view', id);
    return j;
  }

  /** What start/cancel may act on: with create, a job you created yourself or one you can see with read.
   *  create alone must not expose someone else's instructions or result (idempotent success returns them). A job you cannot see is treated as missing. */
  private manageable(a: Actor, id: unknown, what: string): JobRow {
    const j = typeof id === 'string' ? this.get(id) : null;
    if (!j || !can(a.perms, 'create', j.ns) || !(j.created_by === a.key || can(a.perms, 'read', j.ns))) return this.deny(a, what, id);
    return j;
  }

  async createJob(a: Actor, p: { namespace: string; assignee: string; title: string; instructions: string; files?: { name: string; size: number }[] }, x: FileCtx) {
    this.sweep(); this.rate(a);
    if (!validNamespace(p.namespace)) fail('Invalid namespace');
    if (!can(a.perms, 'create', p.namespace)) { this.log(a, 'denied', { ns: p.namespace }, 'create: no permission'); fail('No create permission in that namespace'); }
    if (typeof p.assignee !== 'string' || !/^[a-z0-9-]+$/.test(p.assignee)) fail('Invalid assignee');
    if (typeof p.title !== 'string' || !p.title || p.title.length > LIMITS.title) fail(`title must be 1-${LIMITS.title} characters`);
    if (typeof p.instructions !== 'string' || !p.instructions) fail('instructions is required');
    if (new TextEncoder().encode(p.instructions).length > LIMITS.instructions) fail('instructions is too large (max 32 KiB)');
    const files = p.files ?? [];
    if (!Array.isArray(files) || files.length > FILE_LIM.perJob) fail(`At most ${FILE_LIM.perJob} files`);
    const seen = new Set<string>();
    for (const f of files) {
      if (!validFileName(f?.name) || seen.has(f.name)) fail('Invalid file name in files (letters, digits, . _ -, max 100 characters, no duplicates)');
      if (!Number.isInteger(f.size) || f.size < 1 || f.size > maxBytes(this.env)) fail(`size in files must be an integer from 1 to ${maxBytes(this.env)} bytes`);
      seen.add(f.name);
    }
    if (files.length) requireFiles(this.env);
    const names = workersFor(listGrants(this.sql), p.namespace);
    if (!names.includes(p.assignee)) {
      this.log(a, 'denied', { ns: p.namespace }, `create_job: assignee ${p.assignee.slice(0, 40)} has no work permission`);
      // Do not tell "no such worker" from "that worker has no work here" (so worker names in other namespaces cannot be probed)
      fail(`Assignee not accepted. Who can be asked in ${p.namespace}: ${names.length ? names.join(', ') : 'nobody'} (see list_namespaces for the rest)`);
    }
    const open = this.sql.exec(`SELECT COUNT(*) c FROM jobs WHERE ns=? AND status IN ('uploading','queued','running')`, p.namespace).one().c as number;
    if (open >= LIMITS.openPerNs) fail('This namespace already has the maximum of 20 open jobs');
    if ((this.sql.exec('SELECT COUNT(*) c FROM jobs WHERE created_by=?', a.key).one().c as number) >= LIMITS.jobsPerCreator) {
      const oldest = this.sql.exec("SELECT id, ns FROM jobs WHERE created_by=? AND status IN ('done','failed','canceled') ORDER BY updated_at LIMIT 1", a.key).toArray()[0] as unknown as { id: string; ns: string } | undefined;
      if (oldest) this.remove(oldest); else fail(`This connection already has ${LIMITS.jobsPerCreator} jobs`);
    }
    if ((this.sql.exec('SELECT COUNT(*) c FROM jobs').one().c as number) >= LIMITS.maxJobs) fail('The job store is full. Wait until old jobs expire');
    const now = Date.now();
    const id = crypto.randomUUID();
    this.sql.exec(
      `INSERT INTO jobs (id,ns,assignee,title,instructions,status,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)`,
      id, p.namespace, p.assignee, p.title, p.instructions, files.length ? 'uploading' : 'queued', a.key, now, now,
    );
    for (const f of files) this.sql.exec("INSERT INTO files (job_id,kind,name,size) VALUES (?,'in',?,?)", id, f.name, f.size);
    const created = this.get(id)!;
    this.log(a, 'job.create', created, `→ ${p.assignee}: ${p.title}`);
    if (!files.length) {
      this.events.emitQueued(created); // emits job.queued if the assignee subscribes
      return view(created);
    }
    const upload_urls = await Promise.all(files.map(async (f) => ({
      name: f.name, size: f.size, method: 'PUT', headers: { 'content-length': String(f.size) }, expires_in: FILE_LIM.urlTtlSec,
      url: await fileUrl(this.env, x, this.fileSecret(), 'PUT', objectKey(created.ns, id, 'in', f.name), f.size),
    })));
    return { ...view(created), upload_urls, next: 'PUT the files to upload_urls, then call start_job (within 1 hour)' };
  }

  /** Queue a job whose inputs are uploaded (the assignee can now see it, and job.queued is emitted). */
  async startJob(a: Actor, id: string, x: FileCtx) {
    this.sweep(); this.rate(a);
    const j = this.manageable(a, id, 'start');
    if (j.status !== 'uploading') {
      if (j.status === 'queued' || j.status === 'running') return view(j); // repeating is fine
      return fail(`This job is ${j.status} and cannot be started`);
    }
    requireFiles(this.env);
    const rows = this.sql.exec("SELECT name, size FROM files WHERE job_id=? AND kind='in'", j.id).toArray() as unknown as { name: string; size: number }[];
    const bad: string[] = []; const ok: { name: string; etag: string }[] = [];
    for (const r of rows) { const got = await this.head(objectKey(j.ns, j.id, 'in', r.name)); if (!got || got.size !== r.size) bad.push(!got ? `${r.name} (not uploaded)` : `${r.name} (size mismatch: ${got.size} / ${r.size})`); else ok.push({ name: r.name, etag: got.etag }); }
    if (bad.length) fail(`Some files are not uploaded yet: ${bad.join(', ')}`);
    const j2 = this.get(id)!; // Another start_job or a cancel can come in during the await
    if (j2.status === 'queued' || j2.status === 'running') return view(j2); // the loser of two concurrent start_job calls also succeeds
    if (j2.status !== 'uploading') return fail(`This job is ${j2.status} and cannot be started`);
    for (const f of ok) this.sql.exec("UPDATE files SET confirmed=1, etag=? WHERE job_id=? AND kind='in' AND name=?", f.etag, j.id, f.name);
    this.sql.exec(`UPDATE jobs SET status='queued', updated_at=? WHERE id=?`, Date.now(), id);
    const q = this.get(id)!;
    this.log(a, 'job.start', q, `${rows.length} file(s)`);
    this.events.emitQueued(q);
    return view(q);
  }

  cancelJob(a: Actor, id: string): View {
    this.sweep(); this.rate(a);
    return this.cancel(a, this.manageable(a, id, 'cancel'));
  }
  private cancel(a: Who, j: JobRow): View {
    const id = j.id;
    if (j.status === 'canceled') return view(j);
    if (j.status === 'done' || j.status === 'failed') fail('This job is already finished and cannot be canceled');
    this.sql.exec(`UPDATE jobs SET status='canceled', updated_at=? WHERE id=?`, Date.now(), id);
    this.log(a, 'job.cancel', j);
    this.queuePurge(j.ns, j.id); // delete its input and output files too
    return view(this.get(id)!);
  }

  async getJob(a: Actor, id: string, waitSeconds = 0, x: FileCtx = { base: '' }) {
    this.sweep(); this.readRate(a);
    let j = this.visible(a, id);
    const wait = Math.min(Math.max(0, Number(waitSeconds) || 0), LIMITS.maxWaitSeconds);
    const until = Date.now() + wait * 1000;
    const first = j.status;
    if (wait > 0 && j.status === first && ['uploading', 'queued', 'running'].includes(j.status)) {
      if ((this.waiters.get(a.key) ?? 0) >= LIMITS.waitersPerGrant) fail('Too many concurrent waits');
      this.waiters.set(a.key, (this.waiters.get(a.key) ?? 0) + 1);
      try {
        while (j.status === first && Date.now() < until) {
          await new Promise((r) => setTimeout(r, 1000));
          this.sweep();
          j = this.visible(a, id);
        }
      } finally { this.waiters.set(a.key, (this.waiters.get(a.key) ?? 1) - 1); }
    }
    if (!recentlyRead(this.sql, a.key, j.id, j.status)) this.log(a, 'job.read', j, j.status);
    return this.present(j, x);
  }

  /** Summaries for lists (no instructions or results; use get_job). For a grant, the same rule as canSee, but in SQL:
   *  filtering after LIMIT would let jobs it cannot see push its own out of the list. */
  private summaries(f: { ns?: string; status?: string; viewer?: Actor }, cap: number) {
    const where: string[] = []; const args: unknown[] = [];
    // A pattern as a range: "a/*" is everything from "a/" up to "a0" (0 is the character after /)
    const range = (type: string) => (type.endsWith('/*') ? { lo: type.slice(0, -1), hi: type.slice(0, -2) + '0' } : { lo: type, hi: type + ' ' });
    if (f.status) { where.push('status=?'); args.push(f.status); }
    if (f.ns) { const x = range(f.ns); where.push('ns>=? AND ns<?'); args.push(x.lo, x.hi); }
    if (f.viewer) {
      const of = (op: string) => JSON.stringify(f.viewer!.perms.filter((p) => p.op === op).map((p) => range(p.type)));
      const within = "EXISTS (SELECT 1 FROM json_each(?) p WHERE ns>=json_extract(p.value,'$.lo') AND ns<json_extract(p.value,'$.hi'))";
      where.push(`(${within} OR (assignee=? AND status<>'uploading' AND ${within}))`); args.push(of('read'), f.viewer.worker ?? '', of('work'));
    }
    return this.sql.exec(
      `SELECT id, ns, assignee, title, status, claimed_by, created_by, created_at, updated_at, claimed_at FROM jobs ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC LIMIT ${cap}`, ...args,
    ).toArray() as unknown as Omit<JobRow, 'instructions' | 'result_text'>[];
  }

  listJobs(a: Actor, p: { namespace?: string; status?: string; limit?: number }) {
    this.sweep(); this.readRate(a);
    if (p.namespace !== undefined && !validType(p.namespace)) fail('Invalid namespace');
    if (p.status !== undefined && !['uploading', 'queued', 'running', 'done', 'failed', 'canceled'].includes(p.status)) fail('Invalid status');
    const lim = Math.min(Math.max(1, Math.trunc(Number(p.limit)) || 50), 200);
    return this.summaries({ ns: p.namespace, status: p.status, viewer: a }, lim).map(({ created_by: _c, ...rest }) => rest);
  }

  claimJob(a: Actor, id: string): View {
    this.sweep(); this.rate(a);
    const j = this.visible(a, id);
    if (!a.worker || j.assignee !== a.worker || !can(a.perms, 'work', j.ns)) this.deny(a, 'claim', id);
    if (j.status === 'running' && j.claimed_by === a.worker) return view(j); // repeating is fine
    if (j.status !== 'queued') fail(`This job is ${j.status} and cannot be claimed`);
    const now = Date.now();
    this.sql.exec(`UPDATE jobs SET status='running', claimed_by=?, claimed_at=?, alive_at=?, updated_at=? WHERE id=?`, a.worker, now, now, now, id);
    this.log(a, 'job.claim', j);
    return view(this.get(id)!);
  }

  /** Say that a claimed job is still being worked on. Only for a running job claimed by the caller. Returns when it will time out. */
  heartbeatJob(a: Actor, id: string) {
    this.sweep(); this.rate(a);
    const j = this.visible(a, id);
    if (!a.worker || j.assignee !== a.worker || !can(a.perms, 'work', j.ns) || j.claimed_by !== a.worker) this.deny(a, 'heartbeat', id);
    if (j.status !== 'running') fail(`This job is ${j.status} (heartbeat works only while running)`);
    const now = Date.now();
    this.sql.exec('UPDATE jobs SET alive_at=? WHERE id=?', now, id);
    return { id, status: 'running', expires_at: new Date(now + LIMITS.runningTimeoutMs).toISOString(), next_heartbeat_within_minutes: LIMITS.heartbeatEveryMs / 60_000 };
  }

  /** Upload URL for one output file. Only for a running job claimed by the caller. */
  async createOutputUpload(a: Actor, p: { job_id: string; name: string; size: number }, x: FileCtx) {
    this.sweep(); this.rate(a);
    const j = this.visible(a, p.job_id);
    if (!a.worker || j.assignee !== a.worker || !can(a.perms, 'work', j.ns) || j.claimed_by !== a.worker) this.deny(a, 'output_upload', p.job_id);
    if (j.status !== 'running') fail(`This job is ${j.status} (uploads work only while running)`);
    requireFiles(this.env);
    if (!validFileName(p.name)) fail('Invalid name (letters, digits, . _ -, max 100 characters)');
    if (!Number.isInteger(p.size) || p.size < 1 || p.size > maxBytes(this.env)) fail(`size must be an integer from 1 to ${maxBytes(this.env)} bytes`);
    const prev = this.sql.exec("SELECT confirmed FROM files WHERE job_id=? AND kind='out' AND name=?", j.id, p.name).toArray()[0] as { confirmed: number } | undefined;
    if (prev?.confirmed) fail('That file is already confirmed and cannot be uploaded again');
    const n = this.sql.exec("SELECT COUNT(*) c FROM files WHERE job_id=? AND kind='out' AND name<>?", j.id, p.name).one().c as number;
    if (n >= FILE_LIM.perJob) fail(`At most ${FILE_LIM.perJob} output files`);
    this.sql.exec("INSERT INTO files (job_id,kind,name,size,confirmed) VALUES (?,'out',?,?,0) ON CONFLICT(job_id,kind,name) DO UPDATE SET size=excluded.size, confirmed=0", j.id, p.name, p.size);
    this.log(a, 'job.upload', j, `${p.name} (${p.size} bytes)`);
    return { name: p.name, size: p.size, method: 'PUT', headers: { 'content-length': String(p.size) }, expires_in: FILE_LIM.urlTtlSec,
      url: await fileUrl(this.env, x, this.fileSecret(), 'PUT', objectKey(j.ns, j.id, 'out', p.name), p.size), next: 'After uploading, put the name in files of submit_result' };
  }

  async submitResult(a: Actor, p: { job_id: string; status: string; result: string; files?: string[] }, x: FileCtx = { base: '' }): Promise<View> {
    this.sweep(); this.rate(a);
    const j = this.visible(a, p.job_id);
    if (!a.worker || j.assignee !== a.worker || !can(a.perms, 'work', j.ns)) this.deny(a, 'submit', p.job_id);
    if (p.status !== 'done' && p.status !== 'failed') fail("status must be 'done' or 'failed'");
    if (typeof p.result !== 'string') fail('result is required');
    if (new TextEncoder().encode(p.result).length > LIMITS.result) fail('result is too large (max 256 KiB)');
    if ((j.status === 'done' || j.status === 'failed') && j.status === p.status && j.result_text === p.result) return view(j); // the same content again
    if (j.status !== 'running') fail(`This job is ${j.status} and cannot take a result (call claim_job first)`);
    if (j.claimed_by !== a.worker) this.deny(a, 'submit', p.job_id);
    const names = p.files ?? [];
    if (!Array.isArray(names) || names.length > FILE_LIM.perJob || names.some((n) => !validFileName(n))) fail('files must be an array of output file names');
    if (names.length) {
      requireFiles(this.env);
      const bad: string[] = []; const ok: { n: string; size: number; etag: string }[] = [];
      for (const n of names) {
        const row = this.sql.exec("SELECT size FROM files WHERE job_id=? AND kind='out' AND name=?", j.id, n).toArray()[0] as { size: number } | undefined;
        if (!row) { bad.push(`${n} (no create_output_upload call)`); continue; }
        const got = await this.head(objectKey(j.ns, j.id, 'out', n));
        if (!got || got.size !== row.size) bad.push(!got ? `${n} (not uploaded)` : `${n} (size mismatch: ${got.size} / ${row.size})`); else ok.push({ n, size: row.size, etag: got.etag });
      }
      if (bad.length) fail(`Could not confirm the output files: ${bad.join(', ')}`);
      const j3 = this.get(j.id)!; // A cancel, a timeout or another submit can come in during the await
      if (j3.status !== 'running') fail(`This job is no longer running (${j3.status})`);
      // Confirm only rows whose size is still the one checked (fail if create_output_upload changed it during the await)
      for (const f of ok) {
        const w = this.sql.exec("UPDATE files SET confirmed=1, etag=? WHERE job_id=? AND kind='out' AND name=? AND size=?", f.etag, j.id, f.n, f.size).rowsWritten;
        if (!w) fail(`${f.n} changed while being checked. Call submit_result again`);
      }
    }
    this.sql.exec(`UPDATE jobs SET status=?, result_text=?, updated_at=? WHERE id=?`, p.status, p.result, Date.now(), j.id);
    this.log(a, 'job.submit', j, names.length ? `${p.status} (${names.length} file(s))` : p.status);
    this.events.emitFinished({ id: j.id, ns: j.ns, assignee: j.assignee, title: j.title, status: p.status }); // tell the requester
    return view(this.get(j.id)!);
  }

  // MCP Events
  eventsList(a: Actor, modern = false) { return this.events.list(a, modern); }
  async eventsSubscribe(a: Actor, p: unknown, allowInsecureLocal: boolean) {
    try { return await this.events.subscribe(a, p, allowInsecureLocal); } catch (e: any) {
      const m = String(e?.message ?? '');
      if (m.includes('"code":-32024') || m.includes('"code":-32602') || m.includes(`"code":${ERR.CallbackEndpointError}`)) this.log(a, 'denied', undefined, `events/subscribe: ${m.replace(/^.*\[rpc\] /, '').slice(0, 160)}`);
      throw e;
    }
  }
  /** events/poll. With waitMs > 0 (push), when there is nothing to deliver, waits up to waitMs for a new event. */
  async eventsPoll(a: Actor, p: any, waitMs = 0) {
    this.sweep();
    if (waitMs <= 0) { // A direct poll counts as a read (push waits do not: the heartbeat sets their pace)
      const now = Date.now();
      const list = (this.reads.get(a.key) ?? []).filter((t) => now - t < 60_000);
      if (list.length >= LIMITS.readsPerMinute) rpcFail(ERR.ResourceExhausted, 'Too many reads. Try again shortly', { limit: 'reads_per_minute', max: LIMITS.readsPerMinute });
      list.push(now); this.reads.set(a.key, list);
    }
    let r = this.events.poll(a, p);
    if (waitMs > 0 && r.events.length === 0 && !r.hasMore) {
      const n = this.streams.get(a.key) ?? 0;
      if (n >= LIMITS.streamsPerGrant) rpcFail(ERR.ResourceExhausted, 'Too many concurrent events/stream connections', { limit: 'streams_per_grant', max: LIMITS.streamsPerGrant });
      this.streams.set(a.key, n + 1);
      const until = Date.now() + Math.min(waitMs, 60_000);
      try {
        // Waking up for an event that is not for this grant must not show, so keep waiting
        while (r.events.length === 0 && !r.hasMore && Date.now() < until) {
          await this.events.waitForEvent(until - Date.now());
          this.sweep();
          const now = getGrant(this.sql, a.key); // It may have been revoked or changed during the wait
          if (!now || now.worker !== a.worker) rpcFail(ERR.Forbidden, 'Forbidden', { reason: 'access revoked' });
          const truncated = r.truncated; // also report what was skipped before
          r = this.events.poll({ ...a, perms: grantPerms(now!) }, { ...p, cursor: r.cursor, maxAgeMs: undefined });
          r.truncated ||= truncated;
        }
      } finally { this.streams.set(a.key, (this.streams.get(a.key) ?? 1) - 1); }
    }
    return r;
  }
  private streams = new Map<string, number>();
  /** Add one to today's count for name; true while within the limit. Only the first refusal of the day goes to the history, so the owner notices. */
  takeDaily(name: string, limit: number): boolean {
    const day = new Date().toISOString().slice(0, 10);
    this.sql.exec('DELETE FROM quota WHERE day < ?', day);
    const n = Number(this.sql.exec('INSERT INTO quota (day, name, n) VALUES (?, ?, 1) ON CONFLICT (day, name) DO UPDATE SET n = n + 1 RETURNING n', day, name).one().n);
    if (n === limit + 1) writeAudit(this.sql, 'admin.note', null, { detail: `${name} reached today's limit of ${limit} (UTC). Refusing until tomorrow` });
    return n <= limit;
  }
  eventsUnsubscribe(a: Actor, p: unknown) { return this.events.unsubscribe(a, p); }
  async alarm() {
    try { await Promise.all([this.events.alarm(), this.drainPurge()]); } finally { this.reschedule(); }
  }

  // ---- For the admin pages (the caller, /admin, has already authorized the owner) ----
  adminJobs(q: { ns?: string; status?: string; limit?: number }) {
    this.sweep();
    return this.summaries({ ns: q.ns && validType(q.ns) ? q.ns : undefined, status: q.status }, Math.min(Math.max(1, Number(q.limit) || 100), 500));
  }
  adminJob(id: string) {
    this.sweep();
    const j = this.get(String(id));
    return j ? { job: j, audit: queryAudit(this.sql, { job_id: j.id, limit: 200 }).reverse(), files: this.sql.exec('SELECT kind, name, size, confirmed, etag FROM files WHERE job_id=? ORDER BY kind, name', j.id).toArray() as unknown as { kind: string; name: string; size: number; confirmed: number; etag: string | null }[] } : null;
  }
  /** A connection test job sent by the owner. */
  adminTestJob(ns: string, assignee: string, x: FileCtx) {
    const a: Actor = { ...ADMIN, worker: null, perms: [{ type: ns, op: 'create' }] };
    return this.createJob(a, { namespace: ns, assignee, title: 'Connection test', instructions: TEST_INSTRUCTIONS }, x);
  }
  adminCancel(id: string) { this.sweep(); const j = this.get(String(id)); return j ? this.cancel(ADMIN, j) : fail(NOT_FOUND); }
  /** A new job with the same content as a finished one. Keeps the original creator, so the requester can use it as before. Not for jobs with input files, whose content is not copied. */
  async adminRetry(id: string, x: FileCtx): Promise<string> {
    this.sweep(); const j = this.get(String(id)) ?? fail(NOT_FOUND);
    if (!['done', 'failed', 'canceled'].includes(j.status)) fail('This job is not finished yet');
    if (this.sql.exec("SELECT 1 FROM files WHERE job_id=? AND kind='in' LIMIT 1", j.id).toArray().length) fail('Jobs with input files cannot be sent again');
    const n = await this.createJob({ ...ADMIN, worker: null, perms: [{ type: j.ns, op: 'create' }] }, { namespace: j.ns, assignee: j.assignee, title: j.title, instructions: j.instructions }, x);
    this.sql.exec('UPDATE jobs SET created_by=? WHERE id=?', j.created_by, n.id);
    return n.id;
  }
  /** When each grant last claimed a job (within the 14 days of history kept). */
  adminLastClaims(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const r of this.sql.exec("SELECT actor_key k, MAX(ts) t FROM audit WHERE kind='job.claim' AND actor_key IS NOT NULL GROUP BY actor_key").toArray()) out[String(r.k)] = Number(r.t);
    return out;
  }
  /** Namespaces of the jobs still on record, with the number of open jobs. */
  adminNsJobs(): Record<string, number> {
    this.sweep();
    return Object.fromEntries(this.sql.exec("SELECT ns, SUM(status IN ('uploading','queued','running')) n FROM jobs GROUP BY ns").toArray().map((r) => [String(r.ns), Number(r.n)]));
  }
  adminAudit(q: { kind?: string; limit?: number }) { return queryAudit(this.sql, q); }
  adminSubs() { return this.events.adminList(); }
}
