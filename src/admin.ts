// Admin pages (/admin), behind the owner's GitHub login: jobs, history, connections (grants) and subscriptions; change or revoke what a connection may do.
import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider';
import { LANG_JS_CSP, langSwitch, type Msg, type Ui, uiOf } from './lang';
import { workersFor } from './grants';
import { clientsHtml, CONNECT_CSS, copyJs, guideHtml } from './connect';
import { revokeGrantFully } from './revoke';
import { permHelpHtml, permRowsHtml, permSummary, permsFromRows, roleOf } from './permui';
import { ago, kindLabel, KIND, mediaOf, PREVIEW_MAX, shell, STATUS, statusBadge, when } from './ui';
import { nsDatalist, nsNames, nsTableHtml } from './nsview';
import { objectKey, validFileName } from './files';
import type { Env } from './mcp';
import { devAuth, ownerId, publicBase, whyDenied } from './origin';
import { can, parsePerms, validNamespace } from './perm';
import { LOGO } from './icon';
import { type Board, TEST_CREATOR } from './board';
import { sessionSecret, setupDone } from './secrets';

type E = Env & { OAUTH_PROVIDER: OAuthHelpers };
const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const enc = new TextEncoder();
const SESSION_MS = 12 * 3600_000;

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
async function hmac(secret: string, msg: string) {
  const k = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', k, enc.encode(msg)));
}
const eq = (a: string, b: string) => { if (a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0; };

/** Key that signs the session: ADMIN_SESSION_SECRET if set, else derived from the GitHub client secret. Placeholder values are never used. Local tests use a fixed key.
 *  The owner's ID is part of it, so changing the owner ends the old owner's sessions. */
function key(env: E, req: Request): string | null {
  const s = sessionSecret(env);
  if (s) return `okihai-admin:${ownerId(env)}:${s}`;
  return devAuth(env, req) ? 'okihai-admin:dev' : null;
}
const cookieName = (req: Request, base: string) => (base.startsWith('https:') ? '__Host-okihai-admin' : 'okihai-admin');
const stateName = (base: string) => (base.startsWith('https:') ? '__Host-okihai-admin-state' : 'okihai-admin-state');
const readCookie = (req: Request, name: string) => req.headers.get('cookie')?.split(/;\s*/).map((c) => c.split('=')).find(([k]) => k === name)?.[1];
const setCookie = (name: string, value: string, base: string, maxAge: number) =>
  `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${base.startsWith('https:') ? '; Secure' : ''}`;

async function makeSession(k: string) {
  const exp = Date.now() + SESSION_MS; const nonce = crypto.randomUUID();
  return `${exp}.${nonce}.${await hmac(k, `${exp}.${nonce}`)}`;
}
async function session(env: E, req: Request, base: string): Promise<{ csrf: string } | null> {
  const k = key(env, req); const v = readCookie(req, cookieName(req, base));
  if (!k || !v) return null;
  const [exp, nonce, sig] = v.split('.');
  if (!exp || !nonce || !sig || Number(exp) < Date.now() || !eq(sig, await hmac(k, `${exp}.${nonce}`))) return null;
  return { csrf: (await hmac(k, 'csrf:' + v)).slice(0, 32) };
}

/** Is the owner logged in? (The consent page uses this to decide whether to show past settings.) */
export const isOwnerSession = async (env: E, req: Request, base: string) => !!(await session(env, req, base));

const CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; media-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
const TABS: [string, Msg][] = [['/admin/jobs', ['ジョブ', 'Jobs']], ['/admin/grants', ['接続', 'Connections']], ['/admin/activity', ['履歴', 'History']]];
/** An admin page. With csrf the owner is logged in (the top bar shows tabs, language and log out). With noH1, title is only used in <title>. */
function page(u: Ui, title: string, body: string, csrf?: string, status = 200, headers: Record<string, string> = {}, o: { here?: string; noH1?: boolean; copy?: boolean } = {}) {
  // Only two scripts may run: the language menu (allowed by hash) and, on pages with copy buttons, that one script (by nonce)
  const nonce = o.copy ? btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16)))) : '';
  const csp = `${CSP}; script-src ${LANG_JS_CSP}${nonce ? ` 'nonce-${nonce}'` : ''}`;
  const top = csrf ? `<header class="top"><div><a class="brand" href="/admin">${LOGO}okihai</a><nav class="tabs">${TABS.map(([h, l]) => `<a href="${h}"${o.here === h ? ' class="on"' : ''}>${u.t(...l)}</a>`).join('')}</nav>
${langSwitch(u)}<form class="logout" method="post" action="/admin/logout"><input type="hidden" name="csrf" value="${csrf}"><button class="ghost sm">${u.t('ログアウト', 'Log out')}</button></form></div></header>` : '';
  return new Response(shell(u, { title, top, body: `${o.noH1 ? '' : `<h1>${esc(title)}</h1>`}${body}${nonce ? `<script nonce="${nonce}">${copyJs(u)}</script>` : ''}`, head: nonce ? `<style>${CONNECT_CSS}</style>` : '' }), { status, headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': csp, 'cache-control': 'no-store', 'referrer-policy': 'same-origin', 'x-content-type-options': 'nosniff', ...headers } }); // with no-referrer, browsers send Origin: null even on same-origin form POSTs
}
const bytes = (n: number) => (n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : n < 1024 ** 3 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${(n / 1024 ** 3).toFixed(2)} GB`);
/** A file: name (link), size and a save button. Small media and text are shown in place. */
async function fileCard(u: Ui, env: E, j: { id: string; ns: string }, f: { kind: string; name: string; size: number; confirmed: number; etag: string | null }) {
  const href = `/admin/jobs/${esc(j.id)}/files/${f.kind}/${encodeURIComponent(f.name)}`;
  const m = mediaOf(f.name); const size = Number(f.size);
  const changed = !!f.confirmed && !!f.etag && !!env.BUCKET && (await env.BUCKET.head(objectKey(j.ns, j.id, f.kind as 'in' | 'out', f.name)))?.etag !== f.etag; // replaced or gone since it was checked
  const ok = f.confirmed && !!env.BUCKET && !changed;
  let pv = '';
  if (ok && m && size <= PREVIEW_MAX[m.kind]) {
    if (m.kind === 'image') pv = `<a href="${href}"><img src="${href}" alt="${esc(f.name)}" loading="lazy"></a>`;
    else if (m.kind === 'video') pv = `<video src="${href}" controls preload="metadata"></video>`;
    else if (m.kind === 'audio') pv = `<audio src="${href}" controls preload="metadata"></audio>`;
    else if (m.kind === 'text') {
      const o = await env.BUCKET!.get(objectKey(j.ns, j.id, f.kind as 'in' | 'out', f.name));
      if (o) pv = `<pre>${esc(await o.text())}</pre>`;
    }
  }
  return `<div class="file"><div class="it"><div class="main"><div class="t">${ok ? `<a href="${href}">${esc(f.name)}</a>` : esc(f.name)}</div>
<div class="m"><span>${bytes(size)}</span></div></div>
${ok ? `<a class="btn sm" href="${href}?download=1">${u.t('保存', 'Save')}</a>` : changed ? `<span class="badge b-bad">${u.t('確認後に変わったか、消えています', 'Changed or removed after it was checked')}</span>` : f.confirmed ? '' : `<span class="badge b-warn">${u.t('アップロード待ち', 'Uploading')}</span>`}</div>${pv ? `<div class="pv">${pv}</div>` : ''}</div>`;
}
const back = (u: Ui, href: string, label?: string) => `<p><a class="btn" href="${href}">← ${label ?? u.t('戻る', 'Back')}</a></p>`;
const ROLE_LABEL: Record<ReturnType<typeof roleOf>, Msg> = { requester: ['頼む側', 'Requester'], worker: ['引き受ける側', 'Worker'], both: ['頼む・引き受ける', 'Requester and worker'], custom: ['その他', 'Custom'], none: ['権限なし', 'No permissions'] };

/** After the login, only a consent page (/authorize) can ask to be returned to. Kept in a cookie, so within the size browsers accept. */
const backTo = (v: string | null | undefined) => (v && /^\/authorize\?/.test(v) && encodeURIComponent(v).length < 3500 ? v : '/admin');

/** Start of the GitHub login. state is tied to a cookie. */
export async function adminLogin(env: E, req: Request, base: string, githubAuthorizeUrl: (state: string, challenge: string) => string): Promise<Response> {
  const u = uiOf(req); const { t } = u; const k = key(env, req);
  if (!k || !(setupDone(env) || devAuth(env, req))) return page(u, t('セットアップの途中です', 'Setup is not finished'), `<p><a class="btn pri" href="/">${t('セットアップを続ける', 'Continue the setup')}</a></p>`, undefined, 503);
  const back = backTo(new URL(req.url).searchParams.get('back'));
  if (devAuth(env, req)) { // local tests
    return new Response(null, { status: 302, headers: { location: back, 'set-cookie': setCookie(cookieName(req, base), await makeSession(k), base, SESSION_MS / 1000) } });
  }
  const state = 'admin.' + crypto.randomUUID(); const verifier = crypto.randomUUID() + crypto.randomUUID();
  const d = await crypto.subtle.digest('SHA-256', enc.encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(d))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return new Response(null, { status: 302, headers: { location: githubAuthorizeUrl(state, challenge), 'set-cookie': setCookie(stateName(base), `${state}:${verifier}:${encodeURIComponent(back)}`, base, 600) } });
}

/** The admin side of /callback: opens a session if state matches the cookie and the GitHub user is the owner. */
export async function adminCallback(env: E, req: Request, base: string, userIdOf: (code: string, verifier: string) => Promise<string | null>): Promise<Response> {
  const u = uiOf(req); const { t } = u; const url = new URL(req.url); const k = key(env, req);
  const [st, verifier, ret] = (readCookie(req, stateName(base)) ?? '').split(':');
  const clear = setCookie(stateName(base), '', base, 0);
  const code = url.searchParams.get('code');
  if (!k || !st || !verifier || st !== url.searchParams.get('state') || !code) return page(u, t('ログインできません', 'Cannot sign in'), `<p>${t('やり直してください。', 'Please try again.')}</p>`, undefined, 400, { 'set-cookie': clear });
  const uid = await userIdOf(code, verifier);
  if (!uid || uid !== ownerId(env)) return page(u, t('ログインできません', 'Cannot sign in'), `<p>${esc(whyDenied(u, env, uid))}</p>`, undefined, 403, { 'set-cookie': clear });
  let back = '/admin'; try { back = backTo(decodeURIComponent(ret ?? '')); } catch { /* to the admin page */ }
  const h = new Headers({ location: back });
  h.append('set-cookie', clear); h.append('set-cookie', setCookie(cookieName(req, base), await makeSession(k), base, SESSION_MS / 1000));
  return new Response(null, { status: 302, headers: h });
}

/** Gets a worker connection going: paste the guide, then send a test job. Once it has claimed a job, the guide is folded.
 *  The test goes to the first namespace with work (<name>/test if it only covers names below). */
function workerSetup(u: Ui, g: { key: string; clientName: string; worker: string | null; perms: string[] }, lastClaim: number | undefined, now: number, csrf: string, mcp: string): string {
  const work = parsePerms(g.perms).perms.filter((p) => p.op === 'work');
  if (!g.worker || !work.length) return '';
  const testNs = work.find((p) => !p.type.endsWith('/*'))?.type ?? `${work[0].type.slice(0, -2)}/test`;
  const { t } = u; const guide = guideHtml(u, mcp, g.worker, work.map((p) => p.type).join(t('、', ', ')), g.clientName);
  const test = `<form method="post" action="/admin/grants/${esc(g.key)}/test" class="bar" style="margin:0"><input type="hidden" name="csrf" value="${csrf}">
<input name="ns" value="${esc(testNs)}" aria-label="${t('ネームスペース', 'Namespace')}" style="width:10rem"><button class="sm${lastClaim ? '' : ' pri'}">${t('テストのジョブを送る', 'Send a test job')}</button></form>`;
  if (lastClaim) return `<div class="card"><div class="bar" style="margin:0"><span><b style="color:var(--acc)">${t('✓ つながっています', '✓ Connected')}</b> <span class="s">${t('最後に引き受けた: ', 'Last claimed a job: ')}${ago(u, lastClaim, now)}</span></span><span class="spacer"></span>${test}</div>
<details class="more" style="margin-top:12px"><summary>${t('ワーカーに貼る案内', 'Guide to paste into the worker')}</summary>${guide}</details></div>`;
  return `<div class="card"><b>${t(`1. ${esc(g.clientName)} に案内を貼る`, `1. Paste the guide into ${esc(g.clientName)}`)}</b><p class="help">${t('つないだだけでは、ジョブに気づきません。', 'Connecting alone does not make it notice jobs.')}</p>${guide}</div>
<div class="card"><b>${t('2. 確かめる', '2. Check it')}</b><p class="help" style="margin-bottom:8px">${t('引き受けて「完了」になれば、つながっています。', 'It is connected when the job is claimed and becomes “Done”.')}</p>${test}</div>`;
}

/** Webhook subscriptions (push and poll leave nothing on the server, so they are not listed). */
const subsHtml = (u: Ui, rows: Awaited<ReturnType<Board['adminSubs']>>, now: number) => `<ul class="list">${rows.map((r) => `<li><div class="it"><div class="main"><div class="t">${esc(r.name)}${r.args && r.args !== '{}' ? ` <code>${esc(r.args)}</code>` : ''}</div>
<div class="m"><span>${esc(r.worker || u.t('（ワーカー名なし）', '(no worker name)'))}</span><span>→ ${esc(new URL(r.url).host)}</span><span>${u.t('期限', 'Expires')} ${when(u, r.expires_at, now)}</span><span>${u.t('最後の配信', 'Last delivery')} ${r.last_delivery_at ? ago(u, r.last_delivery_at, now) : '—'}</span><code>${esc(r.id)}</code></div>
${r.last_error ? `<div class="m" style="color:var(--bad)">${esc(r.last_error)}</div>` : ''}</div><div class="r">${r.active ? `<span class="badge b-ok">${u.t('有効', 'Active')}</span>` : `<span class="badge b-bad">${u.t('停止', 'Stopped')}</span>`}</div></div></li>`).join('')}</ul>`;

export async function adminFetch(req: Request, env: E): Promise<Response> {
  const u = uiOf(req); const { t } = u; const url = new URL(req.url); const base = publicBase(env, req); const path = url.pathname.replace(/\/+$/, '') || '/admin';
  const s = await session(env, req, base);
  if (!s) return new Response(null, { status: 302, headers: { location: '/admin/login' } });
  const board = env.BOARD.get(env.BOARD.idFromName('main'));

  if (req.method === 'POST') {
    // Only same-origin requests with the CSRF token
    const origin = req.headers.get('origin');
    let form: FormData;
    try { form = await req.formData(); } catch { return page(u, t('拒否', 'Denied'), `<p>${t('不正な要求です。', 'Invalid request.')}</p>`, s.csrf, 400); }
    // When Origin is null (e.g. a form opened from a no-referrer page), use the browser's Sec-Fetch-Site to tell if it is same-origin
    const sameOrigin = !origin || origin === new URL(base).origin || (origin === 'null' && req.headers.get('sec-fetch-site') === 'same-origin');
    if (!sameOrigin || !eq(String(form.get('csrf') ?? ''), s.csrf)) return page(u, t('拒否', 'Denied'), `<p>${t('不正な要求です。', 'Invalid request.')}</p>`, s.csrf, 403);
    if (path === '/admin/logout') return new Response(null, { status: 302, headers: { location: '/admin/login', 'set-cookie': setCookie(cookieName(req, base), '', base, 0) } });
    const jp = path.match(/^\/admin\/jobs\/([0-9a-f-]{36})\/(cancel|retry)$/);
    if (jp) {
      let to = jp[1];
      try {
        if (jp[2] === 'cancel') await board.adminCancel(to);
        else {
          const j = (await board.adminJob(to))?.job;
          if (j && !workersFor(await board.grantsList(), j.ns).includes(j.assignee)) return page(u, t('頼み直せません', 'Cannot send again'), `<p class="err">${t(`${esc(j.assignee)} は、いま ${esc(j.ns)} で引き受けられません。`, `${esc(j.assignee)} cannot take jobs in ${esc(j.ns)} right now.`)}</p>${back(u, `/admin/jobs/${esc(to)}`)}`, s.csrf, 400, {}, { here: '/admin/jobs' });
          to = await board.adminRetry(to, { base, dev: devAuth(env, req) });
        }
      } catch (e) {
        return page(u, t('できませんでした', 'That did not work'), `<p class="err">${esc(String((e as Error)?.message ?? e).replace(/^.*\[tool\] /, ''))}</p>${back(u, `/admin/jobs/${esc(jp[1])}`)}`, s.csrf, 400, {}, { here: '/admin/jobs' });
      }
      return new Response(null, { status: 302, headers: { location: `/admin/jobs/${to}` } });
    }
    const m = path.match(/^\/admin\/grants\/([0-9a-f-]{36})\/(update|revoke|test)$/);
    if (!m) return page(u, t('見つかりません', 'Not found'), '', s.csrf, 404);
    const [, gk, action] = m; const g = await board.grantGet(gk);
    if (!g) return page(u, t('見つかりません', 'Not found'), `<p>${t('その許可はありません。', 'No such connection.')}</p>`, s.csrf, 404);
    if (action === 'test') {
      const ns = String(form.get('ns') ?? '').trim();
      if (!g.worker || !validNamespace(ns) || !can(parsePerms(g.perms).perms, 'work', ns)) return page(u, t('送れません', 'Cannot send'), `<p class="err">${t(`この接続は ${esc(ns)} で引き受けられません。`, `This connection cannot take jobs in ${esc(ns)}.`)}</p>${back(u, `/admin/grants/${esc(gk)}`)}`, s.csrf, 400);
      try {
        const j = await board.adminTestJob(ns, g.worker, { base, dev: devAuth(env, req) });
        return new Response(null, { status: 302, headers: { location: `/admin/jobs/${j.id}` } });
      } catch (e) {
        return page(u, t('送れません', 'Cannot send'), `<p class="err">${esc(String((e as Error)?.message ?? e).replace(/^.*\[tool\] /, ''))}</p>${back(u, `/admin/grants/${esc(gk)}`)}`, s.csrf, 400);
      }
    }
    if (action === 'revoke') {
      await revokeGrantFully(env, g);
    } else {
      const worker = String(form.get('worker') ?? '').trim();
      const rows = permsFromRows(form); // The row editor (or the old one-per-line form)
      const parsed = parsePerms(rows ? rows.lines : String(form.get('perms') ?? '').split('\n'));
      const perms = parsed.perms; const bad = [...(rows?.bad ?? []), ...parsed.bad];
      if (worker && !/^[a-z0-9-]+$/.test(worker)) return page(u, t('入力が正しくありません', 'Invalid input'), `<p class="err">${t('ワーカー名は半角の小文字・数字・ハイフンです。', 'A worker name uses lowercase letters, digits and hyphens.')}</p>${back(u, `/admin/grants/${esc(gk)}`)}`, s.csrf, 400);
      if (bad.length) return page(u, t('入力が正しくありません', 'Invalid input'), `<p class="err">${t('ネームスペースか権限が正しくありません: ', 'Invalid namespace or permission: ')}${esc(bad.join(', '))}</p><p class="s">${t('ネームスペースは半角の小文字・数字・ハイフンを / でつないだ名前です（例: team、team/research）。', 'A namespace is made of lowercase letters, digits and hyphens, joined with / (e.g. team, team/research).')}</p>${back(u, `/admin/grants/${esc(gk)}`)}`, s.csrf, 400);
      if (!perms.length) return page(u, t('入力が正しくありません', 'Invalid input'), `<p class="err">${t('権限が 1 つもありません。ネームスペースを書いて、操作に 1 つ以上チェックを入れてください（接続ごとなくすなら「取り消す」）。', 'There are no permissions. Enter a namespace and check at least one operation. To remove the connection itself, use “Revoke”.')}</p>${back(u, `/admin/grants/${esc(gk)}`)}`, s.csrf, 400);
      if (perms.some((p) => p.op === 'work') && !worker) return page(u, t('入力が正しくありません', 'Invalid input'), `<p class="err">${t('「引き受ける」には ワーカー名が要ります。', '“Work” needs a worker name.')}</p>${back(u, `/admin/grants/${esc(gk)}`)}`, s.csrf, 400);
      await board.grantUpdate(gk, worker || null, perms.map((p) => `${p.type}:${p.op}`));
      return new Response(null, { status: 302, headers: { location: `/admin/grants/${gk}?saved=1` } });
    }
    return new Response(null, { status: 302, headers: { location: '/admin/grants?revoked=1' } });
  }
  if (req.method !== 'GET') return new Response('Method Not Allowed', { status: 405 });

  // Nothing connected yet: start with connecting
  if (path === '/admin') return new Response(null, { status: 302, headers: { location: (await board.grantsList()).length ? '/admin/jobs' : '/admin/connect' } });
  if (path === '/admin/connect') {
    return page(u, t('接続を追加', 'Add a connection'), `<p>${t('使うクライアントを選び、同意画面で役割（頼む・引き受ける）を選びます。', 'Choose your client, then choose its role (requester or worker) on the consent page.')}</p>${clientsHtml(u, `${base}/mcp`)}
<p style="margin-top:16px">${t('終わったら → ', 'When done → ')}<a class="btn" href="/admin/grants">${t('接続の一覧', 'All connections')}</a></p>`, s.csrf, 200, {}, { here: '/admin/grants', copy: true });
  }

  const now = Date.now();
  // Confirm before revoking (a separate page, because the CSP blocks scripts)
  const cm = path.match(/^\/admin\/grants\/([0-9a-f-]{36})\/revoke$/);
  if (cm) {
    const g = await board.grantGet(cm[1]);
    if (!g) return page(u, t('見つかりません', 'Not found'), back(u, '/admin/grants'), s.csrf, 404, {}, { here: '/admin/grants' });
    return page(u, t('接続を取り消す', 'Revoke the connection'), `<div class="card"><p style="margin-top:0"><b>${esc(g.worker ?? g.clientName)}</b>${g.worker ? ` <span class="s">${t('クライアント: ', 'Client: ')}${esc(g.clientName)}</span>` : ''}</p>
<p>${t('この接続のトークンは使えなくなり、購読も消えます。もう一度使うには、つなぎ直しが要ります。', 'Its tokens stop working and its subscriptions are removed. To use it again, you have to reconnect.')}</p>
<form method="post" action="/admin/grants/${esc(g.key)}/revoke" class="actions"><input type="hidden" name="csrf" value="${s.csrf}"><button class="danger">${t('取り消す', 'Revoke')}</button> <a class="btn ghost" href="/admin/grants/${esc(g.key)}">${t('やめる', 'Keep it')}</a></form></div>`, s.csrf, 200, {}, { here: '/admin/grants' });
  }

  if (path === '/admin/jobs') {
    const ns = url.searchParams.get('ns') ?? ''; const status = url.searchParams.get('status') ?? '';
    const rows = await board.adminJobs({ ns: ns || undefined, status: status || undefined });
    const q = (st: string) => `/admin/jobs?${new URLSearchParams({ ...(ns ? { ns } : {}), ...(st ? { status: st } : {}) })}`;
    const chips = [['', t('すべて', 'All')], ...Object.entries(STATUS).map(([k, v]) => [k, t(...v.label)])].map(([k, l]) => `<a href="${esc(q(k))}"${k === status ? ' class="on"' : ''}>${esc(l)}</a>`).join('');
    return page(u, t('ジョブ', 'Jobs'), `<div class="bar"><nav class="chips">${chips}</nav><span class="spacer"></span>
<form class="bar" style="margin:0">${status ? `<input type="hidden" name="status" value="${esc(status)}">` : ''}<input name="ns" placeholder="${t('ネームスペース（例: team/*）', 'Namespace (e.g. team/*)')}" value="${esc(ns)}" aria-label="${t('ネームスペースで絞る', 'Filter by namespace')}" style="width:14rem"><button class="sm">${t('絞る', 'Filter')}</button>${ns ? ` <a class="btn ghost sm" href="${esc(q(status).replace(/ns=[^&]*&?/, ''))}">${t('解除', 'Clear')}</a>` : ''}</form></div>
<ul class="list">${rows.map((j) => `<li><a class="it" href="/admin/jobs/${esc(j.id)}"><div class="main"><div class="t">${esc(j.title)}</div>
<div class="m"><span>${esc(j.ns)}</span><span>→ ${esc(j.assignee)}</span></div></div><div class="r">${statusBadge(u, j.status)}<span class="s">${when(u, j.created_at, now)}</span></div></a></li>`).join('') || `<li class="empty">${ns || status ? t('あてはまるジョブはありません', 'No matching jobs') : t('ジョブはまだありません。つないだクライアントに「okihai で ○○ に頼んで」と話しかけると、ここに出ます', 'No jobs yet. Tell a connected client “ask … on okihai” and the job appears here')}</li>`}</ul>`, s.csrf, 200, {}, { here: '/admin/jobs' });
  }

  // Files open only inside the admin pages (served from the R2 binding, not through a presigned URL)
  const fm = path.match(/^\/admin\/jobs\/([0-9a-f-]{36})\/files\/(in|out)\/([^/]+)$/);
  if (fm) {
    let name = ''; try { name = decodeURIComponent(fm[3]); } catch { /* 404 below */ }
    const r = env.BUCKET && validFileName(name) ? await board.adminJob(fm[1]) : null;
    const f = r?.files.find((x) => x.kind === fm[2] && x.name === name && x.confirmed);
    if (!r || !f) return new Response('Not Found', { status: 404 });
    const key = objectKey(r.job.ns, r.job.id, fm[2] as 'in' | 'out', name);
    const range = req.headers.get('range');
    const obj = await env.BUCKET!.get(key, range ? { range: req.headers } : {});
    if (!obj || (f.etag && obj.etag !== f.etag)) return new Response('Not Found (or changed after it was checked)', { status: 404 });
    const m = mediaOf(name); const inline = !!m && url.searchParams.get('download') !== '1';
    const h = new Headers({
      'content-type': inline ? m!.type : 'application/octet-stream',
      'content-disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(name)}`,
      'content-security-policy': "default-src 'none'; sandbox", 'x-content-type-options': 'nosniff', 'cache-control': 'private, no-store',
      'accept-ranges': 'bytes', 'referrer-policy': 'same-origin',
    });
    const size = obj.size; const rg = (obj as R2ObjectBody & { range?: { offset?: number; length?: number } }).range;
    if (range && rg && 'offset' in rg) {
      const off = rg.offset ?? 0; const len = rg.length ?? size - off;
      h.set('content-range', `bytes ${off}-${off + len - 1}/${size}`); h.set('content-length', String(len));
      return new Response(obj.body, { status: 206, headers: h });
    }
    h.set('content-length', String(size));
    return new Response(obj.body, { headers: h });
  }

  const jm = path.match(/^\/admin\/jobs\/([0-9a-f-]{36})$/);
  if (jm) {
    const r = await board.adminJob(jm[1]);
    if (!r) return page(u, t('見つかりません', 'Not found'), back(u, '/admin/jobs', t('ジョブの一覧', 'All jobs')), s.csrf, 404, {}, { here: '/admin/jobs' });
    const j = r.job;
    const open = j.status === 'uploading' || j.status === 'queued' || j.status === 'running';
    const waited = now - j.created_at;
    const stuck = j.status === 'queued' && waited >= 60_000;
    const wk = stuck ? (await board.grantsList()).find((g) => g.worker === j.assignee && can(parsePerms(g.perms).perms, 'work', j.ns)) : undefined;
    const line = stuck
      ? `<p class="note">${t(`1 分以上、${esc(j.assignee)} が引き受けていません。`, `${esc(j.assignee)} has not claimed this for over a minute. `)}${wk ? `${t('ジョブに気づく仕組みがないかもしれません → ', 'It may have no way to notice jobs → ')}<a href="/admin/grants/${esc(wk.key)}">${t('ワーカーに貼る案内', 'Guide to paste into the worker')}</a>` : t('この宛先の接続は、もうありません。', 'The connection for this assignee no longer exists.')}</p>`
      : j.status === 'queued' ? `<p class="s">${t(`${esc(j.assignee)} の引き受け待ち…`, `Waiting for ${esc(j.assignee)} to claim it…`)}</p>`
      : j.status === 'running' ? `<p class="s">${t(`${esc(j.claimed_by ?? j.assignee)} が作業中…`, `${esc(j.claimed_by ?? j.assignee)} is working on it…`)}</p>`
      : j.status === 'done' && j.created_by === TEST_CREATOR ? `<p class="note" style="border-color:var(--acc);background:var(--acc-bg)">${t('✓ つながっています', '✓ Connected')}</p>` : '';
    const filesHtml = async (kind: string, title: string) => {
      const fs = r.files.filter((f) => f.kind === kind);
      return fs.length ? `<h2>${title}</h2><div class="files">${(await Promise.all(fs.map((f) => fileCard(u, env, j, f)))).join('')}</div>` : '';
    };
    const btn = (what: string, label: string, cls: string) => `<form method="post" action="/admin/jobs/${esc(j.id)}/${what}"><input type="hidden" name="csrf" value="${s.csrf}"><button class="${cls}">${label}</button></form>`;
    // Canceling cannot be undone, so it takes one more click to open (no script)
    const act = open ? `<details class="more"><summary>${t('キャンセル…', 'Cancel…')}</summary><p class="help" style="margin-bottom:8px">${t('ワーカーの作業は止まりませんが、結果は受け取りません。ファイルも消えます。', 'This does not stop the worker, but its result will not be accepted. The files are deleted too.')}</p>${btn('cancel', t('ジョブをキャンセル', 'Cancel the job'), 'danger')}</details>`
      : r.files.some((f) => f.kind === 'in') ? '' : `<div class="actions">${btn('retry', t('同じ内容でもう一度頼む', 'Send the same job again'), '')}</div>`;
    return page(u, j.title, `<p><a href="/admin/jobs">← ${t('ジョブの一覧', 'All jobs')}</a></p>
<div class="bar"><h1 style="margin:0;flex:1">${esc(j.title)}</h1>${statusBadge(u, j.status)}</div>${line}
${j.result_text ? `<h2>${t('結果', 'Result')}</h2><pre>${esc(j.result_text)}</pre>` : ''}
${await filesHtml('out', t('出力ファイル', 'Output files'))}
<h2>${t('指示', 'Instructions')}</h2><pre>${esc(j.instructions)}</pre>
${await filesHtml('in', t('入力ファイル', 'Input files'))}
${act}
<h2>${t('詳細', 'Details')}</h2><div class="card"><dl class="kv"><dt>${t('ネームスペース', 'Namespace')}</dt><dd>${esc(j.ns)}</dd><dt>${t('宛先', 'Assignee')}</dt><dd>${esc(j.assignee)}</dd><dt>${t('引き受け', 'Claimed by')}</dt><dd>${esc(j.claimed_by ?? '—')}</dd>
<dt>${t('作成', 'Created')}</dt><dd>${when(u, j.created_at, now)}</dd><dt>${t('更新', 'Updated')}</dt><dd>${when(u, j.updated_at, now)}</dd><dt>ID</dt><dd><code>${esc(j.id)}</code></dd></dl></div>
<h2>${t('経過', 'Timeline')}</h2><div class="card" style="padding:4px 16px"><ul class="tl">${r.audit.map((a) => `<li>${when(u, a.ts, now, true)}${kindLabel(u, a.kind)}<span class="who">${esc(a.actor_name ?? '')}${a.worker ? ` (${esc(a.worker)})` : ''}</span><span></span>${a.detail ? `<div class="d">${esc(a.detail)}</div>` : ''}</li>`).join('') || `<li class="s">${t('なし', 'None')}</li>`}</ul></div>`, s.csrf, 200, open ? { refresh: '5' } : {}, { here: '/admin/jobs', noH1: true });
  }

  if (path === '/admin/activity') {
    const kind = url.searchParams.get('kind') ?? '';
    const rows = await board.adminAudit({ kind: kind || undefined, limit: 200 });
    const sel = `<select name="kind" aria-label="${t('操作で絞る', 'Filter by action')}"><option value="">${t('すべての操作', 'All actions')}</option>${Object.entries(KIND).map(([k, v]) => `<option value="${k}"${k === kind ? ' selected' : ''}>${esc(t(...v.label))} (${k})</option>`).join('')}</select>`;
    return page(u, t('履歴', 'History'), `<form class="bar">${sel}<button class="sm">${t('絞る', 'Filter')}</button><span class="spacer"></span><span class="s">${t('14 日分。指示や結果の本文は載せません', 'Last 14 days. Instructions and results are not included')}</span></form>
<div class="card" style="padding:4px 16px"><ul class="tl">${rows.map((a) => `<li>${when(u, a.ts, now, true)}${kindLabel(u, a.kind)}<span class="who">${esc(a.actor_name ?? '')}${a.worker ? ` (${esc(a.worker)})` : ''}</span>
<span class="job">${a.job_id && /^[0-9a-f-]{36}$/.test(a.job_id) ? `<a href="/admin/jobs/${esc(a.job_id)}">${t('ジョブ', 'Job')} ${esc(a.job_id.slice(0, 8))}</a> ` : ''}${esc(a.ns ?? '')}</span>${a.detail ? `<div class="d">${esc(a.detail)}</div>` : ''}</li>`).join('') || `<li class="s">${t('なし', 'None')}</li>`}</ul></div>`, s.csrf, 200, {}, { here: '/admin/activity' });
  }

  if (path === '/admin/grants') {
    const gs = await board.grantsList();
    const claims = await board.adminLastClaims();
    return page(u, t('接続', 'Connections'), `${url.searchParams.get('revoked') ? `<p class="note">${t('接続を取り消しました。', 'The connection was revoked.')}</p>` : ''}<div class="bar"><a class="btn pri" href="/admin/connect">${t('＋ 接続を追加', '+ Add a connection')}</a></div>
${gs.length ? `${nsTableHtml(u, gs, await board.adminNsJobs())}<h2>${t('接続の一覧', 'All connections')}</h2>` : ''}<ul class="list">${gs.map((g) => `<li><a class="it" href="/admin/grants/${esc(g.key)}" data-client="${esc(g.clientName)}"><div class="main"><div class="t">${esc(g.worker ?? g.clientName)}</div>
<div class="m"><span>${t(...ROLE_LABEL[roleOf(g.perms)])}</span>${g.worker ? `<span>${t('クライアント: ', 'Client: ')}${esc(g.clientName)}</span>` : ''}<span>${permSummary(u, g.perms).replace(/<\/?b>/g, '')}</span></div></div><div class="r">${g.worker && !claims[g.key] ? `<span class="badge">${t('未確認', 'Not checked')}</span>` : ''}<span class="s">${g.usedAt ? `${t('最後に使用: ', 'Last used: ')}${ago(u, g.usedAt, now)}` : t('未使用', 'Not used')}</span></div></a></li>`).join('') || `<li class="empty">${t('接続はまだありません', 'No connections yet')}</li>`}</ul>
${permHelpHtml(u)}`, s.csrf, 200, {}, { here: '/admin/grants' });
  }

  const gm = path.match(/^\/admin\/grants\/([0-9a-f-]{36})$/);
  if (gm) {
    const all = await board.grantsList(); const g = all.find((x) => x.key === gm[1]);
    if (!g) return page(u, t('見つかりません', 'Not found'), back(u, '/admin/grants', t('接続の一覧', 'All connections')), s.csrf, 404, {}, { here: '/admin/grants' });
    const used = g.usedAt;
    const claims = await board.adminLastClaims();
    const subs = (await board.adminSubs()).filter((x) => x.grant_key === g.key);
    return page(u, g.worker ?? g.clientName, `<p><a href="/admin/grants">← ${t('接続の一覧', 'All connections')}</a></p><h1>${esc(g.worker ?? g.clientName)}</h1>
${url.searchParams.get('saved') ? `<p class="note" style="border-color:var(--acc);background:var(--acc-bg)">${t('保存しました。すぐ効きます（つなぎ直しは要りません）。', 'Saved. It takes effect right away, without reconnecting.')}</p>` : ''}
<p class="s">${t('クライアントの名乗り: ', 'Client: ')}${esc(g.clientName)}${t(' · 作成 ', ' · created ')}${when(u, g.createdAt, now)}${t(' · 最後に使った ', ' · last used ')}${used ? ago(u, used, now) : '—'}${g.clientHost ? `${t(' · 戻り先 ', ' · redirects to ')}${esc(g.clientHost)}` : ''} · <code>${esc(g.key.slice(0, 8))}</code></p>
<div class="card"><b>${t('いまできること', 'What it can do now')}</b><p style="margin:4px 0 0">${permSummary(u, g.perms)}</p></div>
${workerSetup(u, g, claims[g.key], now, s.csrf, `${base}/mcp`)}
<form method="post" action="/admin/grants/${esc(g.key)}/update"><input type="hidden" name="csrf" value="${s.csrf}">
<h2>${t('この接続の名前', 'Name of this connection')} <span class="s">${t('（ワーカー名）', '(worker name)')}</span></h2>
<input name="worker" value="${esc(g.worker ?? '')}" pattern="[a-z0-9\\-]*" placeholder="${t('例: dots', 'e.g. dots')}" aria-label="${t('この接続の名前（ワーカー名）', 'Name of this connection (worker name)')}" style="width:16rem">
<p class="help">${t('ジョブの宛先になる名前。頼むだけなら空。', 'Jobs are addressed to this name. Leave it empty for a requester.')}</p>
<h2>${t('権限', 'Permissions')}</h2><div class="card" style="padding:4px 16px">${permRowsHtml(u, g.perms)}</div>${nsDatalist(nsNames(all))}
<div class="actions"><button class="pri">${t('保存', 'Save')}</button><span class="spacer"></span><a class="btn danger" href="/admin/grants/${esc(g.key)}/revoke">${t('接続を取り消す…', 'Revoke the connection…')}</a></div></form>
${subs.length ? `<h2>${t('購読', 'Subscriptions')} <a class="s" href="/admin/subs">${t('すべて', 'All')}</a></h2>${subsHtml(u, subs, now)}` : ''}
${permHelpHtml(u)}`, s.csrf, 200, {}, { here: '/admin/grants', noH1: true, copy: true });
  }

  if (path === '/admin/subs') {
    const rows = await board.adminSubs();
    return page(u, t('購読', 'Subscriptions'), `<p><a href="/admin/grants">← ${t('接続の一覧', 'All connections')}</a></p>${rows.length ? subsHtml(u, rows, now) : `<p class="s">${t('webhook の購読はありません', 'No webhook subscriptions')}</p>`}`, s.csrf, 200, {}, { here: '/admin/grants' });
  }
  return page(u, t('見つかりません', 'Not found'), back(u, '/admin'), s.csrf, 404);
}
