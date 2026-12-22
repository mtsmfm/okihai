import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider';
import type { Grant } from './grants';
import type { Env } from './mcp';

/** Revokes a grant. Deleting it from the board is what cuts off access: every request looks it up there, so leftover tokens are useless.
 *  Deleting the tokens as well is only tidying up, so a failure there does not undo the revocation. */
export async function revokeGrantFully(env: Env & { OAUTH_PROVIDER: OAuthHelpers }, g: Grant) {
  await env.BOARD.get(env.BOARD.idFromName('main')).grantRevoke(g.key);
  try {
    let cursor: string | undefined;
    do {
      const r = await env.OAUTH_PROVIDER.listUserGrants(g.userId, { cursor, limit: 100 });
      for (const og of r.items) if (og.metadata?.grantKey === g.key) await env.OAUTH_PROVIDER.revokeGrant(og.id, g.userId);
      cursor = r.cursor;
    } while (cursor);
  } catch (e) { console.error('deleting the tokens of a revoked grant failed', String((e as Error)?.message ?? e)); }
}
