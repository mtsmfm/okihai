import { LANG_JS_CSP, type Ui, uiOf } from './lang';
import { shell } from './ui';
import { AuthorizationError, CimdFetchError, type OAuthHelpers } from '@cloudflare/workers-oauth-provider';
import { type Env } from './mcp';
import { sameClient, type Grant } from './grants';
import { parsePerms, permScope, validNamespace } from './perm';
import { devAuth, ownerId, publicBase, whyDenied } from './origin';
import { adminCallback, adminFetch, adminLogin, isOwnerSession } from './admin';
import { NS_LIST, nsDatalist, nsNames } from './nsview';
import { permRowsHtml, permsFromRows } from './permui';
import { revokeGrantFully } from './revoke';

const esc = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
// Show the fields that fit the role (browsers without :has show all of them)
const CONSENT_CSS = `.who{display:grid;gap:2px}form:has([name=role][value=requester]:checked) .wk{display:none}
form:has([name=role][value=custom]:checked) .simple{display:none}form:has([name=role]:not([value=custom]):checked) .custom{display:none}
.old{display:flex;gap:10px;align-items:flex-start;margin-top:18px;font-size:14px}.old input{margin-top:4px;flex:none}
.must{display:none}form:has(#worker:required) .must{display:inline}
.need{display:none;margin:10px 0 0;color:var(--warn);font-size:14px}form:has(#worker:required:placeholder-shown) .need.w,form.noperm .need.p,form:has(#ns:enabled:placeholder-shown) .need.n,form:has(input:invalid:not(:placeholder-shown)) .need.f{display:block}
input:invalid:not(:placeholder-shown){border-color:var(--bad)}button:disabled{opacity:.45;cursor:not-allowed}`;
// “Allow” stays disabled until everything needed is filled in (checked again on the server). The hash of the script is for the CSP
const FORM_JS = `
{ const f = document.getElementById('consent'), w = f.elements.worker, ns = f.elements.ns;
  const rows = () => [...f.querySelectorAll('[name^=row_op_]:checked')].filter((c) => f.elements[c.name.replace('op', 'ns')].value.trim());
  const sync = () => {
    const role = f.elements.role.value, custom = role === 'custom';
    ns.disabled = custom; f.querySelector('.custom').disabled = !custom;
    const picked = custom ? rows() : [];
    w.required = custom ? picked.some((c) => c.value === 'work') : role !== 'requester';
    w.disabled = role === 'requester';
    f.classList.toggle('noperm', custom && !picked.length);
    f.querySelector('[value=approve]').disabled = !f.checkValidity() || (custom && !picked.length);
  };
  f.addEventListener('input', sync); addEventListener('pageshow', sync); sync(); }
`;
const FORM_JS_CSP = "'sha256-cuPBxarpNn1lxDODVCNTj8gDcQ7wboXaUCcM3r1DQts='";
const html = (u: Ui, body: string, headers?: Headers, status = 200) => {
  const h = new Headers(headers); h.set('content-type', 'text/html; charset=utf-8');
  // No form-action: approving redirects on to GitHub and to the client
  h.set('content-security-policy', `default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; script-src ${LANG_JS_CSP} ${FORM_JS_CSP}; base-uri 'none'; frame-ancestors 'none'`);
  h.set('x-content-type-options', 'nosniff'); h.set('cache-control', 'no-store');
  return new Response(shell(u, { title: u.t('okihai への接続', 'Connect to okihai'), narrow: true, body: /<h1/.test(body) ? body : `<h1>okihai</h1><div class="card">${body}</div>`, head: `<style>${CONSENT_CSS}</style>` }), { status, headers: h });
};

interface Chosen { worker: string | null; perms: string[]; clientName: string; clientHost: string; clientDomain?: string; verifier: string; revokeKeys: string[] }

/** Clients choose their own names, so keep them from filling the page. */
const nameOf = (s: string) => (s.length > 80 ? s.slice(0, 80) + '…' : s);

