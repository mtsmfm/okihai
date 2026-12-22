import { OAuthError, OAuthProvider } from '@cloudflare/workers-oauth-provider';
import { authHandler } from './auth';
import { mcpFetch, type Env } from './mcp';

export { Board } from './board';
import { publicBase } from './origin';
import { serveFile } from './files';
import { icon } from './icon';
import { home } from './home';
import { setLang, uiOf } from './lang';
import { guard } from './limit';

const providers = new Map<string, OAuthProvider<Env>>();

// The public URL is not known before deploying (workers.dev), so it is built from the request's origin.
// PUBLIC_URL takes precedence if set, and requests on other host names are treated as the same issuer.
function make(base: string) {
  return new OAuthProvider<Env>({
    apiRoute: '/mcp',
    apiHandler: { fetch: (req: Request, e: Env, ctx: any) => mcpFetch(req, e, ctx) },
    defaultHandler: authHandler as any,
    authorizeEndpoint: `${base}/authorize`,
    tokenEndpoint: `${base}/token`, // never change this once deployed (clients remember it)
    clientRegistrationEndpoint: `${base}/register`,
    scopesSupported: ['offline_access'],
    clientIdMetadataDocumentEnabled: true, // clients that support CIMD (such as ChatGPT) prefer it; DCR keeps working
    clientIdMetadataDocumentFallback: false, // keep no copy in KV: anyone could use up the daily writes with documents of their own
    // Issuing tokens writes to KV: only for grants that still exist, and not without limit
    tokenExchangeCallback: async ({ props, env }: any) => {
      const refused = await (env as Env).BOARD.get((env as Env).BOARD.idFromName('main')).grantTokenRefusal(String(props?.grantKey));
      if (refused === 'revoked') throw new OAuthError('invalid_grant', { description: 'This connection was revoked' });
      if (refused) throw new OAuthError('temporarily_unavailable', { description: 'Too many tokens today', statusCode: 429, headers: { 'retry-after': '3600' } });
    },
    accessTokenTTL: 3600,
    refreshTokenTTL: 90 * 24 * 3600,
    refreshTokenIdleTTL: 90 * 24 * 3600,
    clientRegistrationTTL: 30 * 24 * 3600,
    resourceMetadata: {
      resource: `${base}/mcp`,
      authorization_servers: [base],
      bearer_methods_supported: ['header'],
      resource_name: 'okihai',
    },
  });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const base = publicBase(env, request);
    // RFC 9728 metadata at the root. The library handles this path itself and only serves the one ending in /mcp.
    // Some clients look at the root first, so return the same content here.
    const u = new URL(request.url);
    if (u.pathname === '/.well-known/oauth-protected-resource' && request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, HEAD, OPTIONS', 'access-control-allow-headers': '*', 'access-control-max-age': '86400' } });
    }
    if (u.pathname === '/.well-known/oauth-protected-resource' && (request.method === 'GET' || request.method === 'HEAD')) {
      return Response.json({ resource: `${base}/mcp`, authorization_servers: [base], bearer_methods_supported: ['header'], resource_name: 'okihai' },
        { headers: { 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=300' } });
    }
    if (u.pathname === '/' && (request.method === 'GET' || request.method === 'HEAD')) return home(uiOf(request), env, request);
    if (request.method === 'GET' || request.method === 'HEAD') { const i = icon(u.pathname); if (i) return i; }
    if (u.pathname === '/lang' && request.method === 'GET') return setLang(request);
    if (u.pathname.startsWith('/files/')) return serveFile(env, request);
    const passed = await guard(env, request);
    if (passed instanceof Response) return passed;
    let p = providers.get(base);
    if (!p) providers.set(base, (p = make(base)));
    return p.fetch(passed, env, ctx);
  },
};
