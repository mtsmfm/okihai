// Namespaces and permissions. A permission is "<pattern>:<operation>" (the pattern is a name, or "name/*").
export type Op = 'create' | 'read' | 'work';
export const OPS: Op[] = ['create', 'read', 'work'];

const NS_RE = /^[a-z0-9-]+(\/[a-z0-9-]+)*$/;
const TYPE_RE = /^[a-z0-9-]+(\/[a-z0-9-]+)*(\/\*)?$/;

export const validNamespace = (s: unknown): s is string => typeof s === 'string' && s.length <= 128 && NS_RE.test(s);
export const validType = (s: unknown): s is string => typeof s === 'string' && s.length <= 130 && TYPE_RE.test(s);

export function typeMatches(type: string, ns: string): boolean {
  if (type.endsWith('/*')) return ns.startsWith(type.slice(0, -1)); // "a/*" is everything below "a/"
  return type === ns;
}

/** Where two patterns overlap (the narrower one), or null. */
export function commonType(a: string, b: string): string | null {
  if (a === b) return a;
  const within = (x: string, y: string) => y.endsWith('/*') && x.startsWith(y.slice(0, -1)); // x is inside y
  return within(a, b) ? a : within(b, a) ? b : null;
}

export interface Perm { type: string; op: Op }

export function parsePerm(s: string): Perm | null {
  const i = s.lastIndexOf(':');
  if (i < 0) return null;
  const type = s.slice(0, i).trim();
  const op = s.slice(i + 1).trim() as Op;
  if (!validType(type) || !OPS.includes(op)) return null;
  return { type, op };
}

export function parsePerms(list: string[]): { perms: Perm[]; bad: string[] } {
  const perms: Perm[] = [];
  const bad: string[] = [];
  for (const raw of list) {
    const t = raw.trim();
    if (!t) continue;
    const p = parsePerm(t);
    if (p) perms.push(p); else bad.push(t);
  }
  return { perms, bad };
}

export const permString = (p: Perm) => `${p.type}:${p.op}`;
export const permScope = (p: Perm) => `ns:${permString(p)}`;

export function can(perms: Perm[], op: Op, ns: string): boolean {
  return perms.some((p) => p.op === op && typeMatches(p.type, ns));
}
export const hasOp = (perms: Perm[], op: Op) => perms.some((p) => p.op === op);

/** For filtering lists: does the pattern ("a" or "a/*") overlap what these permissions cover? */
export function nsFilter(filter: string | undefined): (ns: string) => boolean {
  if (!filter) return () => true;
  return (ns) => typeMatches(filter, ns);
}

export interface Actor { key: string; name?: string; worker: string | null; perms: Perm[] }

export interface JobRow {
  id: string; ns: string; assignee: string; title: string; instructions: string;
  status: 'uploading' | 'queued' | 'running' | 'done' | 'failed' | 'canceled';
  result_text: string | null; claimed_by: string | null; created_by: string;
  created_at: number; updated_at: number; claimed_at: number | null; alive_at?: number | null;
}

/** Visible? With read, any job in the namespace; for a worker, jobs addressed to it where it has work. */
export function canSee(a: Actor, j: Pick<JobRow, 'ns' | 'assignee'> & Partial<Pick<JobRow, 'status'>>): boolean {
  if (can(a.perms, 'read', j.ns)) return true;
  // a job in uploading stays hidden from the assignee until its inputs are uploaded
  return a.worker !== null && a.worker === j.assignee && can(a.perms, 'work', j.ns) && (j as { status?: string }).status !== 'uploading';
}
