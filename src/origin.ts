import type { Ui } from './lang';
import type { Env } from './mcp';

/** Skipping the login for tests works only on localhost, so a DEV_AUTH left in production has no effect. */
export function devAuth(env: { DEV_AUTH?: string }, request: Request): boolean {
  const h = new URL(request.url).hostname;
  return env.DEV_AUTH === '1' && (h === 'localhost' || h === '127.0.0.1' || h === '[::1]');
}

/** The owner's numeric GitHub ID. null if missing, not a number or "0" (then nobody can log in). */
export function ownerId(env: { OWNER_GITHUB_ID?: string }): string | null {
  const v = String(env.OWNER_GITHUB_ID ?? '').trim();
  return /^[1-9][0-9]*$/.test(v) ? v : null;
}

/** Why the login was denied (shown on the page). The ID is public on GitHub and shown only to the person who logged in. */
export function whyDenied({ t }: Ui, env: { OWNER_GITHUB_ID?: string }, uid: string | null): string {
  if (ownerId(env) === null) return t('OWNER_GITHUB_ID が未設定か、数字ではありません。Cloudflare のシークレットを確かめてください。', 'OWNER_GITHUB_ID is missing or not a number. Check the secrets in Cloudflare.');
  if (uid === null) return t('GitHub からユーザー情報を取れませんでした。GITHUB_CLIENT_ID と GITHUB_CLIENT_SECRET（とくに secret）が正しいか、OAuth アプリの callback URL がこの URL の /callback になっているかを確かめてください。', 'Could not get your user info from GitHub. Check GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET (the secret in particular), and that the callback URL of the OAuth app is /callback on this URL.');
  return t(`GitHub のユーザー ID ${uid} でログインしましたが、OWNER_GITHUB_ID と一致しません。ログインしたアカウントが違うか、OWNER_GITHUB_ID の値が違います。`, `You signed in as GitHub user ID ${uid}, which does not match OWNER_GITHUB_ID. Either the account or the value of OWNER_GITHUB_ID is wrong.`);
}

/** Public URL of this board (no trailing /): PUBLIC_URL if set, else the request's origin. */
export function publicBase(env: Pick<Env, 'PUBLIC_URL'>, request: Request): string {
  return (env.PUBLIC_URL?.trim() || new URL(request.url).origin).replace(/\/+$/, '');
}
