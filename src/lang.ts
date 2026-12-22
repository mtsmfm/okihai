// Language of the web pages (Japanese or English): the cookie with the chosen language, else the browser's. Texts are written side by side where they are used, as t(ja, en).
// MCP tool descriptions and errors are read by AI, so they are English only.
export type Lang = 'ja' | 'en';
export type Msg = readonly [ja: string, en: string];
export interface Ui { lang: Lang; tz: string; here: string | null; t: (ja: string, en: string) => string }

const COOKIE = 'okihai-lang';
export function langOf(req: Request): Lang {
  const c = /(?:^|;\s*)okihai-lang=(ja|en)(?:;|$)/.exec(req.headers.get('cookie') ?? '')?.[1];
  if (c) return c as Lang;
  const wants = (req.headers.get('accept-language') ?? '').split(',').map((x, i) => {
    const [tag, ...p] = x.trim().toLowerCase().split(';'); const q = Number(p.find((s) => s.trim().startsWith('q='))?.trim().slice(2) ?? 1);
    return { lang: tag.split('-')[0], q: Number.isFinite(q) ? q : 0, i };
  }).filter((x) => x.q > 0).sort((a, b) => b.q - a.q || a.i - b.i);
  return wants.find((x) => x.lang === 'ja' || x.lang === 'en')?.lang === 'ja' ? 'ja' : 'en';
}

export function uiOf(req: Request): Ui {
  const lang = langOf(req); const u = new URL(req.url);
  let tz = String((req as { cf?: { timezone?: unknown } }).cf?.timezone ?? 'Asia/Tokyo'); // the viewer's time zone (Cloudflare derives it from the IP address)
  try { new Intl.DateTimeFormat('en', { timeZone: tz }); } catch { tz = 'UTC'; }
  // Only go back to pages that are safe to reload (not the result of a POST, nor /callback)
  const here = req.method === 'GET' && u.pathname !== '/callback' && u.pathname !== '/admin/login' ? u.pathname + u.search : null;
  return { lang, tz, here, t: (ja, en) => (lang === 'ja' ? ja : en) };
}

// Switches as soon as a language is chosen. The admin pages allow no other script, so the CSP lets this one line through by hash (change both together; the e2e test checks it)
const LANG_JS = "document.getElementById('lang').onchange=(e)=>e.target.form.submit()";
export const LANG_JS_CSP = "'sha256-zNvxWwoupUOnniSrTZSyoflmkO1mwTuG3Iv+YIybnxg='";

/** The language menu at the top right. Shows a button when scripts do not run. */
export function langSwitch(u: Ui): string {
  if (!u.here) return '';
  const back = u.here.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
  const opt = (v: Lang, name: string) => `<option value="${v}" lang="${v}"${u.lang === v ? ' selected' : ''}>${name}</option>`;
  return `<form class="lang" action="/lang"><input type="hidden" name="back" value="${back}"><select id="lang" name="to" aria-label="Language / 言語" autocomplete="off">${opt('ja', '日本語')}${opt('en', 'English')}</select><noscript><button class="sm">OK</button></noscript></form><script>${LANG_JS}</script>`;
}

/** GET /lang?to=en&back=/admin: remember the language and go back to the page (same origin only). */
export function setLang(req: Request): Response {
  const u = new URL(req.url); const to = u.searchParams.get('to');
  let back = '/';
  try { const b = new URL(u.searchParams.get('back') ?? '/', u.origin); if (b.origin === u.origin) back = b.pathname.replace(/^\/+/, '/') + b.search; } catch { /* to the top page */ }
  const h = new Headers({ location: back, 'cache-control': 'no-store' });
  if (to === 'ja' || to === 'en') h.set('set-cookie', `${COOKIE}=${to}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000${u.protocol === 'https:' ? '; Secure' : ''}`);
  return new Response(null, { status: 302, headers: h });
}
