// How to connect clients, and the guide to paste into a worker. Shown in the admin pages (/admin/connect and each connection).
import type { Ui } from './lang';
import { esc } from './ui';

export const copyBtn = ({ t }: Ui, text: string) => `<button type="button" class="sm" data-copy="${esc(text)}">${t('コピー', 'Copy')}</button>`;
/** Runs the buttons with data-copy (that text) and data-copyfrom (the value of the field with that id). Goes in a script with a nonce. */
export const copyJs = ({ t }: Ui) => `
const flash = (b, ok) => { const t = b.dataset.t ?? (b.dataset.t = b.textContent); b.textContent = ok ? ${JSON.stringify(t('コピーしました', 'Copied'))} : ${JSON.stringify(t('コピーできません', 'Cannot copy'))}; setTimeout(() => { b.textContent = t; }, 1600); };
for (const b of document.querySelectorAll('[data-copy],[data-copyfrom]')) b.addEventListener('click', async () => { let ok = true; try { await navigator.clipboard.writeText(b.dataset.copy ?? document.getElementById(b.dataset.copyfrom).value); } catch { ok = false; } flash(b, ok); });
`;
export const CONNECT_CSS = `.tool{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:0 16px;margin:8px 0}
.tool>summary{cursor:pointer;font-weight:600;padding:12px 0}.tool[open]>summary{border-bottom:1px solid var(--line);margin-bottom:10px}
.tool ol{padding-left:1.4em}.tool li{margin:.45em 0}
.cmd{display:flex;gap:8px;align-items:flex-start;margin:6px 0}.cmd code{flex:1;white-space:pre-wrap;word-break:break-all;padding:6px 8px}
textarea.guide{font:13px ui-monospace,Menlo,monospace;width:100%;min-height:9em}`;


/** How to add the server, per client (in alphabetical order). */
export function clientsHtml(u: Ui, mcp: string): string {
  const { t } = u; const cmd = (c: string) => `<div class="cmd"><code>${esc(c)}</code>${copyBtn(u, c)}</div>`;
  const vscodeJson = JSON.stringify({ name: 'okihai', type: 'http', url: mcp });
  const vscodeLink = `https://vscode.dev/redirect?url=${encodeURIComponent(`vscode:mcp/install?${encodeURIComponent(vscodeJson)}`)}`;
  const cursorLink = `cursor://anysphere.cursor-deeplink/mcp/install?name=okihai&config=${encodeURIComponent(btoa(JSON.stringify({ url: mcp })))}`;
  const opencodeJson = JSON.stringify({ mcp: { okihai: { type: 'remote', url: mcp } } }, null, 2);
  const tool = (name: string, body: string) => `<details class="tool" name="client"><summary>${name}</summary>${body}</details>`;
  return [
    tool('ChatGPT (Dots)', `<ol>
<li><a href="https://chatgpt.com/plugins" target="_blank" rel="noopener">${t('プラグイン</a>', 'Plugins</a>')} → ＋ → ${t('<b>カスタムMCPサーバーを追加</b>', '<b>Add custom MCP server</b>')}</li>
<li>${t('URL を入れ、認証は <b>OAuth</b> で作成', 'Enter the URL and create it with <b>OAuth</b> authentication')}${cmd(mcp)}</li></ol>`),
    tool('Claude Code', `${cmd(`claude mcp add --transport http okihai ${mcp}`)}<p class="s"><code>/mcp</code> → okihai → Authenticate</p>`),
    tool('Codex', `${cmd(`codex mcp add okihai --url ${mcp}`)}<p class="s">${t('ログインはそのまま始まります', 'Sign-in starts right away')}</p>`),
    tool('Cursor', `<p><a class="btn" href="${esc(cursorLink)}">${t('Cursor に追加', 'Add to Cursor')}</a></p>`),
    tool('Gemini CLI', `${cmd(`gemini mcp add --transport http --scope user okihai ${mcp}`)}<p class="s">${t('Gemini CLI で <code>/mcp auth okihai</code>', 'Then <code>/mcp auth okihai</code> in Gemini CLI')}</p>`),
    tool('Muse', `<p>${t('<b>ブラウザ版</b>の Muse に、チャットで頼む（アプリからは不可）', 'Ask Muse in chat, in the <b>browser version</b> (it does not work from the app)')}</p>${cmd(t(`この MCP サーバーにコネクタとしてつないでください: ${mcp}`, `Please connect to this MCP server as a connector: ${mcp}`))}`),
    tool('opencode', `<p class="s">${t('<code>opencode.json</code> に足して <code>opencode mcp auth okihai</code>', 'Add to <code>opencode.json</code>, then <code>opencode mcp auth okihai</code>')}</p>${cmd(opencodeJson)}`),
    tool('VS Code', `<p><a class="btn" href="${esc(vscodeLink)}" target="_blank" rel="noopener">${t('VS Code に追加 ↗', 'Add to VS Code ↗')}</a></p>${cmd(`code --add-mcp '${vscodeJson}'`)}`),
    tool(t('そのほか', 'Other'), `<p>${t('この URL を、リモートの MCP サーバー（HTTP・OAuth）として追加', 'Add this URL as a remote MCP server (HTTP, OAuth)')}</p>${cmd(mcp)}`),
  ].join('');
}