async function s256(v: string) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(v));
  return btoa(String.fromCharCode(...new Uint8Array(d))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export const authHandler = {
  async fetch(request: Request, env: Env & { OAUTH_PROVIDER: OAuthHelpers }): Promise<Response> {
    const url = new URL(request.url); const u = uiOf(request); const { t } = u;
    const base = publicBase(env, request);
    const oauth = env.OAUTH_PROVIDER; const board = env.BOARD.get(env.BOARD.idFromName('main'));
    try {
      // With PUBLIC_URL set, the admin pages work only on that host (cookies and the GitHub callback are per host, so login would break on another)
      if ((url.pathname === '/admin' || url.pathname.startsWith('/admin/')) && request.method === 'GET' && new URL(base).origin !== url.origin) {
        return Response.redirect(`${base}${url.pathname}${url.search}`, 302);
      }
      // Admin pages. The GitHub callback is shared at /callback (an OAuth app has only one); the state prefix tells them apart.
      if (url.pathname === '/admin/login') {
        return adminLogin(env, request, base, (state, challenge) => {
          const gh = new URL('https://github.com/login/oauth/authorize');
          gh.searchParams.set('client_id', env.GITHUB_CLIENT_ID ?? ''); gh.searchParams.set('redirect_uri', `${base}/callback`);
          gh.searchParams.set('state', state); gh.searchParams.set('code_challenge', challenge); gh.searchParams.set('code_challenge_method', 'S256');
          return gh.toString();
        });
      }
      if (url.pathname === '/callback' && url.searchParams.get('state')?.startsWith('admin.')) {
        return adminCallback(env, request, base, (code, verifier) => githubUserId(env, `${base}/callback`, code, verifier));
      }
      if (url.pathname === '/admin' || url.pathname.startsWith('/admin/')) return await adminFetch(request, env);

      if (url.pathname === '/authorize' && request.method === 'GET') {
        // Log the owner in first. Until then nothing is stored (anyone can open this URL, and KV has a daily write quota),
        // nothing is fetched, and an error does not redirect to a client that just registered itself
        if (new URL(base).origin !== url.origin) return Response.redirect(`${base}${url.pathname}${url.search}`, 302);
        if (!(await isOwnerSession(env, request, base))) return new Response(null, { status: 302, headers: { location: `/admin/login?back=${encodeURIComponent(url.pathname + url.search)}`, 'cache-control': 'no-store' } });
        const req = await oauth.parseAuthRequest(request);
        const d = await oauth.describeConsent(req);
        const consent = await oauth.beginConsent(req);
        // If this client already has a grant, start from its permissions
        const clientName = nameOf(d.clientName);
        const me = { name: clientName, host: d.redirectHost, domain: d.clientDomain };
        const all = await board.grantsList();
        const same = all.filter((g) => sameClient(g, me));
        const names = nsNames(all); // namespaces in use (input suggestions)
        const ns = !names.length || names.includes('team') ? 'team' : names[0];
        const prev = same[0];
        const role = (v: string, title: string, sub: string, checked: boolean) => `<label><input type="radio" name="role" value="${v}"${checked ? ' checked' : ''}><span><b>${title}</b><small>${sub}</small></span></label>`;
        return html(u, `${t('<h1>okihai への接続</h1>', '<h1>Connect to okihai</h1>')}
<div class="card who"><div><b>${esc(clientName)}</b> <span class="badge">${t('名前は自己申告', 'self-reported name')}</span>${d.clientDomain ? ` <span class="badge b-ok">${esc(d.clientDomain)}</span>` : ''}</div>
<div class="s">${t('戻り先 ', 'Redirects to ')}${esc(d.redirectHost)}</div>
<p class="note" style="margin-bottom:0">${d.redirectIsLoopback ? t('手元のアプリに権限を渡します。', 'This gives permissions to an app on your computer. ') : ''}${t('自分で始めたときだけ進めてください。', 'Continue only if you started this yourself.')}</p></div>
<form method="post" id="consent">${nsDatalist(names)}
<input type="hidden" name="handle" value="${esc(consent.handle)}">
<fieldset><legend><h2>${t('この接続の役割', 'Role of this connection')}</h2></legend>
<div class="roles">
${role('requester', t('頼む', 'Requester'), t('ジョブを出して、結果を受け取る（コーディングエージェントなど）', 'Creates jobs and receives results (a coding agent, for example)'), !prev)}
${role('worker', t('引き受ける', 'Worker'), t('頼まれたジョブをやって、結果を返す（Dots や Muse など）', 'Does the jobs it is asked to do and returns results (Dots or Muse, for example)'), false)}
${role('both', t('両方', 'Both'), t('頼むことも、引き受けることもする', 'Does both'), false)}
${role('custom', t('細かく決める', 'Custom'), t('ネームスペースと操作を 1 つずつ選ぶ', 'Choose each namespace and operation'), !!prev)}
</div></fieldset>
<div class="simple">
<label class="f" for="ns">${t('ネームスペース', 'Namespace')} <span class="badge b-warn">${t('必須', 'Required')}</span></label><input id="ns" name="ns" required aria-describedby="ns-help" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="team" list="${NS_LIST}" value="${esc(ns)}" pattern="[a-z0-9]+(-[a-z0-9]+)*(/[a-z0-9]+(-[a-z0-9]+)*)*">
<p class="help" id="ns-help">${t(`ジョブの置き場の名前。頼む側と引き受ける側で同じにします。迷ったらこのまま（<code>${esc(ns)}/research</code> など、その下も含みます）。`, `The name of the place for jobs. Use the same one for requesters and workers. If unsure, leave it (names below it, like <code>${esc(ns)}/research</code>, are included).`)}</p>
</div>
<div class="wk">
<label class="f" for="worker">${t('この接続の名前', 'Name of this connection')} <span class="s">${t('（ワーカー名）', '(worker name)')}</span> <span class="badge b-warn must">${t('必須', 'Required')}</span></label><input id="worker" name="worker" aria-describedby="worker-help" autocomplete="off" autocapitalize="none" spellcheck="false" value="${esc(prev?.worker ?? '')}" pattern="[a-z0-9\\-]*" placeholder="${t('例: dots', 'e.g. dots')}">
<p class="help" id="worker-help">${t(`ジョブの宛先になる名前です。あなたが付けます（上の「${esc(clientName)}」はクライアントの名乗りで、別のものです）。半角の小文字・数字・ハイフン。`, `Jobs are addressed to this name. You choose it (“${esc(clientName)}” above is what the client calls itself, a different thing). Lowercase letters, digits and hyphens.`)}</p>
</div>
<fieldset class="custom" aria-describedby="perm-help"><legend><h2>${t('権限', 'Permissions')} <span class="badge b-warn">${t('必須', 'Required')}</span></h2></legend><div class="card" style="padding:4px 16px">${permRowsHtml(u, prev?.perms ?? [], 2)}</div></fieldset>
${same.length ? `<label class="old"><input type="checkbox" name="revoke_old" value="1" checked><span>${t(`同じ接続元の古い許可（${same.length} 件）を取り消す`, `Revoke the old connections from the same client (${same.length})`)}<br><small class="s">${t('つなぎ直しのたびに許可が増えるのを防ぎます。', 'Keeps connections from piling up each time you reconnect. ')}${same.map((g) => `${esc(new Date(g.createdAt).toISOString().slice(0, 10))} · ${esc(g.perms.join(', '))}`).join(' / ')}</small></span></label>` : ''}
<div aria-live="polite"><p class="need w">${t('ワーカー名を入れると、許可できます。', 'Enter a worker name to allow this.')}</p>
<p class="need n">${t('ネームスペースを入れると、許可できます。', 'Enter a namespace to allow this.')}</p>
<p class="need p">${t('ネームスペースを書き、操作を 1 つ以上選ぶと、許可できます。', 'Enter a namespace and choose at least one operation to allow this.')}</p>
<p class="need f">${t('赤い枠の欄を直してください（半角の小文字・数字・ハイフン）。', 'Correct the field with the red border (lowercase letters, digits and hyphens).')}</p></div>
<div class="actions"><button class="pri" name="decision" value="approve">${t('許可して GitHub でログイン', 'Allow and sign in with GitHub')}</button><button class="ghost" name="decision" value="deny" formnovalidate>${t('拒否', 'Deny')}</button></div>
<p class="help">${t('権限は、あとから管理画面で変えられます。', 'You can change permissions later in the admin page. ')}<span class="wk">${t('つないだあと、管理画面の「接続」にある案内をワーカーに貼ると、ジョブに気づくようになります。', 'After connecting, paste the guide from “Connections” in the admin page into the worker so that it notices jobs.')}</span></p>
</form><script>${FORM_JS}</script>`, consent.headers);
      }

      if (url.pathname === '/authorize' && request.method === 'POST') {
        // The form posts to its own URL, so this opens the consent page again
        const again = (msg: string, status = 400) => html(u, `<p>${msg}</p><p><a class="btn" href="${esc(url.pathname + url.search)}">${t('← 戻ってやり直す', '← Go back and try again')}</a></p>`, undefined, status);
        if (!(await isOwnerSession(env, request, base))) return again(t('ログインの期限が切れました。', 'Your login has expired.'), 401);
        const f = await request.formData();
        const handle = String(f.get('handle'));
        if (f.get('decision') !== 'approve') {
          const denied = await oauth.denyConsent(request, handle);
          return new Response(null, { status: 302, headers: denied.headers });
        }
        const role = String(f.get('role') ?? 'custom'); // Except for 'custom', build the permissions from the namespace and role
        let worker = String(f.get('worker') ?? '').trim();
        if (worker && !/^[a-z0-9-]+$/.test(worker)) return again(t('ワーカー名が正しくありません。', 'Invalid worker name.'));
        const rows = permsFromRows(f); // The row editor (or the old one-per-line form)
        if (rows?.bad.length) return again(`${t(`ネームスペースが正しくありません: ${esc(rows.bad.join(', '))}。`, `Invalid namespace: ${esc(rows.bad.join(', '))}.`)}`);
        let lines = rows ? rows.lines : String(f.get('perms') ?? '').split('\n');
        if (role !== 'custom') {
          const ops = ({ requester: ['create', 'read'], worker: ['work'], both: ['create', 'read', 'work'] } as Record<string, string[]>)[role];
          const ns = String(f.get('ns') ?? '').trim();
          if (!ops) return again(t('役割が正しくありません。', 'Invalid role.'));
          if (!validNamespace(ns)) return again(t('ネームスペースが正しくありません（半角の小文字・数字・ハイフンを、/ でつなぎます）。', 'Invalid namespace (lowercase letters, digits and hyphens, joined with /).'));
          if (role === 'requester') worker = ''; // a requester has no name to be addressed by
          lines = ops.flatMap((op) => [`${ns}:${op}`, `${ns}/*:${op}`]);
        }
        const { perms, bad } = parsePerms(lines);
        if (bad.length) return again(`${t('権限が正しくありません: ', 'Invalid permissions: ')}${esc(bad.join(', '))}`);
        if (!worker && perms.some((p) => p.op === 'work')) return again(t('引き受ける側には、ワーカー名が要ります。', 'A worker needs a worker name.'));
        if (!perms.length) return again(t('権限が 1 つもありません。', 'There are no permissions.'));
        const approved = await oauth.approveConsent(request, handle);
        const cd = await oauth.describeConsent(approved.request);
        const clientName = nameOf(cd.clientName);
        // Fix the list of grants to revoke now, so it cannot change after the owner logs in. They are revoked after the login
        const revokeKeys = f.get('revoke_old') === '1' ? (await board.grantsList()).filter((g) => sameClient(g, { name: clientName, host: cd.redirectHost, domain: cd.clientDomain })).map((g) => g.key) : [];
        const verifier = crypto.randomUUID() + crypto.randomUUID();
        const chosen: Chosen = { worker: worker || null, perms: perms.map((p) => `${p.type}:${p.op}`), clientName, verifier, revokeKeys, clientHost: cd.redirectHost, clientDomain: cd.clientDomain };
        const up = await oauth.beginUpstream(approved.request, { data: chosen, headers: approved.headers });
        if (devAuth(env, request)) { // local tests
          up.headers.set('Location', `${base}/callback?state=${encodeURIComponent(up.state)}&code=dev`);
        } else {
          const gh = new URL('https://github.com/login/oauth/authorize');
          gh.searchParams.set('client_id', env.GITHUB_CLIENT_ID ?? '');
          gh.searchParams.set('redirect_uri', `${base}/callback`);
          gh.searchParams.set('state', up.state);
          gh.searchParams.set('code_challenge', await s256(verifier));
          gh.searchParams.set('code_challenge_method', 'S256');
          up.headers.set('Location', gh.toString());
        }
        return new Response(null, { status: 302, headers: up.headers });
      }

      if (url.pathname === '/callback' && request.method === 'GET') {
        const { request: original, data, headers } = await oauth.finishUpstream<Chosen>(request);
        const code = url.searchParams.get('code');
        let userId: string | null = null;
        if (devAuth(env, request) && code === 'dev') userId = ownerId(env);
        else if (code && !url.searchParams.get('error')) userId = await githubUserId(env, `${base}/callback`, code, data.verifier);
        if (!userId || userId !== ownerId(env)) {
          return html(u, `<p>${t('ログインできませんでした。', 'Could not sign in. ')}${esc(whyDenied(u, env, userId))}</p>`, headers, 403);
        }
        const grant: Grant = { key: crypto.randomUUID(), clientName: data.clientName, clientHost: data.clientHost, clientDomain: data.clientDomain, worker: data.worker, perms: data.perms, userId, createdAt: Date.now() };
        await board.grantAdd(grant);
        const scope = [...parsePerms(data.perms).perms.map(permScope), 'offline_access'];
        const { redirectTo } = await oauth.completeAuthorization({ request: original, userId, metadata: { grantKey: grant.key }, scope, props: { grantKey: grant.key } });
        // Revoke the old grants of the same client, after the login and the new grant
        for (const k of data.revokeKeys ?? []) { const old = await board.grantGet(k); if (old && k !== grant.key) await revokeGrantFully(env, old); }
        headers.set('Location', redirectTo);
        return new Response(null, { status: 302, headers });
      }
    } catch (e) {
      if (e instanceof AuthorizationError && e.redirectTo) return Response.redirect(e.redirectTo, 302);
      if (e instanceof AuthorizationError) return html(u, `<p>${esc(e.description)}</p><p>${t('最初からやり直してください。', 'Please start over.')}</p>`, undefined, 400);
      if (e instanceof CimdFetchError) return html(u, `<p>${t('接続元を確認できませんでした。', 'Could not verify the client.')}</p>`, undefined, 400);
      throw e;
    }
    return new Response('Not Found', { status: 404 });
  },
};

async function githubUserId(env: Env, redirectUri: string, code: string, verifier: string): Promise<string | null> {
  const t = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: env.GITHUB_CLIENT_ID, client_secret: env.GITHUB_CLIENT_SECRET, code, redirect_uri: redirectUri, code_verifier: verifier }),
  });
  const token = ((await t.json()) as { access_token?: string }).access_token;
  if (!token) return null;
  const u = await fetch('https://api.github.com/user', { headers: { authorization: `Bearer ${token}`, 'user-agent': 'okihai', accept: 'application/vnd.github+json' } });
  if (!u.ok) return null;
  return String(((await u.json()) as { id: number }).id);
}
