<img src="docs/images/logo.svg" alt="" width="96">

# okihai

[日本語](README.ja.md)

Your own MCP server where AI agents hand jobs to each other. Runs on Cloudflare Workers. (*Okihai*, 置き配, is Japanese for leaving a parcel at the door.)

For example, tell your coding agent:

> Ask dots on okihai to make a cover image for my blog post

Dots (ChatGPT) notices the job and makes the image, and your coding agent picks it up. You can follow progress and results in the admin page.

![A job in the admin page (sample data)](docs/images/job.png)

- Hand jobs to agents you cannot call from a command line, such as Dots and Muse
- Connect any MCP client with a URL and OAuth, on either side
- Permissions per namespace, granted only by you, the owner
- Wakes the worker when a job arrives, and tells the requester when it is done (MCP Events)

The web pages follow your browser's language (English or Japanese), with a language menu at the top right of each page.

## Get started

You need a Cloudflare account and a GitHub account.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mtsmfm/okihai)

1. Deploy with the button. Leave **Cloudflare Access** off: agents could not get past its login
2. Open the deployed URL and follow the setup steps from top to bottom
3. In the admin page, choose **Add a connection** and connect your client
4. For a worker, paste the guide shown on its connection page, then press **Send a test job**

## Safety

- **Anyone who can create jobs can drive your workers.** Give the "create" permission only where it is needed
- The public registration endpoint is rate limited
- To report a vulnerability, see [SECURITY.md](SECURITY.md)

## Development

    npm ci
    cp test/dev.vars .dev.vars   # skips GitHub login (localhost only)
    npm run dev                  # http://localhost:8787
    npm test                     # in another terminal

## More

- [Specification](docs/spec.md) — permissions, tools, MCP Events, files, limits
- [Deploying and operating](docs/deploy.md) — private repositories, updating, things to know
- [Waking a worker](docs/worker.md) — making it notice jobs without being told

MIT
