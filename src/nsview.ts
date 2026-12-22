// The namespace table. Namespaces are not registered: they are just the names found in permissions and jobs, so collect them from there.
import type { Grant } from './grants';
import type { Ui } from './lang';
import { commonType, type Op, parsePerms } from './perm';
import { esc } from './ui';

const baseOf = (type: string) => type.replace(/\/\*$/, '');
/** Names that appear in the permissions of connections (input suggestions). */
export const nsNames = (gs: Pick<Grant, 'perms'>[]) => [...new Set(gs.flatMap((g) => parsePerms(g.perms).perms.map((p) => baseOf(p.type))))].sort();
export const NS_LIST = 'ns-names';
export const nsDatalist = (names: string[]) => `<datalist id="${NS_LIST}">${names.map((n) => `<option value="${esc(n)}"></option>`).join('')}</datalist>`;

type Who = { key: string; name: string };
type Side = { who: Who[]; partial: boolean }; // partial: some connection can do it, but only in part of what is below
interface Row { type: string; tree: boolean; ask: Side; work: Side; jobs: number | null; granted: boolean }

function side(gs: Grant[], op: Op, type: string): Side {
  const who = new Map<string, Who>(); let partial = false;
  for (const g of gs) for (const p of parsePerms(g.perms).perms) {
    if (p.op !== op) continue;
    const c = commonType(p.type, type);
    const name = op === 'work' ? g.worker : g.worker ?? g.clientName;
    if (c === type && name) who.set(name, { key: g.key, name }); else if (c) partial = true;
  }
  return { who: [...who.values()].sort((a, b) => (a.name < b.name ? -1 : 1)), partial };
}

/** One row for the name itself and one for everything below, merged if the same connections can use both. jobs counts open jobs in exactly that name. */
export function nsRows(gs: Grant[], jobs: Record<string, number>): Row[] {
  const granted = new Set(gs.flatMap((g) => parsePerms(g.perms).perms.map((p) => p.type)));
  const types = new Set([...granted, ...Object.keys(jobs)]);
  const row = (type: string): Row => ({ type, tree: false, ask: side(gs, 'create', type), work: side(gs, 'work', type), jobs: type.endsWith('/*') ? null : jobs[type] ?? 0, granted: granted.has(type) });
  const same = (a: Row, b: Row) => (['ask', 'work'] as const).every((k) => a[k].who.map((w) => w.name).join() === b[k].who.map((w) => w.name).join());
  const out: Row[] = [];
  for (const base of [...new Set([...types].map(baseOf))].sort()) {
    const exact = types.has(base) ? row(base) : null; const below = types.has(`${base}/*`) ? row(`${base}/*`) : null;
    if (exact && below && same(exact, below)) out.push({ ...exact, tree: true, granted: true, ask: below.ask, work: below.work });
    else out.push(...[exact, below].filter((r): r is Row => !!r));
  }
  return out;
}

export function nsTableHtml({ t }: Ui, gs: Grant[], jobs: Record<string, number>): string {
  const cell = (s: Side, r: Row) => s.who.map((w) => `<a href="/admin/grants/${esc(w.key)}">${esc(w.name)}</a>`).join(t('、', ', '))
    || (s.partial ? `<span class="s">${t('一部だけ', 'only partly')}</span>` : r.granted ? `<b style="color:var(--bad)">${t('なし', 'none')}</b>` : '<span class="s">—</span>');
  const rows = nsRows(gs, jobs).map((r) => `<tr data-ns="${esc(r.type)}"><td><b>${esc(baseOf(r.type))}</b>${r.tree ? ` <small>${t('とその下', 'and below')}</small>` : r.type.endsWith('/*') ? ` <small>${t('の下', '(below)')}</small>` : ''}</td><td>${cell(r.ask, r)}</td><td>${cell(r.work, r)}</td>
<td>${r.jobs === null ? '' : `<a href="/admin/jobs?ns=${encodeURIComponent(r.type)}">${r.jobs}</a>`}</td></tr>`).join('');
  return `<div class="card" style="padding:4px 12px"><table class="ns"><thead><tr>${t('<th>ネームスペース</th><th>頼む</th><th>引き受ける</th><th>未完了</th>', '<th>Namespace</th><th>Create</th><th>Work</th><th>Open jobs</th>')}</tr></thead><tbody>${rows}</tbody></table></div>`;
}
