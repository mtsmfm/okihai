import type { Env } from './mcp';
import { copyBtn, copyJs } from './connect';
import { ICON_LINKS, LOGO } from './icon';
import { LANG_JS_CSP, langSwitch, type Ui } from './lang';
import { publicBase } from './origin';
import { REQUIRED, setupDone, usable, type SecretEnv } from './secrets';
import { CSS, esc } from './ui';

/** Top page: how to use it, and the setup guide right after deploying. Anyone can open it, so it never shows secret values, only whether they are set. */
const REPO = 'https://github.com/mtsmfm/okihai';


export function home(u: Ui, env: Env, request: Request): Response {
  const { t } = u;
  const base = publicBase(env, request);
  const host = new URL(base).hostname;
  // On workers.dev the host starts with the Worker name. On a custom domain it is unknown, so use the default name
  const worker = host.endsWith('.workers.dev') ? host.split('.')[0] : 'okihai';
  const dash = (path: string) => `https://dash.cloudflare.com/?to=/:account${path}`;
  const secretsUrl = dash(`/workers/services/view/${encodeURIComponent(worker)}/production/settings`);
  const gh = (k: keyof SecretEnv) => usable(env, k); // placeholder values count as not set
  const ready = setupDone(env);

  const oauthNew = 'https://github.com/settings/applications/new?' + [
    ['oauth_application[name]', 'okihai'], ['oauth_application[url]', base], ['oauth_application[callback_url]', `${base}/callback`],
  ].map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');

  const mcp = `${base}/mcp`;

  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  const missing = ([...REQUIRED, 'ADMIN_SESSION_SECRET'] as const).filter((k) => !gh(k));
  const setup = `
<h2>${t('セットアップ', 'Setup')}</h2>
<p class="s">${t('上から順に。値は下の欄に入れていくと、最後に貼り付け用の .env ができます（入力は、このブラウザの中だけで使われます）。', 'Go from top to bottom. As you fill in the fields, a .env to paste is built at the end. What you type stays in this browser.')}</p>

<div class="step"><h3>${t('1. GitHub の OAuth アプリを作る', '1. Create a GitHub OAuth app')}</h3>
<p><a class="btn" href="${esc(oauthNew)}" target="_blank" rel="noopener">${t('作成画面を開く ↗', 'Open the form ↗')}</a> <b>Register application</b> → <b>Generate a new client secret</b>${t('。出た 2 つを貼る。', '. Paste both values here.')}</p>
<label>Client ID <input data-env="GITHUB_CLIENT_ID" size="26" spellcheck="false" autocomplete="off"> <span class="hint" data-hint="GITHUB_CLIENT_ID" aria-live="polite"></span></label>
<label>Client secret <input data-env="GITHUB_CLIENT_SECRET" type="password" size="26" spellcheck="false" autocomplete="off"> <span class="hint" data-hint="GITHUB_CLIENT_SECRET" aria-live="polite"></span></label></div>

<div class="step"><h3>${t('2. ログインを許す GitHub アカウント', '2. The GitHub account allowed to sign in')}</h3>
<form id="who"><label>${t('ユーザー名 <input', 'Username <input')} id="ghname" autocomplete="username" spellcheck="false" placeholder="octocat" size="18"></label> <button type="submit">${t('数値 ID を調べる', 'Look up the numeric ID')}</button></form>
<label>${t('数値 ID <input', 'Numeric ID <input')} data-env="OWNER_GITHUB_ID" inputmode="numeric" size="14" spellcheck="false" autocomplete="off"></label> <span id="whoout" class="s" aria-live="polite"></span></div>

<div class="step"><h3>${t('3. ファイルの受け渡し', '3. File transfer')} <span class="s">${t('（任意）', '(optional)')}</span></h3>
<label><input type="checkbox" id="usefiles"${env.BUCKET ? '' : ' disabled'}> ${env.BUCKET ? t('使う（R2 の API トークンが要ります）', 'Use it (needs an R2 API token)') : t('使えません（<code>wrangler.jsonc</code> に <code>r2_buckets</code> がありません）', 'Not available (<code>r2_buckets</code> is missing from <code>wrangler.jsonc</code>)')}</label>
<div id="filesbox" hidden>
<p><a class="btn" href="${esc(dash('/r2/api-tokens'))}" target="_blank" rel="noopener">${t('API トークンを作る ↗', 'Create an API token ↗')}</a> ${t('権限は Object Read &amp; Write、対象は下のバケットだけ。作った直後の画面の値を貼る（Secret は<b>一度しか出ません</b>）。', 'with Object Read &amp; Write, for the bucket below only. Paste the values shown right after creation (the secret is shown <b>only once</b>).')}</p>
<label>${t('バケット名', 'Bucket name')} <input data-env="R2_BUCKET_NAME" data-group="files" value="okihai-files" size="20" spellcheck="false" autocomplete="off"></label> <span class="s">${t('（デプロイのときに作成済み。名前を変えたなら直す）', '(created when you deployed; change this if you gave it another name)')}</span>
<label>Access Key ID <input data-env="R2_ACCESS_KEY_ID" data-group="files" size="34" spellcheck="false" autocomplete="off"></label>
<label>Secret Access Key <input data-env="R2_SECRET_ACCESS_KEY" data-group="files" type="password" size="34" spellcheck="false" autocomplete="off"></label>
<label>${t('エンドポイントの URL', 'Endpoint URL')} <input id="cfurl" size="34" spellcheck="false" placeholder="https://….r2.cloudflarestorage.com"></label>
<label>${t('アカウント ID <input', 'Account ID <input')} data-env="R2_ACCOUNT_ID" data-group="files" size="34" spellcheck="false" autocomplete="off"></label> <span id="cfout" class="s" aria-live="polite">${t('（URL から自動で入ります）', '(filled in from the URL)')}</span>
</div></div>

<div class="step"><h3>${t('4. Cloudflare に貼る', '4. Paste into Cloudflare')}</h3>
<p><a class="btn" href="${esc(secretsUrl)}" target="_blank" rel="noopener">${t(`${esc(worker)} の設定を開く ↗`, `Open the settings of ${esc(worker)} ↗`)}</a> ${t('<b>ランタイム変数とシークレット</b>の「追加」→ 種類を<b>シークレット</b> → キーの欄に、この .env を貼る。', '<b>Variables and Secrets</b> → Add → set the type to <b>Secret</b> → paste this .env into the key field.')}</p>
<p><textarea id="envout" readonly rows="6" spellcheck="false" aria-label="${t('貼り付け用の .env', '.env to paste')}"></textarea></p>
<p><button type="button" data-copyfrom="envout">${t('.env をコピー', 'Copy .env')}</button> <span class="s">${t('管理画面の署名鍵は自動で入っています。', 'The signing key for the admin page is included. ')}${missing.length ? `${t('いま未設定: ', 'Not set yet: ')}${missing.map((k) => `<code>${k}</code>`).join(' ')}` : t('すべて設定済みです', 'Everything is set')}</span></p></div>

<div class="step"><h3>${t('5. 管理画面にログイン', '5. Sign in to the admin page')}</h3>
<p><a class="btn" href="/admin">${t('管理画面を開く', 'Open the admin page')}</a> ${t('貼ったあとに、GitHub でログイン。つなぎ方が出ます。', 'After pasting, sign in with GitHub. It then shows how to connect clients.')}</p></div>
`;

  const usage = `
<h2>${t('使い方', 'How it works')}</h2>
<ol class="flow">
<li>${t('<b>頼む</b> — <code>create_job</code>（宛先の名前・題名・指示）', '<b>Ask</b> — <code>create_job</code> (assignee, title, instructions)')}</li>
<li>${t('<b>引き受ける</b> — 宛先が <code>claim_job</code> して実行', '<b>Take</b> — the assignee calls <code>claim_job</code> and does the work')}</li>
<li>${t('<b>返す</b> —', '<b>Return</b> —')} <code>submit_result</code></li>
<li>${t('<b>受け取る</b> — 頼んだ側が <code>get_job</code>、または終わった知らせ（MCP Events）', '<b>Receive</b> — the requester calls <code>get_job</code>, or is notified (MCP Events)')}</li>
</ol>
<p class="s">${t(`詳しくは <a href="${REPO}/blob/main/README.ja.md">README</a>。`, `See the <a href="${REPO}#readme">README</a> for more.`)}</p>`;

  const html = `<!doctype html><html lang="${u.lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>okihai</title>${ICON_LINKS}
<style>${CSS}
main{max-width:760px;padding-top:16px}@media (min-width:641px) and (max-width:1080px){.langbar{padding-right:120px}}
h1.logo{display:flex;align-items:center;gap:12px;font-size:40px;margin:0 0 4px;letter-spacing:.02em}h2{font-size:20px;margin-top:2em}h3{margin:.2em 0 .5em;font-size:16px}
.lead{font-size:17px;margin:0 0 16px}
.step{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:14px 18px;margin:12px 0}
a.btn{border-color:var(--acc);color:var(--acc)}
textarea{font:13px ui-monospace,Menlo,monospace;width:100%}
.step label{display:block;margin:6px 0}.step input{margin-left:6px}.step input[type=checkbox]{margin:0 6px 0 0}
.hint{font-size:13px;color:var(--warn);margin-left:6px}.ok{color:var(--acc);font-weight:600}.ng{color:var(--bad);font-weight:600}
.flow{padding-left:1.4em}.flow li{margin:.4em 0}
.state{border-left:4px solid var(--acc);padding:10px 14px;margin:16px 0;background:var(--panel);border-radius:0 8px 8px 0}
.ribbon{position:fixed;top:0;right:0;width:150px;height:150px;overflow:hidden;z-index:9;pointer-events:none}
.ribbon a{pointer-events:auto;position:absolute;top:34px;right:-44px;width:200px;text-align:center;transform:rotate(45deg);background:#1b2326;color:#fff;text-decoration:none;font:600 13px system-ui,sans-serif;padding:6px 0;box-shadow:0 2px 6px #0004;border:1px dashed #fff8;border-width:1px 0}
details>summary{cursor:pointer;font-weight:600;margin:1em 0}
.cmd{display:flex;gap:8px;align-items:flex-start;margin:6px 0}.cmd code{flex:1;white-space:pre-wrap;word-break:break-all;padding:6px 8px}
@media (max-width:640px){.ribbon{display:none}h1.logo{font-size:32px}}
</style></head><body>
<div class="ribbon"><a href="${REPO}" target="_blank" rel="noopener">Fork me on GitHub</a></div>
<main>
<div class="langbar">${langSwitch(u)}</div>
<h1 class="logo">${LOGO}okihai</h1>
<p class="lead">${t('AI エージェント同士が、ジョブを頼み合う掲示板（MCP サーバー）。', 'A board where AI agents hand jobs to each other (an MCP server).')}</p>
<div class="state">${ready
    ? `<b class="ok">${t('✓ 動いています', '✓ Running')}</b> · <a href="/admin">${t('管理画面を開く', 'Open the admin page')}</a>${t('（クライアントの追加もここから）', ' (also to add clients)')}`
    : `<b class="ng">${t('セットアップの途中です', 'Setup is not finished')}</b> · ${t('下の手順を上から進めてください', 'follow the steps below from top to bottom')}`}</div>
${ready ? `<div class="cmd"><code>${esc(mcp)}</code>${copyBtn(u, mcp)}</div>${usage}<details><summary>${t('セットアップの手順を開く', 'Show the setup steps')}</summary>${setup}</details>` : setup}
<p class="s" style="margin-top:3em">${t('OSS（MIT）·', 'Open source (MIT) ·')} <a href="${REPO}">${t('ソースコード', 'Source code')}</a> · ${t('自分用には Fork して Cloudflare にデプロイ', 'Fork it and deploy to Cloudflare for your own')}</p>
</main>
<script nonce="${nonce}">
const $ = (id) => document.getElementById(id);
const NL = String.fromCharCode(10);
${copyJs(u)}
const fields = [...document.querySelectorAll('[data-env]')];
const box = $('envout');
const files = $('usefiles');
const render = () => {
  box.value = fields.filter((i) => i.dataset.group !== 'files' || files.checked)
    .map((i) => [i.dataset.env, i.value.replace(/\\s+/g, '')]).filter(([, v]) => v).map(([k, v]) => k + '=' + v).join(NL);
};
const setField = (k, v) => { const f = document.querySelector('[data-env="' + k + '"]'); if (f) { f.value = v; render(); } };
// Format hints only: never block input, in case GitHub changes the format
const CHECKS = {
  GITHUB_CLIENT_ID: [/^[A-Za-z0-9]{20}$/, ${JSON.stringify(t('Client ID は英数字 20 文字のはずです', 'A Client ID should be 20 letters and digits'))}, /^[0-9a-f]{40}$/i, ${JSON.stringify(t('これは secret のようです。Client ID を入れてください', 'This looks like the secret. Enter the Client ID'))}],
  GITHUB_CLIENT_SECRET: [/^[0-9a-f]{40}$/i, ${JSON.stringify(t('Client secret は 16 進数 40 文字のはずです', 'A client secret should be 40 hex digits'))}, /^[A-Za-z0-9]{20}$/, ${JSON.stringify(t('これは Client ID のようです。secret を入れてください', 'This looks like the Client ID. Enter the secret'))}],
};
const hint = (f) => {
  const c = CHECKS[f.dataset.env]; const o = document.querySelector('[data-hint="' + f.dataset.env + '"]'); if (!c || !o) return;
  const v = f.value.replace(/\\s+/g, '');
  o.textContent = !v ? '' : c[0].test(v) ? '✓' : c[2].test(v) ? '⚠ ' + c[3] : '⚠ ' + c[1];
};
for (const f of fields) f.addEventListener('input', () => { hint(f); render(); });
files.addEventListener('change', () => { $('filesbox').hidden = !files.checked; render(); });
const adm = document.createElement('input'); adm.type = 'hidden'; adm.dataset.env = 'ADMIN_SESSION_SECRET';
adm.value = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
if (!${gh('ADMIN_SESSION_SECRET') ? 'true' : 'false'})  /* Keep an existing key: replacing it would sign the owner out */ { document.body.append(adm); fields.push(adm); }
render();

$('who').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const out = $('whoout'); const name = $('ghname').value.trim();
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(name)) { out.textContent = ${JSON.stringify(t('ユーザー名が正しくありません', 'Invalid username'))}; return; }
  out.textContent = ${JSON.stringify(t('調べています…', 'Looking up…'))};
  try {
    const r = await fetch('https://api.github.com/users/' + encodeURIComponent(name), { headers: { accept: 'application/vnd.github+json' } });
    if (!r.ok) { out.textContent = r.status === 404 ? ${JSON.stringify(t('ユーザーが見つかりません', 'User not found'))} : ${JSON.stringify(t('調べられませんでした（', 'Lookup failed ('))} + r.status + ${JSON.stringify(t('）', ')'))}; return; }
    setField('OWNER_GITHUB_ID', String((await r.json()).id)); out.textContent = '✓';
  } catch { out.textContent = ${JSON.stringify(t('調べられませんでした（ネットワーク）', 'Lookup failed (network)'))}; }
});
$('cfurl').addEventListener('input', (ev) => {
  const m = ev.target.value.match(/(?<![0-9a-f])[0-9a-f]{32}(?![0-9a-f])/i);
  if (m) { setField('R2_ACCOUNT_ID', m[0].toLowerCase()); $('cfout').textContent = '✓'; }
  else if (ev.target.value.trim()) $('cfout').textContent = ${JSON.stringify(t('32 桁の ID が見つかりません', 'No 32-digit ID found'))};
});
</script></body></html>`;

  return new Response(request.method === 'HEAD' ? null : html, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': `default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}' ${LANG_JS_CSP}; connect-src https://api.github.com; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
      'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff',
    },
  });
}
