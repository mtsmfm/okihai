import { ICON_LINKS } from './icon';
import { langSwitch, type Msg, type Ui } from './lang';

// Shared look of the pages (top, consent, admin). Works without JavaScript (the admin CSP allows only the scripts for the language menu and copy buttons).

export const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export const CSS = `
:root{color-scheme:light dark;--bg:light-dark(#f6f6f3,#121618);--ink:light-dark(#1b2326,#e6ecee);--panel:light-dark(#fff,#1b2225);--line:light-dark(#dde3e4,#2f3a3f);--soft:light-dark(#5d6b70,#9fadb2);
--acc:light-dark(#0a7f5a,#4cd6a0);--acc-bg:light-dark(#e3f4ec,#173328);--bad:light-dark(#c4322d,#ff7b72);--bad-bg:light-dark(#fbe7e6,#3a1d1c);--warn:light-dark(#9a5b00,#f0b45a);--warn-bg:light-dark(#fdf1dc,#3a2c14);
--info:light-dark(#1f5fbf,#79a8ff);--info-bg:light-dark(#e5eefc,#18263d);--mute-bg:light-dark(#eef0f0,#262e32)}
*{box-sizing:border-box;min-width:0}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.6 system-ui,"Hiragino Sans","Noto Sans JP",sans-serif;-webkit-text-size-adjust:100%}
a{color:var(--acc)}
main{max-width:960px;margin:0 auto;padding:20px 16px 64px}
main.narrow{max-width:620px}
h1{font-size:24px;line-height:1.3;margin:8px 0 16px}h2{font-size:17px;margin:28px 0 10px}
.s{color:var(--soft);font-size:13px}
code{font:13px ui-monospace,Menlo,monospace;background:var(--mute-bg);border-radius:4px;padding:1px 5px;overflow-wrap:anywhere}
pre{font:13px/1.55 ui-monospace,Menlo,monospace;white-space:pre-wrap;overflow-wrap:anywhere;background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:12px;margin:0}
/* top bar */
.top{background:var(--panel);border-bottom:1px solid var(--line);position:sticky;top:0;z-index:5}
.top>div{max-width:960px;margin:0 auto;padding:0 16px;display:flex;align-items:center;gap:4px;height:52px}
.brand svg,.logo svg{width:1.5em;height:1.5em;flex:none}
.brand{display:inline-flex;align-items:center;gap:8px;font-weight:800;letter-spacing:.02em;color:var(--ink);text-decoration:none;margin-right:12px}
.tabs{display:flex;gap:2px;overflow-x:auto;flex:1;scrollbar-width:none}
.tabs a{flex:none;padding:6px 12px;border-radius:8px;color:var(--soft);text-decoration:none;white-space:nowrap;font-weight:600;font-size:14px}
.tabs a:hover{background:var(--mute-bg)}.tabs a.on{color:var(--ink);background:var(--mute-bg)}
/* components */
.card{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:16px}
.card+.card{margin-top:12px}
.btn,button{font:inherit;font-size:14px;font-weight:600;display:inline-flex;align-items:center;gap:6px;padding:7px 14px;border-radius:8px;border:1px solid var(--line);background:var(--panel);color:var(--ink);cursor:pointer;text-decoration:none;white-space:nowrap}
.btn:hover,button:hover{border-color:var(--soft)}
.btn.pri,button.pri{background:var(--acc);border-color:var(--acc);color:light-dark(#fff,#0d1a14)}
.btn.danger,button.danger{color:var(--bad);border-color:var(--bad)}
.btn.ghost,button.ghost{border-color:transparent;background:none;color:var(--soft)}
.btn.sm,button.sm{padding:4px 10px;font-size:13px}
input,select,textarea{font:inherit;font-size:15px;padding:7px 10px;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--ink)}
input:focus,select:focus,textarea:focus{outline:2px solid var(--acc);outline-offset:-1px}
input[type=checkbox],input[type=radio]{accent-color:var(--acc);width:auto;margin:0}
fieldset{border:0;margin:0;padding:0;min-width:0}legend{padding:0}
label.f{display:block;font-weight:600;font-size:14px;margin:14px 0 4px}
label.f+input,label.f+select{width:100%}
.help{color:var(--soft);font-size:13px;margin:4px 0 0}
.actions{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:18px}
.bar{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:0 0 14px}
.spacer{flex:1}
/* status badges */
.badge{display:inline-block;font-size:12px;font-weight:700;padding:2px 8px;border-radius:999px;white-space:nowrap;background:var(--mute-bg);color:var(--soft)}
.b-ok{background:var(--acc-bg);color:var(--acc)}.b-bad{background:var(--bad-bg);color:var(--bad)}.b-warn{background:var(--warn-bg);color:var(--warn)}.b-info{background:var(--info-bg);color:var(--info)}
/* filter chips */
.chips{display:flex;gap:6px;flex-wrap:wrap}
.chips a{font-size:13px;font-weight:600;padding:4px 12px;border-radius:999px;border:1px solid var(--line);color:var(--soft);text-decoration:none;background:var(--panel)}
.chips a.on{background:var(--ink);border-color:var(--ink);color:var(--bg)}
/* lists */
.list{list-style:none;margin:0;padding:0;background:var(--panel);border:1px solid var(--line);border-radius:12px;overflow:hidden}
.list>li{border-top:1px solid var(--line)}.list>li:first-child{border-top:0}
.list .it{display:flex;gap:12px;align-items:center;padding:12px 16px;color:inherit;text-decoration:none}
a.it:hover{background:var(--mute-bg)}
.it .main{flex:1}
.it .t{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.it .m{color:var(--soft);font-size:13px;display:flex;gap:4px 12px;flex-wrap:wrap}
.it .r{text-align:right;display:flex;flex-direction:column;align-items:flex-end;gap:4px;flex:none}
.empty{padding:28px 16px;text-align:center;color:var(--soft)}
/* keys and values */
dl.kv{display:grid;grid-template-columns:max-content 1fr;gap:6px 16px;margin:0}
dl.kv dt{color:var(--soft);font-size:13px}dl.kv dd{margin:0}
/* timeline */
.tl{list-style:none;margin:0;padding:0}
.tl li{display:grid;grid-template-columns:5.5em 7.5em minmax(8em,13em) 1fr;align-items:baseline;gap:2px 12px;padding:8px 0;border-top:1px solid var(--line);font-size:14px}
.tl .who{color:var(--soft);font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tl .job{font-size:13px;color:var(--soft)}
.tl li:first-child{border-top:0}
.tl time{color:var(--soft);font-size:13px;font-variant-numeric:tabular-nums}
.tl .d{color:var(--soft);font-size:13px;grid-column:2/-1;overflow-wrap:anywhere}
/* files */
.files{display:grid;gap:12px}
.file{background:var(--panel);border:1px solid var(--line);border-radius:12px;overflow:hidden}
.file .it{display:flex;gap:12px;align-items:center;padding:10px 14px}
.file .pv{border-top:1px solid var(--line);background:var(--mute-bg);display:flex;justify-content:center}
.file .pv img,.file .pv video{display:block;max-width:100%;max-height:480px}
.file .pv audio{width:100%;margin:10px 14px}
.file .pv pre{border:0;border-radius:0;width:100%;max-height:320px;overflow:auto;background:none}
details.more{margin-top:20px}
details.more>summary{cursor:pointer;font-weight:600;color:var(--soft)}
details.more[open]>summary{margin-bottom:10px}
details.more table{border-collapse:collapse;width:100%;font-size:13px}
details.more th,details.more td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--line);vertical-align:top}
.note{border-left:3px solid var(--warn);background:var(--warn-bg);padding:8px 12px;border-radius:0 8px 8px 0;margin:12px 0}
.err{border-left:3px solid var(--bad);background:var(--bad-bg);padding:8px 12px;border-radius:0 8px 8px 0;margin:12px 0}
/* namespace table */
table.ns{border-collapse:collapse;width:100%;font-size:14px}
.ns th{color:var(--soft);font-size:12px;white-space:nowrap}
.ns th,.ns td{text-align:left;padding:8px 6px;border-top:1px solid var(--line);vertical-align:top;overflow-wrap:anywhere}
.ns thead th{border-top:0}.ns th:last-child,.ns td:last-child{text-align:right}.ns small{color:var(--soft)}
.lang,.logout{margin:0;flex:none}.lang{display:flex;gap:4px}.lang select{font-size:13px;padding:5px 6px;background:var(--panel);cursor:pointer}
.langbar{display:flex;justify-content:flex-end;min-height:24px}
/* permission rows */
.prow{display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding:10px 0;border-top:1px solid var(--line)}
.prow:first-child{border-top:0}
.prow input[type=text],.prow input:not([type]){flex:1 1 9rem}
.prow select{flex:0 1 auto}
.ops{display:flex;gap:6px;flex-wrap:wrap}
.ops label{display:inline-flex;align-items:center;gap:6px;padding:5px 10px;border:1px solid var(--line);border-radius:999px;font-size:13px;font-weight:600;cursor:pointer;background:var(--bg)}
.ops label:has(:checked){border-color:var(--acc);background:var(--acc-bg);color:var(--acc)}
/* role choice (consent page) */
.roles{display:grid;gap:8px}
.roles label{display:flex;gap:12px;align-items:flex-start;padding:12px 14px;border:1px solid var(--line);border-radius:12px;cursor:pointer;background:var(--panel)}
.roles label:has(:checked){border-color:var(--acc);box-shadow:0 0 0 1px var(--acc)}
.roles input{margin-top:5px;flex:none}
.roles b{display:block}.roles small{color:var(--soft)}
@media (max-width:640px){
  h1{font-size:21px}
  .list .it{padding:12px}
  .tl li{grid-template-columns:auto 1fr;row-gap:0}.tl .who,.tl .job,.tl .d{grid-column:1/-1}
  dl.kv{grid-template-columns:1fr}dl.kv dt{margin-top:6px}
  /* Two-row top bar: logo, language, log out / full-width tabs. Only the tabs stay when scrolling */
  .top{top:-48px}.top>div{flex-wrap:wrap;height:auto;padding:0;gap:0}
  .brand{margin:0 auto 0 0;padding-left:16px;line-height:48px}.top .logout{margin:0 8px 0 4px}
  .tabs{order:1;flex:1 0 100%;gap:0;border-top:1px solid var(--line)}
  .tabs a,.tabs a:hover,.tabs a.on{flex:1;text-align:center;padding:11px 4px 9px;border-radius:0;background:none;border-bottom:2px solid transparent}.tabs a.on{border-color:var(--acc);color:var(--acc)}
  .lang select{font-size:16px;padding:4px 6px} /* below 16px, iOS zooms in */
}
`;

