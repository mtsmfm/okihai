// Explains permissions and edits them row by row (shared by the admin and consent pages). Works without JavaScript.
// Internally a permission is "<pattern>:<operation>", where the pattern is "team" (that name only) or "team/*" (everything below, not team itself).
// The pages show rows of namespace, scope and operation checkboxes, and turn them into that notation on save.
import type { Msg, Ui } from './lang';
import { NS_LIST } from './nsview';
import { type Op, OPS, parsePerms, validNamespace } from './perm';

const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export const OP_INFO: Record<Op, { label: Msg; does: Msg; tools: Msg; event: Msg | null }> = {
  create: { label: ['頼む', 'Create'], does: ['ジョブを出す・キャンセルする', 'Create and cancel jobs'], tools: ['create_job, start_job, cancel_job', 'create_job, start_job, cancel_job'], event: null },
  read: { label: ['見る', 'Read'], does: ['ジョブと結果を見る（だれのジョブでも）', 'See jobs and results, whoever created them'], tools: ['get_job, list_jobs', 'get_job, list_jobs'], event: ['job.finished（ジョブが終わった・失敗した）', 'job.finished (a job finished or failed)'] },
  work: { label: ['引き受ける', 'Work'], does: ['自分（ワーカー名）宛てのジョブを見て、引き受け、結果を返す', 'See jobs addressed to its worker name, claim them and return results'], tools: ['get_job・list_jobs（自分宛てだけ）, claim_job, heartbeat_job, create_output_upload, submit_result', 'get_job and list_jobs (its own jobs only), claim_job, heartbeat_job, create_output_upload, submit_result'], event: ['job.queued（自分宛てのジョブが来た）', 'job.queued (a job arrived for it)'] },
};

type Scope = 'tree' | 'exact' | 'below';
const SCOPE_LABEL: Record<Scope, Msg> = { tree: ['この名前と、その下すべて', 'This name and everything below'], exact: ['この名前だけ', 'This name only'], below: ['その下だけ（この名前自身は含まない）', 'Only below it (not the name itself)'] };

/** "How permissions work" (folded). */
export function permHelpHtml(u: Ui, open = false): string {
  const { t } = u;
  const rows = OPS.map((op) => `<tr><td><b>${t(...OP_INFO[op].label)}</b> <code>${op}</code></td><td>${esc(t(...OP_INFO[op].does))}<br><small>tool: ${esc(t(...OP_INFO[op].tools))}</small>${OP_INFO[op].event ? `<br><small>${t('イベント', 'event')}: ${esc(t(...OP_INFO[op].event!))}</small>` : ''}</td></tr>`).join('');
  return `<details class="more"${open ? ' open' : ''}><summary>${t('権限のしくみ', 'How permissions work')}</summary><div class="card">
<p style="margin-top:0">${t('権限は「<b>どのネームスペースで</b>」×「<b>何をしてよいか</b>」の組です。ネームスペースはジョブの置き場の名前で、<code>team</code>、<code>team/research</code> のように <code>/</code> で階層にできます。権限のない置き場のジョブは、見えません。', 'A permission is <b>which namespace</b> × <b>what is allowed</b>. A namespace is the name of a place for jobs, nested with <code>/</code>: <code>team</code>, <code>team/research</code>. Jobs in places without permission are invisible.')}</p>
<table>${rows}</table>
<p>${t('範囲', 'Scope')}: <b>${t(...SCOPE_LABEL.tree)}</b>${t('（ふつうはこれ）、', ' (the usual choice), ')}<b>${t(...SCOPE_LABEL.exact)}</b>${t('、', ', ')}<b>${t(...SCOPE_LABEL.below)}</b></p>
<p style="margin-bottom:0">${t('「引き受ける」には、接続の名前（<b>ワーカー名</b>）が要ります。持ち主が付ける名前で、頼む側はこれを宛先にジョブを出します。クライアントの名乗り（接続名）は自己申告で重なることもあるので、宛先には使いません。', '“Work” needs a name for the connection (the <b>worker name</b>). You choose it, and jobs are addressed to it. The name a client reports for itself is unverified and can clash, so it is not used as an address.')}</p>
<p class="s" style="margin-bottom:0">${t('内部の表記: <code>example:create</code>（その名前だけ）、<code>example/*:create</code>（その下だけ）。トークンの scope には <code>ns:example:create</code> の形で載ります。', 'Internal notation: <code>example:create</code> (that name only), <code>example/*:create</code> (only below it). Token scopes look like <code>ns:example:create</code>.')}</p></div></details>`;
}

/** The role label for a set of permissions (for lists). */
export function roleOf(perms: string[]): 'requester' | 'worker' | 'both' | 'custom' | 'none' {
  const ops = new Set(parsePerms(perms).perms.map((p) => p.op));
  if (!ops.size) return 'none';
  const ask = ops.has('create') || ops.has('read'); const work = ops.has('work');
  if (ask && work) return 'both';
  if (work) return 'worker';
  return ops.has('create') ? 'requester' : 'custom';
}

