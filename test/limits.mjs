// Limits and isolation between connections: one connection, or someone with none, must not get in the way of the others.
// Uses only a namespace of its own (new for each run), so it can run at the same time as e2e.mjs
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { BASE, check, connect, done, nextIp, ownerCookie, waitFor } from './lib.mjs';

const V = '2026-07-28';
const NS = `sec-${Date.now().toString(36)}`;
const A = (path, init = {}) => fetch(`${BASE}${path}`, { redirect: 'manual', ...init, headers: { cookie: ownerCookie, ...(init.headers ?? {}) } });
const post = (path, data) => A(path, { method: 'POST', body: new URLSearchParams(data) });
const secret = 'whsec_' + randomBytes(32).toString('base64');
const received = []; let bigSent = 0, slowHits = 0;
const srv = http.createServer((req, res) => {
  let raw = ''; req.on('data', (c) => (raw += c)); req.on('end', () => {
    const body = JSON.parse(raw);
    if (req.url === '/big') { // an endless response
      const t = setInterval(() => { if (bigSent > 50e6) { clearInterval(t); res.end(); } else if (!res.writableNeedDrain) { res.write(Buffer.alloc(65536, 32)); bigSent += 65536; } }, 1);
      res.on('error', () => {}); res.on('close', () => clearInterval(t)); return;
    }
    if (body.type === 'verification') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ challenge: body.challenge })); }
    if (req.url === '/slow') { slowHits++; return void setTimeout(() => res.end(), 12_000); }
    received.push({ body }); res.end('ok');
  });
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const hook = `http://127.0.0.1:${srv.address().port}/hook`;
const sub = (c, extra = {}) => c.call('events/subscribe', { name: 'job.queued', arguments: {}, delivery: { mode: 'webhook', url: hook, secret }, ttlMs: 600000, ...extra });

nextIp();
const bigReg = await fetch(`${BASE}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'x'.repeat(20_000), redirect_uris: ['http://127.0.0.1:53682/callback'], token_endpoint_auth_method: 'none' }) });
check('register: a large body is refused', bigReg.status === 413, String(bigReg.status));
const secAsk = await connect('sec-ask', '', [`${NS}/*:create`, `${NS}/*:read`]);
const secW = await connect('sec-work', 'secw', [`${NS}/one:work`]);
const secW2 = await connect('sec-work2', 'secw2', [`${NS}/*:work`]);
const bigCall = await fetch(`${BASE}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${secAsk.token()}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { x: 'x'.repeat(5 * 1024 * 1024) } }) });
check('mcp: a very large body is refused', bigCall.status === 413, String(bigCall.status));
const hookAt = (path) => ({ delivery: { mode: 'webhook', url: new URL(path, hook).href, secret } });

const big = await sub(secW, hookAt('/big'));
check('subscribe: reads only the start of the verification response', big.error?.code === -32015 && bigSent < 20e6, `${bigSent} ${JSON.stringify(big)}`);
const askJob = (assignee, title) => secAsk.tool('create_job', { namespace: `${NS}/one`, assignee, title, instructions: 'x' });
check('webhook: slow and fast endpoints subscribe', (await sub(secW, hookAt('/slow'))).result && (await sub(secW2)).result);
received.length = 0;
for (let i = 0; i < 3; i++) await askJob('secw', `slow${i}`);
check('webhook: the slow endpoint is being called', await waitFor(() => slowHits >= 1, 5000));
await askJob('secw2', 'fast');
check('webhook: a slow endpoint does not delay another connection', await waitFor(() => received.some((x) => x.body.data.title === 'fast'), 4000));

const subCodes = (await Promise.all(Array.from({ length: 31 }, () => sub(secW2)))).map((x) => x.error?.code ?? 'ok');
check('subscribe: limited per minute', subCodes.includes(-32025), subCodes.join());

// Lists: only what canSee allows, decided in SQL
const seen = async (c, a = {}) => (await c.tool('list_jobs', a)).data.items?.map((x) => x.title).sort().join();
check('list: a worker sees only its own jobs', await seen(secW) === 'slow0,slow1,slow2' && await seen(secW2) === 'fast', `${await seen(secW)} / ${await seen(secW2)}`);
check('list: the requester sees all, and filters by a pattern', await seen(secAsk) === 'fast,slow0,slow1,slow2' && await seen(secAsk, { namespace: `${NS}/*` }) === 'fast,slow0,slow1,slow2' && await seen(secAsk, { namespace: `${NS}` }) === '' && await seen(secAsk, { namespace: 'se/*' }) === '');
const longNs = `${NS}/${'a'.repeat(50)}/*`; const longList = await secAsk.tool('list_jobs', { namespace: longNs });
check('list: a long pattern works', !longList.err && longList.data.items.length === 0, JSON.stringify(longList));

// A stream opened before the revocation gets nothing after it
const revSt = await fetch(`${BASE}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${secW2.token()}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': V, 'mcp-method': 'events/stream', 'mcp-name': 'job.queued' }, body: JSON.stringify({ jsonrpc: '2.0', id: 'rv', method: 'events/stream', params: { name: 'job.queued', arguments: {}, cursor: null, _meta: { 'io.modelcontextprotocol/protocolVersion': V, 'io.modelcontextprotocol/clientCapabilities': {} } } }) });
let stText = '', stEnded = false;
(async () => { const dec = new TextDecoder(); try { for await (const c of revSt.body) stText += dec.decode(c, { stream: true }); } catch { /* closed */ } stEnded = true; })();
await waitFor(() => stText.includes('events/active'));
const grants = await (await A('/admin/grants')).text();
const csrf = /name="csrf" value="([0-9a-f]+)"/.exec(grants)[1];
const secGrant = /href="\/admin\/grants\/([0-9a-f-]{36})" data-client="sec-work2"/.exec(grants)[1];
await post(`/admin/grants/${secGrant}/revoke`, { csrf });
check('revoke: an open stream ends at once', await waitFor(() => stEnded, 3000) && stText.includes('events/terminated') && !stText.includes('events/event'), stText.slice(-300));
check('revoke: saving an old edit page does not bring it back', (await post(`/admin/grants/${secGrant}/update`, { csrf, worker: 'secw2', perms: `${NS}/*:work` })).status === 404 && !!(await secW2.refresh()).error);
check('revoke: the worker can no longer be asked', (await askJob('secw2', 'gone')).err);

// A file replaced after it was checked (a presigned URL stays valid for a while)
const upJob = (await secAsk.tool('create_job', { namespace: `${NS}/one`, assignee: 'secw', title: 'swap', instructions: 'x', files: [{ name: 'a.txt', size: 5 }] })).data;
const upUrl = upJob.upload_urls[0].url;
await fetch(upUrl, { method: 'PUT', body: 'first' });
await secAsk.tool('start_job', { job_id: upJob.id });
const swapPage = async () => (await A(`/admin/jobs/${upJob.id}`)).text();
check('files: no warning before a swap', !(await swapPage()).includes('確認後に変わった'));
await fetch(upUrl, { method: 'PUT', body: 'other' });
const fileHref = `/admin/jobs/${upJob.id}/files/in/a.txt`;
check('files: a swapped file is flagged and not served', (await swapPage()).includes('確認後に変わった') && (await A(fileHref)).status === 404, String((await A(fileHref)).status));

srv.close();
done();
