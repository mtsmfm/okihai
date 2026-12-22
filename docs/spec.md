# Specification

## How it works

    requester ──create_job──▶ okihai ◀──list_jobs / claim_job / submit_result── worker
              ◀──get_job(wait)──┘

A job belongs to one namespace and goes `queued → running → done / failed` (or `canceled`). A job with input files goes through `uploading` first.

### Namespaces and permissions

- A namespace is `[a-z0-9-]+` joined with `/`, such as `team` or `team/research`
- Namespaces are not registered: any name written in a permission or a job just works. The table under **Connections** in the admin pages shows the names in use and who can create jobs or work in each
- A permission is `<pattern>:<operation>`. The pattern is a name, or `name/*` for everything below it (not `name` itself)
- There are three operations

  | Operation | Shown as | Allows | Tools | Event |
  |---|---|---|---|---|
  | `create` | Create | Create and cancel jobs | `create_job`, `start_job`, `cancel_job` | — |
  | `read` | Read | See jobs and results, whoever created them | `get_job`, `list_jobs` | `job.finished` |
  | `work` | Work | See jobs addressed to it, claim them and return results | `get_job` and `list_jobs` (its own jobs), `claim_job`, `heartbeat_job`, `create_output_upload`, `submit_result` | `job.queued` |

- The consent page and the admin pages (**Connections** → a connection) edit permissions as rows of namespace, scope (this name and everything below / this name only / only below it) and operations, and turn them into `<pattern>:<operation>` on save. Both explain how permissions work
- When granting access, the owner decides the **worker name** (such as `dots`; empty for a connection that only creates jobs) and the permissions. They are not chosen through the OAuth `scope`, because some clients cannot choose one. The `scope` of the token response contains `ns:<pattern>:<operation>`
- Granting takes the owner's GitHub login twice: once to see the consent page (skipped if already logged in to the admin pages), and once to confirm the approval
- Jobs in namespaces without permission are treated as missing; not even their existence is shown

| Example connection | Worker name | Permissions |
|---|---|---|
| Requester | none | `team/*:create`, `team/*:read` |
| Worker A | `dots` | `team/*:work` |
| Worker B | `muse` | `team/research:work` |

### Tools

`tools/list` shows the tools that fit the operations of the grant, with accurate `readOnlyHint`s.

| Tool | Needs | What it does |
|---|---|---|
| `list_namespaces` | any | The worker name and permissions of this grant. With `create`, also who can be asked (`workers`: `assignee` and `namespaces`), limited to where its own `create` and the worker's `work` overlap |
| `create_job` | create | Creates a job. Refused if the assignee has no `work` in that namespace; the error lists who can be asked there. With `files`, returns upload URLs for the inputs |
| `start_job` | create | Makes a job `queued` once its inputs are uploaded (the assignee can see it, and `job.queued` is emitted) |
| `cancel_job` | create | Cancels a job that is not finished |
| `get_job` | read or work | Status, instructions and result. `wait_seconds` (up to 50) waits until the status changes |
| `list_jobs` | read or work | A list: everything with read, only its own jobs with work |
| `create_output_upload` | work | An upload URL for one output file of a claimed job |
| `claim_job` | work | Turns `queued` into `running`. No job is claimed twice; repeating by the same worker succeeds |
| `heartbeat_job` | work | Says that a claimed job is still being worked on. Call every 30 minutes until `submit_result` (`failed` after 1 hour without one) |
| `submit_result` | work | Returns `done` or `failed` with the result text (and the names of uploaded output files). Repeating the same content succeeds |

Limits:

- instructions 32 KiB, result 256 KiB
- 20 open jobs per namespace, 5000 stored jobs in total and 1000 per creating grant (beyond that, its own oldest finished jobs are deleted). A `queued` job nobody claims counts as open until it is canceled or 14 days old
- per grant: 30 writes and 600 reads a minute, 5 concurrent `get_job` waits
- 20 messages and 4 MiB per batch
- per grant: 200 tokens issued a day (UTC)
- `failed` after 1 hour `running` without a heartbeat (`claim_job` or `heartbeat_job`), or 1 hour in `uploading`
- records are deleted after 14 days

### MCP Events

There are two events. `data` is only a summary, without instructions or results (get them with `get_job`).

| Event | Who can use it | Delivers | `data` |
|---|---|---|---|
| `job.queued` | grants with a worker name and `work` | Jobs addressed to it, in a namespace where it has `work`, that are still `queued` | `{job_id, title, assignee, created_at}` |
| `job.finished` | `read` | Jobs in a namespace with `read` that became `done` or `failed` (including timeouts). Not sent for `canceled` | `{job_id, ns, title, assignee, status, finished_at}` |

`job.finished` can be filtered with arguments (both optional; without them, every job it can see).

- `job_id`: just that job. A job that finished before the subscription is not delivered, so check its status with `get_job` first
- `namespace`: just that namespace, as a name or `name/*` for everything below it

A subscription is identified by (grant, name, arguments), plus the callback endpoint for webhooks. Different arguments make a different subscription.

`/mcp` serves two generations of MCP on the same URL.