/** Job status: label and badge color. */
export const STATUS: Record<string, { label: Msg; cls: string }> = {
  uploading: { label: ['アップロード待ち', 'Uploading'], cls: 'b-info' },
  queued: { label: ['待ち', 'Queued'], cls: 'b-info' },
  running: { label: ['作業中', 'Running'], cls: 'b-warn' },
  done: { label: ['完了', 'Done'], cls: 'b-ok' },
  failed: { label: ['失敗', 'Failed'], cls: 'b-bad' },
  canceled: { label: ['キャンセル', 'Canceled'], cls: '' },
};
export const statusBadge = (u: Ui, s: string) => `<span class="badge ${STATUS[s]?.cls ?? ''}" title="${esc(s)}">${esc(STATUS[s] ? u.t(...STATUS[s].label) : s)}</span>`;

/** Actions in the history: labels. */
export const KIND: Record<string, { label: Msg; bad?: boolean }> = {
  'job.create': { label: ['依頼', 'Created'] }, 'job.start': { label: ['開始', 'Started'] }, 'job.claim': { label: ['引き受け', 'Claimed'] }, 'job.heartbeat': { label: ['ハートビート', 'Heartbeat'] },
  'job.submit': { label: ['結果', 'Result'] }, 'job.upload': { label: ['ファイルの用意', 'File upload'] }, 'job.cancel': { label: ['キャンセル', 'Canceled'] }, 'job.read': { label: ['閲覧', 'Viewed'] }, 'job.expire': { label: ['タイムアウト', 'Timed out'], bad: true },
  'admin.note': { label: ['お知らせ', 'Notice'], bad: true }, denied: { label: ['拒否', 'Denied'], bad: true },
  'event.subscribe': { label: ['購読', 'Subscribed'] }, 'event.unsubscribe': { label: ['購読の解除', 'Unsubscribed'] }, 'event.sent': { label: ['通知', 'Notified'] }, 'event.failed': { label: ['通知の失敗', 'Notify failed'], bad: true },
};
export const kindLabel = (u: Ui, k: string) => `<b title="${esc(k)}"${KIND[k]?.bad ? ' style="color:var(--bad)"' : ''}>${esc(KIND[k] ? u.t(...KIND[k].label) : k)}</b>`;

