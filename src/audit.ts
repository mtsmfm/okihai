// History (audit log): who did what, and when. Never holds instructions or results, only references to jobs.
export type AuditKind =
  | 'job.create' | 'job.start' | 'job.claim' | 'job.submit' | 'job.cancel' | 'job.read' | 'job.expire'
  | 'job.upload' | 'admin.note' | 'denied' | 'event.subscribe' | 'event.unsubscribe' | 'event.sent' | 'event.failed';

export interface AuditRow {
  id: number; ts: number; kind: AuditKind; job_id: string | null; ns: string | null;
  actor_key: string | null; actor_name: string | null; worker: string | null; detail: string | null;
}
export const AUDIT_RETENTION_MS = 14 * 24 * 3600_000;
export const AUDIT_MAX_ROWS = 50_000;
const AUDIT_ROWS_PER_ACTOR = 10_000;
const denyCounts = new Map<string, { t: number; n: number }>(); // Record at most 20 denials a minute per actor, so a flood cannot bury the real entries

export function initAudit(sql: SqlStorage) {
  sql.exec(`CREATE TABLE IF NOT EXISTS audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, kind TEXT NOT NULL, job_id TEXT, ns TEXT,
    actor_key TEXT, actor_name TEXT, worker TEXT, detail TEXT)`);
  sql.exec('CREATE INDEX IF NOT EXISTS audit_ts ON audit(ts)');
  sql.exec('CREATE INDEX IF NOT EXISTS audit_job ON audit(job_id)');
}

export interface Who { key?: string; name?: string; worker?: string | null }

export function writeAudit(sql: SqlStorage, kind: AuditKind, who: Who | null, f: { job_id?: string; ns?: string; detail?: string } = {}) {
  if (kind === 'denied') {
    const k = who?.key ?? '-'; const now = Date.now(); const c = denyCounts.get(k);
    if (!c || now - c.t > 60_000) denyCounts.set(k, { t: now, n: 1 });
    else if (++c.n > 20) return;
  }
  sql.exec(
    'INSERT INTO audit (ts,kind,job_id,ns,actor_key,actor_name,worker,detail) VALUES (?,?,?,?,?,?,?,?)',
    Date.now(), kind, f.job_id ?? null, f.ns ?? null, who?.key ?? null, who?.name ?? null, who?.worker ?? null, f.detail?.slice(0, 300) ?? null,
  );
}

export function queryAudit(sql: SqlStorage, q: { job_id?: string; kind?: string; limit?: number }): AuditRow[] {
  const where: string[] = []; const args: unknown[] = [];
  if (q.job_id) { where.push('job_id=?'); args.push(q.job_id); }
  if (q.kind) { where.push('kind=?'); args.push(q.kind); }
  const lim = Math.min(Math.max(1, Number(q.limit) || 100), 500);
  return sql.exec(`SELECT * FROM audit ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ${lim}`, ...args).toArray() as unknown as AuditRow[];
}

export function pruneAudit(sql: SqlStorage, now = Date.now()) {
  sql.exec('DELETE FROM audit WHERE ts<?', now - AUDIT_RETENTION_MS);
  sql.exec('DELETE FROM audit WHERE id <= (SELECT COALESCE(MAX(id),0) FROM audit) - ?', AUDIT_MAX_ROWS); // cap on the number of rows
}

/** Keep one busy connection from pushing everyone else's entries out: beyond its share, its own oldest entries go. Reads the whole table, so run it rarely. */
export function pruneActors(sql: SqlStorage) {
  const who = "COALESCE(actor_key, worker, '')"; // deliveries (event.sent) have only the worker
  for (const r of sql.exec(`SELECT ${who} w, COUNT(*) c FROM audit GROUP BY w HAVING c>?`, AUDIT_ROWS_PER_ACTOR).toArray()) {
    if (r.w) sql.exec(`DELETE FROM audit WHERE id IN (SELECT id FROM audit WHERE ${who}=? ORDER BY id LIMIT ?)`, r.w, Number(r.c) - AUDIT_ROWS_PER_ACTOR);
  }
}

/** Record the same actor reading the same job in the same status once every 5 minutes, so that waiting in a loop does not fill the history. */
export function recentlyRead(sql: SqlStorage, actorKey: string, jobId: string, status: string, now = Date.now()): boolean {
  return sql.exec(`SELECT 1 FROM audit WHERE kind='job.read' AND job_id=? AND actor_key=? AND detail=? AND ts>? LIMIT 1`, jobId, actorKey, status, now - 300_000).toArray().length > 0;
}