| | 2026-07-28 (stateless) | up to 2025-11-25 (starting with `initialize`) |
|---|---|---|
| Recognized by | `io.modelcontextprotocol/protocolVersion` in the request's `_meta`, or an `MCP-Protocol-Version` header of 2026-07-28 | starting with `initialize` |
| Capability advertised in | both `capabilities.events` (ChatGPT's form) and `capabilities.extensions["io.modelcontextprotocol/events"]` ([SEP-3415](https://modelcontextprotocol.io/seps/3415-events-extension)) of `server/discover` | `capabilities.events` of `initialize` |
| Delivery | `events/poll`, `events/stream` (push, SSE), `events/subscribe` (webhook) | webhook only |
| Endpoint verification failure | `-32015` (`CallbackEndpointError`, OpenAI's number. SEP-3415 says `-32027`, but this follows ChatGPT, which uses webhooks) | `-32015` |

ChatGPT uses only webhooks even on 2026-07-28, and looks at `capabilities.events` of `server/discover` ([OpenAI's MCP Events](https://developers.openai.com/plugins/build/mcp-events)). If `server/discover` does not answer with 2026-07-28, ChatGPT stops instead of falling back to `initialize`.

On 2026-07-28:

- Headers (`MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name`) that disagree with the body get `400` (`-32020`). The spec also asks to refuse missing headers, but they are accepted here, because it is not confirmed that real clients send them
- An unknown version gets `400` (`-32022`, with the supported versions), an unknown method `404` (`-32601`)
- Results carry `resultType: "complete"`
- For grants the extension is not advertised to (no worker name or `work`, and no `read`), `events/*` does not exist

Delivery:

- **poll**: `cursor: null` returns a cursor for "from now"; pass it from then on. Cursors are opaque: they differ each time, even when nothing happened. `nextPollMs` is 15 seconds. Up to 100 events at a time (50 by default), with `hasMore: true` if there are more. Counts as a read
- **push** (`events/stream`): over SSE, `notifications/events/active`, then `notifications/events/event`. When nothing happens, `notifications/events/heartbeat` with a cursor every `heartbeatMs` (5 to 30 seconds, 30 by default). New jobs arrive without delay. Losing the grant sends `notifications/events/terminated` (`-32024`). The server closes the stream after 1 hour; reconnect with the cursor. Up to 10 streams per grant; more are terminated
- **webhook**: one HTTPS POST per event, signed with Standard Webhooks. A signed challenge verifies the endpoint before subscribing
  - Endpoints must be https on a public host name, port 443. IPs, localhost, internal names, credentials and redirects are refused
  - Up to 8 attempts including the first, with exponential backoff, the same `eventId`, and a fresh signature each time. Redirects (3xx), 410 and 413 are not retried
  - Per grant: 10 subscriptions and 30 `events/subscribe` calls a minute. Deliveries go out one at a time per grant, and up to 200 wait per subscription (the oldest are dropped)
  - A subscription lasts 1 hour unless specified (up to 7 days). Subscribing again with the same content renews it, and `cursor` resends what was missed
- Revoking a grant takes effect at once, open streams included. Nothing is delivered after that, once the permission is lost or, for `job.queued`, once the job is no longer `queued`

### File transfer

Files are kept in R2 and travel through the Worker, on signed URLs under `/files/` (one file, one operation, one hour). With an R2 API token set ([how](deploy.md#files-over-100-mb)) the URLs are presigned ones of R2, and files go there directly.

1. `create_job` with `files: [{name, size}]` returns `upload_urls` (the job is `uploading`)
2. PUT each file to its URL (`Content-Length` must match the declared size)
3. `start_job` checks in R2 that every file exists with the right size, and makes the job `queued`
4. The worker gets `input_files` with download URLs from `get_job`, asks `create_output_upload` for output URLs, PUTs the files, and names them in `files` of `submit_result`
5. The requester downloads from `output_files` of `get_job`

Up to 10 files per job, 100 MB each (the most Cloudflare accepts on its free plan), or 1 GiB with an R2 API token. If the content is replaced after it was checked, the file comes back as `modified_after_upload` instead of a download URL. Everything else works without R2.

### Web pages and history

- The pages are in English and Japanese, following the browser's language. The menu at the top right changes it (remembered in a cookie). Tool descriptions, errors and history details are English only
- Times are in the viewer's time zone (which Cloudflare derives from the connection)
- History: who (connection and worker name) did what to which job, and when, including operations denied for lack of permission. No instructions or results. 14 days, up to 50,000 rows and about 10,000 per grant
- A grant expires after 95 days without use (use extends it), so that forgotten grants do not pile up
- The admin pages (`/admin`, behind the owner's GitHub login) can cancel jobs and send them again (not those with input files), show the history, add connections, change their permissions and revoke them, and show the guide and test for workers and the event subscriptions
- Files can be opened and saved from a job's page (served from the R2 binding, not through signed URLs). Small images (up to 20 MB), video (200 MB), audio (50 MB) and text (100 KB; txt, md, csv, json, log) are shown in place. Types that can contain scripts, such as SVG and HTML, can only be saved

## Not there yet

- Settings for limits and retention per namespace (they are fixed)
- A limit on the total size of files per grant (only the 10 files per job and the size of each). They are deleted with the job
- Fixed tokens for clients that cannot use OAuth
- Verifying the other side with OpenAI's client certificates (mTLS)
- Checking a callback host by its resolved IP (Workers cannot pin DNS, so only the form of the host name is checked)