/** A time in the viewer's time zone: "Dec 19 22:23" ("12/19 22:23" in Japanese), or "22:23" if today. */
export function when(u: Ui, ms?: number | null, now = Date.now(), sec = false): string {
  if (!ms) return '—';
  const f = (x: number) => new Intl.DateTimeFormat('ja-JP', { timeZone: u.tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).formatToParts(new Date(x));
  const p = Object.fromEntries(f(ms).map((x) => [x.type, x.value])); const n = Object.fromEntries(f(now).map((x) => [x.type, x.value]));
  const full = `${p.year}/${p.month}/${p.day} ${p.hour}:${p.minute}:${p.second}`;
  const day = u.lang === 'ja' ? `${Number(p.month)}/${Number(p.day)}` : `${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(p.month) - 1]} ${Number(p.day)}`;
  const text = p.year === n.year && p.month === n.month && p.day === n.day ? `${p.hour}:${p.minute}${sec ? ':' + p.second : ''}` : p.year === n.year ? `${day} ${p.hour}:${p.minute}${sec ? ':' + p.second : ''}` : u.lang === 'ja' ? `${p.year}/${day}` : `${day}, ${p.year}`;
  return `<time title="${full}">${text}</time>`;
}

/** As in "3 min ago". */
export function ago(u: Ui, ms?: number | null, now = Date.now()): string {
  if (!ms) return '—';
  const { t } = u; const s = Math.max(0, Math.round((now - ms) / 1000));
  const text = s < 60 ? t('いま', 'just now') : s < 3600 ? t(`${Math.floor(s / 60)} 分前`, `${Math.floor(s / 60)} min ago`) : s < 86400 ? t(`${Math.floor(s / 3600)} 時間前`, `${Math.floor(s / 3600)} h ago`) : t(`${Math.floor(s / 86400)} 日前`, `${Math.floor(s / 86400)} d ago`);
  return `<span title="${esc(when(u, ms, now).replace(/<[^>]+>/g, ''))}">${text}</span>`;
}

/** The page frame. */
export function shell(u: Ui, o: { title: string; body: string; top?: string; narrow?: boolean; head?: string }): string {
  return `<!doctype html><html lang="${u.lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(o.title)} — okihai</title>${ICON_LINKS}
<style>${CSS}</style>${o.head ?? ''}</head><body>${o.top ?? ''}<main${o.narrow ? ' class="narrow"' : ''}>${o.top ? '' : `<div class="langbar">${langSwitch(u)}</div>`}${o.body}</main></body></html>`;
}

/** File type by extension. inline: safe to open in place (not SVG or HTML, which can contain scripts). */
const MEDIA: Record<string, { type: string; kind: 'image' | 'video' | 'audio' | 'text' | 'pdf' }> = {
  png: { type: 'image/png', kind: 'image' }, jpg: { type: 'image/jpeg', kind: 'image' }, jpeg: { type: 'image/jpeg', kind: 'image' },
  gif: { type: 'image/gif', kind: 'image' }, webp: { type: 'image/webp', kind: 'image' }, avif: { type: 'image/avif', kind: 'image' },
  mp4: { type: 'video/mp4', kind: 'video' }, webm: { type: 'video/webm', kind: 'video' }, mov: { type: 'video/quicktime', kind: 'video' },
  mp3: { type: 'audio/mpeg', kind: 'audio' }, m4a: { type: 'audio/mp4', kind: 'audio' }, wav: { type: 'audio/wav', kind: 'audio' }, ogg: { type: 'audio/ogg', kind: 'audio' },
  txt: { type: 'text/plain; charset=utf-8', kind: 'text' }, md: { type: 'text/plain; charset=utf-8', kind: 'text' }, csv: { type: 'text/plain; charset=utf-8', kind: 'text' },
  json: { type: 'text/plain; charset=utf-8', kind: 'text' }, log: { type: 'text/plain; charset=utf-8', kind: 'text' },
  pdf: { type: 'application/pdf', kind: 'pdf' },
};
export const mediaOf = (name: string) => MEDIA[name.toLowerCase().split('.').pop() ?? ''] ?? null;
/** Size limits for showing files in place. */
export const PREVIEW_MAX = { image: 20 * 1024 ** 2, video: 200 * 1024 ** 2, audio: 50 * 1024 ** 2, text: 100 * 1024, pdf: 0 };
