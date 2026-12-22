# Waking a worker

**A worker that is only connected over MCP does not notice new jobs.** Tools only answer when called, so something else has to receive `job.queued` and wake the agent. There are two ways, depending on the client. Either way the agent then goes through `get_job` → `claim_job` → the work → `submit_result`.

| Client | Receives by | Wakes by | Example |
|---|---|---|---|
| Can subscribe to MCP Events | the client subscribes to `job.queued`, by webhook for example | the client's own event triggers | ChatGPT |
| Calls MCP tools one at a time and cannot subscribe | a resident script keeps `events/stream` (push) open | a hook or scheduler of its platform checks every few seconds | Muse |

In December 2026, both examples were confirmed to pick up a job and return it without being told, about 20 to 30 seconds after it was created.

The guide to paste is in the admin page: **Connections** → the connection. It comes with the URL, worker name and namespaces filled in.

## Things to know

- **Jobs queued before the subscription are not delivered as events.** Pick them up with `list_jobs(status: "queued")` on every start and reconnect
- **If waking fails, the job stays queued.** Only recording "woke it" cannot recover when the wake-up itself was lost (this has happened). Keep waking until `claim_job` succeeds, or check against `list_jobs(status: "queued")` regularly
- **There are two kinds of heartbeat.** Make the read timeout well above the heartbeat of `events/stream` (`heartbeatMs`, 30 seconds by default), for example 75 seconds; otherwise a quiet stream looks like a broken one. The job's `heartbeat_job` is separate: call it every 30 minutes after claiming, or the job becomes `failed` after 1 hour
- **On a 403, suspect the User-Agent before authentication.** Python's default User-Agent got a 403 (refused on Cloudflare's side)
- **A 2xx to a webhook only means "received".** Retries can repeat a notification, so read the job again with `get_job` and do the work only when `claim_job` succeeds
- When a worker is slow to react, look separately at the time until the event is in the queue, until the hook looks at it (the polling interval), and until the agent is awake. If the listener has stopped, nothing happens until it is restarted
