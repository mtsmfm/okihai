import { type Perm, can, commonType, parsePerms, permString } from './perm';

export interface Grant {
  key: string;
  clientName: string;
  clientHost?: string;   // host of the redirect URI at consent time
  clientDomain?: string; // verified CIMD domain, if any
  worker: string | null;
  perms: string[]; // "pattern:operation"
  userId: string;
  createdAt: number;
}

// Grants live in the Durable Object, not in KV: reads there are never stale, so a revocation takes effect at once and
// cannot be undone by writing back an old copy, and listing them does not use up KV's daily quota.
// A grant expires after 95 days without use (a little longer than the 90 days of a refresh token), so that forgotten ones do not pile up.
const GRANT_TTL_MS = 95 * 24 * 3600_000;
const TOUCH_MS = 5 * 60_000; // how precise "last used" is

export function initGrants(sql: SqlStorage) {
  sql.exec('CREATE TABLE IF NOT EXISTS grants (key TEXT PRIMARY KEY, data TEXT NOT NULL, created_at INTEGER NOT NULL, used_at INTEGER)');
  sql.exec('CREATE TABLE IF NOT EXISTS meta (name TEXT PRIMARY KEY, value TEXT NOT NULL)'); // also used by events.ts
}
export function getGrant(sql: SqlStorage, key: string): Grant | null {
  const r = sql.exec('SELECT data FROM grants WHERE key=?', key).toArray()[0];
  return r ? JSON.parse(String(r.data)) as Grant : null;
}
export function putGrant(sql: SqlStorage, g: Grant) {
  sql.exec('INSERT INTO grants (key,data,created_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data', g.key, JSON.stringify(g), g.createdAt);
}
export function touchGrant(sql: SqlStorage, key: string, now = Date.now()) {
  sql.exec('UPDATE grants SET used_at=? WHERE key=? AND (used_at IS NULL OR used_at<?)', now, key, now - TOUCH_MS);
}
/** Newest first, with when each was last used. */
export function listGrants(sql: SqlStorage): (Grant & { usedAt: number | null })[] {
  return sql.exec('SELECT data, used_at FROM grants ORDER BY created_at DESC').toArray().map((r) => ({ ...JSON.parse(String(r.data)) as Grant, usedAt: r.used_at === null ? null : Number(r.used_at) }));
}
export const expiredGrants = (sql: SqlStorage, now = Date.now()) =>
  sql.exec('SELECT key FROM grants WHERE COALESCE(used_at, created_at)<?', now - GRANT_TTL_MS).toArray().map((r) => String(r.key));

/** Worker names with work in the namespace (no duplicates). */
export function workersFor(gs: Grant[], ns: string): string[] {
  return [...new Set(gs.filter((g) => g.worker && can(parsePerms(g.perms).perms, 'work', ns)).map((g) => g.worker!))].sort();
}
/** Who can be asked with these permissions, and in which namespaces: only where create and work overlap (workers that cannot be asked are not revealed). */
export function reachableWorkers(gs: Grant[], perms: Perm[]): { assignee: string; namespaces: string[] }[] {
  const create = perms.filter((p) => p.op === 'create'); const out = new Map<string, Set<string>>();
  for (const g of gs) for (const w of g.worker ? parsePerms(g.perms).perms : []) for (const c of create) {
    const t = w.op === 'work' ? commonType(c.type, w.type) : null;
    if (t) out.set(g.worker!, (out.get(g.worker!) ?? new Set()).add(t));
  }
  return [...out].sort(([a], [b]) => (a < b ? -1 : 1)).map(([assignee, ns]) => ({ assignee, namespaces: [...ns].sort() }));
}
/** Same client: same name, and the same domain for CIMD or the same redirect host otherwise. The name alone is self-reported, so it is not enough. */
export const sameClient = (g: Grant, c: { name: string; host: string; domain?: string }) =>
  g.clientName === c.name && (c.domain ? g.clientDomain === c.domain : !g.clientDomain && g.clientHost === c.host);

export const grantPerms = (g: Grant): Perm[] => parsePerms(g.perms).perms;
export const normalizePerms = (perms: Perm[]) => [...new Set(perms.map(permString))];