/** Groups permissions into rows for the page (namespace, scope, operations). */
function toRows(perms: string[]): { ns: string; scope: Scope; ops: Set<Op> }[] {
  const byType = new Map<string, Set<Op>>();
  for (const p of parsePerms(perms).perms) {
    if (!byType.has(p.type)) byType.set(p.type, new Set());
    byType.get(p.type)!.add(p.op);
  }
  const rows: { ns: string; scope: Scope; ops: Set<Op> }[] = [];
  const done = new Set<string>();
  for (const type of byType.keys()) {
    const base = type.endsWith('/*') ? type.slice(0, -2) : type;
    if (done.has(base)) continue;
    done.add(base);
    const exact = byType.get(base); const below = byType.get(base + '/*');
    const same = exact && below && exact.size === below.size && [...exact].every((o) => below.has(o));
    if (same) rows.push({ ns: base, scope: 'tree', ops: exact! });
    else {
      if (exact) rows.push({ ns: base, scope: 'exact', ops: exact });
      if (below) rows.push({ ns: base, scope: 'below', ops: below });
    }
  }
  return rows;
}

/** Human-readable summary, e.g. "team and everything below: Create, Read". */
export function permSummary({ t }: Ui, perms: string[]): string {
  const rows = toRows(perms);
  if (!rows.length) return t('（権限なし）', '(no permissions)');
  const where = (r: { ns: string; scope: Scope }) => r.scope === 'tree' ? t(`${r.ns} とその下すべて`, `${r.ns} and everything below`) : r.scope === 'exact' ? t(`${r.ns} だけ`, `${r.ns} only`) : t(`${r.ns} の下だけ`, `only below ${r.ns}`);
  return rows.map((r) => `<b>${esc(where(r))}</b>: ${OPS.filter((o) => r.ops.has(o)).map((o) => t(...OP_INFO[o].label)).join(t('・', ', '))}`).join(t('、', '; '));
}

export const MAX_ROWS = 20;

/** The editor: a row per current permission plus empty ones. One row = namespace, scope and operation checkboxes. */
export function permRowsHtml({ t }: Ui, perms: string[], blank = 1): string {
  const rows = toRows(perms);
  const all = [...rows, ...Array.from({ length: blank }, () => ({ ns: '', scope: 'tree' as Scope, ops: new Set<Op>() }))].slice(0, MAX_ROWS);
  const line = (r: (typeof all)[number], i: number) => `<div class="prow">
<input name="row_ns_${i}" value="${esc(r.ns)}" list="${NS_LIST}" placeholder="${r.ns || i < rows.length ? '' : t('足すときは名前を入力（例: team）', 'Type a name to add (e.g. team)')}" pattern="[a-z0-9\\-]+(/[a-z0-9\\-]+)*" ${t('aria-label="ネームスペース"', 'aria-label="Namespace"')}>
<select name="row_scope_${i}" ${t('aria-label="範囲"', 'aria-label="Scope"')}>${(Object.keys(SCOPE_LABEL) as Scope[]).map((s) => `<option value="${s}"${r.scope === s ? ' selected' : ''}>${esc(t(...SCOPE_LABEL[s]))}</option>`).join('')}</select>
<span class="ops">${OPS.map((op) => `<label title="${esc(t(...OP_INFO[op].does))}"><input type="checkbox" name="row_op_${i}" value="${op}"${r.ops.has(op) ? ' checked' : ''}>${t(...OP_INFO[op].label)}</label>`).join('')}</span>
</div>`;
  return `${all.map(line).join('')}<p class="help" style="margin:4px 0 10px">${t('チェックをすべて外すと、その行は消えます。', 'A row with nothing checked is removed.')}</p>`;
}

/** Builds the permissions from the rows of the form. null if there are no rows (the old form with a perms textarea). */
export function permsFromRows(form: FormData): { lines: string[]; bad: string[] } | null {
  if (![...form.keys()].some((k) => k.startsWith('row_ns_'))) return null;
  const lines: string[] = []; const bad: string[] = [];
  for (let i = 0; i < MAX_ROWS; i++) {
    const ns = String(form.get(`row_ns_${i}`) ?? '').trim();
    const ops = form.getAll(`row_op_${i}`).map(String).filter((o): o is Op => (OPS as string[]).includes(o));
    if (!ns || !ops.length) continue; // skip rows that are empty or have nothing checked
    if (!validNamespace(ns)) { bad.push(ns); continue; }
    const scope = String(form.get(`row_scope_${i}`) ?? 'tree') as Scope;
    const types = scope === 'exact' ? [ns] : scope === 'below' ? [`${ns}/*`] : [ns, `${ns}/*`];
    for (const op of ops) for (const t of types) if (!lines.includes(`${t}:${op}`)) lines.push(`${t}:${op}`);
  }
  return { lines, bad };
}