const subscribe = (t: Ui['t'], mcp: string, w: string, ns: string) => t(`okihai の MCP（${mcp}）に ワーカー ${w} でつなぎ、job.queued を購読してください（ネームスペース: ${ns}）。
通知が来たら job_id を get_job で取り直し、自分宛てで queued のときだけ claim_job で引き受け、
指示どおりに作業して submit_result で返してください。長引くときは 30 分おきに heartbeat_job を呼ぶこと。
同じ job_id の通知が重複して届いても、claim_job に成功したときだけ実行すること。
最後に、テストのジョブを 1 件受けて done になるのを確かめてください。`, `Connect to the okihai MCP server (${mcp}) as worker ${w} and subscribe to job.queued (namespaces: ${ns}).
When a notification arrives, fetch the job again by job_id with get_job, and only if it is addressed to you and queued, take it with claim_job.
Do the work as instructed and return it with submit_result. If it takes long, call heartbeat_job every 30 minutes.
The same job_id may be notified more than once: do the work only when claim_job succeeds.
Finally, take one test job and check that it becomes done.`);
const listener = (t: Ui['t'], mcp: string, w: string, ns: string) => t(`okihai（${mcp}）のジョブに自分で気づけるようにしてください。あなたのワーカー名は ${w}、ネームスペースは ${ns} です。
MCP の tool を呼べるだけでは通知は来ないので、次の 2 段構えを作ってください。

1. 常駐リスナー（LLM を使わないスクリプト）
   - ${mcp} へ POST で events/stream を購読する。
     params: {"name": "job.queued", "arguments": {}, "cursor": <保存した cursor か null>, "heartbeatMs": 30000}
     ヘッダー: MCP-Protocol-Version: 2026-07-28（initialize は不要）、
               Accept: application/json, text/event-stream、User-Agent を明示する
   - 認証は、登録済みの接続の認証情報を付ける方法で。トークンをファイルやスクリプトに書かない
   - 応答は SSE。notifications/events/event の params.data.job_id をローカルのキューに追記する
     （job_id で重複を除く）。params.cursor は届くたびにファイルに保存する
   - 起動時（再起動時も）に list_jobs(status: "queued") を 1 回呼び、購読前のジョブも拾う
   - 切れたら（約 1 時間でサーバーから閉じるのは正常）、保存した cursor でつなぎ直す。
     待ち時間は 2 秒から最大 60 秒まで延ばす。notifications/events/terminated のときだけつなぎ直さない
   - 読み取りのタイムアウトは 75 秒ほどにする（heartbeat は 30 秒ごと）
   - 二重に起動しないようにロックを取る
2. 起こす橋
   - 基盤のフックやスケジューラで数秒ごとにキューを見て、未処理の job_id があればエージェントを起こす
   - claim_job に成功するまで起こし続ける（起こすのに失敗すると、ジョブは queued のまま残る）
   - 同じ仕組みで、リスナーが止まっていたら起動し直す
3. 起きたら get_job → claim_job → 作業 →（出力があれば create_output_upload の URL へ PUT）→ submit_result。
   長引くときは 30 分おきに heartbeat_job。

ジョブがない間はスクリプトだけが動くので、トークンは減りません。
最後に、テストのジョブを 1 件受けて done になるのを確かめてください。`, `Set yourself up to notice jobs on okihai (${mcp}). Your worker name is ${w} and your namespaces are ${ns}.
Being able to call MCP tools does not bring you notifications, so build these two parts.

1. A resident listener (a script that uses no LLM)
   - Subscribe to events/stream with a POST to ${mcp}.
     params: {"name": "job.queued", "arguments": {}, "cursor": <saved cursor or null>, "heartbeatMs": 30000}
     Headers: MCP-Protocol-Version: 2026-07-28 (no initialize needed),
              Accept: application/json, text/event-stream, and an explicit User-Agent
   - Authenticate by attaching the credentials of the registered connection. Do not write the token into files or scripts
   - The response is SSE. Append params.data.job_id of each notifications/events/event to a local queue
     (deduplicate by job_id). Save params.cursor to a file every time one arrives
   - On every start and restart, call list_jobs(status: "queued") once to pick up jobs from before the subscription
   - When disconnected (the server closing after about 1 hour is normal), reconnect with the saved cursor.
     Back off from 2 seconds up to 60 seconds. Do not reconnect only after notifications/events/terminated
   - Use a read timeout of about 75 seconds (heartbeats come every 30 seconds)
   - Take a lock so that it never runs twice
2. A bridge that wakes you
   - With your platform's hooks or scheduler, check the queue every few seconds and wake the agent if there is an unhandled job_id
   - Keep waking it until claim_job succeeds (if waking fails, the job stays queued)
   - With the same mechanism, restart the listener if it has stopped
3. Once awake: get_job, claim_job, do the work, PUT any output to the URL from create_output_upload, then submit_result.
   If it takes long, call heartbeat_job every 30 minutes.

While there are no jobs only the script runs, so no tokens are used.
Finally, take one test job and check that it becomes done.`);

/** The guide to paste into a worker, with its worker name and namespaces filled in. */
export function guideHtml({ t }: Ui, mcp: string, worker: string, ns: string, clientName: string): string {
  const box = (id: string, title: string, text: string, open: boolean) => `<details class="more" style="margin-top:8px"${open ? ' open' : ''}><summary>${title}</summary>
<textarea id="${id}" class="guide" readonly spellcheck="false" aria-label="${title}">${esc(text)}</textarea>
<p style="margin:6px 0 0"><button type="button" class="sm" data-copyfrom="${id}">${t('コピー', 'Copy')}</button></p></details>`;
  const muse = /muse/i.test(clientName); // For unknown clients, show the short one (can subscribe) first
  return box('p-sub', t('イベントを購読できる（ChatGPT (Dots) など）', 'Can subscribe to events (ChatGPT (Dots) and others)'), subscribe(t, mcp, worker, ns), !muse) + box('p-listen', t('購読できない（Muse など）', 'Cannot subscribe (Muse and others)'), listener(t, mcp, worker, ns), muse);
}
