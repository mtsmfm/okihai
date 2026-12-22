# Deploying and operating

You need a Cloudflare account and a GitHub account. Whichever way you deploy, decide the host name (the Worker name) first, and leave Cloudflare Access off: agents cannot get past its login. okihai has its own (only you can grant access).

## A: the "Deploy to Cloudflare" button

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mtsmfm/okihai)

The button copies the repository to your GitHub account, creates the Worker, Durable Object, KV namespace and R2 bucket, and deploys. It does not ask for secrets: the setup steps on the top page create them afterwards. The build command can stay empty. The copy needs a repository name that you do not use yet.

It only works with public repositories. To deploy your own fork with it, replace the URL with your repository.

## B: Git integration (Workers Builds, also for private repositories)

1. Create the bucket: `npx wrangler r2 bucket create okihai-files` (the first deploy fails without it). If you do not use files, remove `r2_buckets` from `wrangler.jsonc` instead
2. In Cloudflare, Workers & Pages → Connect to Git, and choose the repository (build: `npm ci && npm run typecheck`, deploy: `npx wrangler deploy`). The KV namespace is created on the first deploy

## C: from your computer (no Git integration)

    git clone https://github.com/mtsmfm/okihai && cd okihai
    npm ci
    npx wrangler login
    npx wrangler r2 bucket create okihai-files
    npx wrangler deploy

To update, run `git pull`, `npm ci` and `npx wrangler deploy`.

## Whichever way

The top page of the deployed URL (`https://<worker>.<subdomain>.workers.dev/`) shows the setup steps. They end with a .env to paste into **Variables and Secrets** in Cloudflare.

| Secret | Value |
|---|---|
| `OWNER_GITHUB_ID` | Numeric ID (not the username) of the GitHub account allowed to log in |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | A GitHub OAuth app whose callback URL is `<public URL>/callback` |
| `ADMIN_SESSION_SECRET` | Key that signs admin sessions: a random string of 32 characters or more (the setup steps generate one) |

Values that are too short, or placeholders such as `dummy`, count as not set, so that admin logins cannot be forged.

- **Decide the host name first.** Clients remember the token URL (`<public URL>/token`), so changing it means reconnecting them
- The public URL is taken from the request's origin, so workers.dev works as is. Only to pin a custom domain, add `PUBLIC_URL` to `vars` in `wrangler.jsonc`
- A lifecycle rule that deletes R2 objects after 14 days is a good backup (okihai also deletes them together with the job). To rename the bucket, change `bucket_name` in `wrangler.jsonc` (and the secret `R2_BUCKET_NAME`, if set)

## Files over 100 MB

File transfer needs no setup, up to 100 MB per file. For files up to 1 GiB, let agents exchange them with R2 directly: create an R2 API token with Object Read & Write for that bucket only, and set all four of these secrets. Agents then also need network access to `<account ID>.r2.cloudflarestorage.com`.

This also helps when an agent runs behind a proxy or sandbox that treats everything on your okihai address as MCP and blocks plain downloads (`/files/...`): files then travel on R2's address, which can be allowed separately.

| Secret | Value |
|---|---|
| `R2_BUCKET_NAME` | `okihai-files`, or your name for it |
| `R2_ACCOUNT_ID` | The 32 hex digits in the endpoint URL shown with the token |
| `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | The token's values (the secret is shown only once) |

## Updating a copy made by the button

The button makes a copy, so new versions do not reach you by themselves. In a clone of **your** repository:

    git remote add upstream https://github.com/mtsmfm/okihai   # first time only
    git fetch upstream
    git restore --source upstream/main --staged --worktree -- . ':!wrangler.jsonc'
    git diff upstream/main -- wrangler.jsonc                    # see below
    git commit -m "Update okihai" && git push

This replaces every file except `wrangler.jsonc`, which holds your own settings (names, IDs); any other changes you committed are overwritten. If the diff shows a setting that is new upstream, such as an entry in `migrations`, add it by hand before committing. The push deploys the update. Jobs, connections and secrets are kept.

## Operating

- **Registration floods**: anyone can call dynamic client registration (`/register`), and each call writes to KV. The free tier allows 1,000 KV writes a day, and once they are used up nobody can connect, and existing connections stop when their token expires. WAF rules cannot be applied to workers.dev, so the Worker itself refuses. The limits are part of `wrangler.jsonc`, so they also apply when you deploy with the button
  - Per client IP and minute: 10 for `/register`, 60 for `/authorize` and `/callback`, 120 for `/token` (Rate Limiting binding, approximate and per data center). Beyond that, `429` with `Retry-After`
  - `/register` is limited to 100 a day (UTC) in total, so changing IPs cannot use up KV either. Reaching the limit only refuses new connections that day (existing ones keep working) and leaves a line in the history. Change it with the variable `REGISTER_DAILY_LIMIT`. One registration can be up to 16 KB
  - The consent page (`/authorize`) writes nothing until the owner has logged in, and tokens are only issued to connections that still exist, up to 200 a day each
  - On a custom domain, a rate limiting rule in Cloudflare's WAF refuses requests before they reach the Worker
- **Admin session key**: set `ADMIN_SESSION_SECRET` (if missing or weak, the key is derived from `GITHUB_CLIENT_SECRET`). Sessions last 12 hours; logging out does not invalidate the cookie itself, which stays valid until then
- **Host names**: if both `workers.dev` and a custom domain are enabled, pin one with `PUBLIC_URL` (the admin pages redirect to that host only) and disable the other

## Security

- Only the owner (the GitHub account in `OWNER_GITHUB_ID`) can grant access. If `OWNER_GITHUB_ID` is missing, `0` or not a number, nobody can grant access or open the admin pages; it never means "anyone"
- **Anyone who can create jobs can drive the agents they are addressed to.** Give `create` only to the connections and namespaces that need it, and tell workers from the start to act only on jobs received with `get_job` from okihai
- Permissions are checked on the server on every tool call
- Tokens and codes are never logged. Keep secrets only in Workers secrets
- `DEV_AUTH` skips the GitHub login for tests and works only on localhost. Do not set it in production anyway
