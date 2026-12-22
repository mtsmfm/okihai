// End-to-end tests against a local wrangler dev (DEV_AUTH=1). node test/e2e.mjs
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { BASE, b64u, check, connect, done, nextIp, ownerCookie, waitFor } from './lib.mjs';
// Clean up jobs from earlier runs and along the way. Uses its own connection, so its writes do not count against the tests (30 a minute)
async function drain() {
  for (let round = 0; round < 10; round++) {
    const jan = await connect('janitor', '', ['team/*:create', 'team/*:read']);
    const open = [];
    for (const st of ['uploading', 'queued', 'running']) open.push(...(await jan.tool('list_jobs', { status: st, limit: 200 })).data.items);
    if (!open.length) return;
    for (const j of open.slice(0, 25)) await jan.tool('cancel_job', { job_id: j.id });
  }
}
const boss = await connect('Team (okihai)', '', ['team/*:create', 'team/*:read']);
const dots = await connect('dots', 'dots', ['team/*:work']);
const muse = await connect('muse', 'muse', ['team/research:work']);
const other = await connect('other', '', ['elsewhere:create', 'elsewhere:read']);

// so that jobs left from the last run do not get in the way
await drain();
const init = await boss.call('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '0' } });
check('initialize', init.result?.serverInfo?.name === 'okihai');
const names = async (c) => (await c.call('tools/list')).result.tools.map((t) => t.name).sort().join(',');
check('boss tools: no claim/submit', !(await names(boss)).includes('claim_job'), await names(boss));
check('dots tools: no create', !(await names(dots)).includes('create_job'), await names(dots));

let r = await boss.tool('create_job', { namespace: 'team/research', assignee: 'dots', title: 't1', instructions: 'do it' });
check('create_job', !r.err && r.data.status === 'queued', JSON.stringify(r));
const id = r.data.id;
r = await boss.tool('create_job', { namespace: 'team/x', assignee: 'ghost', title: 't', instructions: 'x' });
check('create_job to non-worker rejected', r.err, JSON.stringify(r));
r = await boss.tool('create_job', { namespace: 'other-ns', assignee: 'dots', title: 't', instructions: 'x' });
check('create_job without perm rejected', r.err, JSON.stringify(r));

check('muse cannot see dots job', (await muse.tool('get_job', { job_id: id })).err);
check('other cannot see job', (await other.tool('get_job', { job_id: id })).err);
check('other list empty', (await other.tool('list_jobs', {})).data?.items?.length === 0);
check('dots list sees it', (await dots.tool('list_jobs', { status: 'queued' })).data?.items?.some((j) => j.id === id));
check('boss cannot claim', (await boss.tool('claim_job', { job_id: id })).err);
r = await dots.tool('submit_result', { job_id: id, status: 'done', result: 'early' });
check('submit before claim rejected', r.err, JSON.stringify(r));

const waiting = boss.tool('get_job', { job_id: id, wait_seconds: 10 });
r = await dots.tool('claim_job', { job_id: id });
check('claim', r.data?.status === 'running', JSON.stringify(r));
r = await dots.tool('claim_job', { job_id: id });
check('claim repeat ok', r.data?.status === 'running', JSON.stringify(r));
check('wait returns on claim', (await waiting).data?.status === 'running');
const waiting2 = boss.tool('get_job', { job_id: id, wait_seconds: 10 });
r = await dots.tool('submit_result', { job_id: id, status: 'done', result: 'finished' });
check('submit_result', r.data?.status === 'done', JSON.stringify(r));
r = await dots.tool('submit_result', { job_id: id, status: 'done', result: 'finished' });
check('submit repeat ok', !r.err, JSON.stringify(r));
const w2 = (await waiting2).data;
check('wait returns result', w2?.status === 'done' && w2.result_text === 'finished', JSON.stringify(w2));

r = await boss.tool('create_job', { namespace: 'team/research', assignee: 'muse', title: 'm', instructions: 'x' });
check('muse job create', !r.err, JSON.stringify(r));
check('dots cannot claim muse job', (await dots.tool('claim_job', { job_id: r.data.id })).err);
check('cancel', (await boss.tool('cancel_job', { job_id: r.data.id })).data?.status === 'canceled');
check('muse cannot work team/other', (await boss.tool('create_job', { namespace: 'team/other', assignee: 'muse', title: 'm', instructions: 'x' })).err);


// ---- MCP Events ----
const secretBytes = randomBytes(32);
const secret = 'whsec_' + secretBytes.toString('base64');
const received = []; // { headers, body, sigOk }
let mode = 'ok'; // ok | flaky | badchallenge
let flakyHits = 0;
const srv = http.createServer((req, res) => {
  let raw = ''; req.on('data', (c) => (raw += c)); req.on('end', () => {
    const h = req.headers; const body = JSON.parse(raw);
    const expect = 'v1,' + createHmac('sha256', secretBytes).update(`${h['webhook-id']}.${h['webhook-timestamp']}.${raw}`).digest('base64');
    const sigOk = h['webhook-signature'] === expect && Math.abs(Date.now() / 1000 - Number(h['webhook-timestamp'])) < 300;
    if (body.type === 'verification') {
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ challenge: mode === 'badchallenge' ? 'nope' : body.challenge }));
    }
    received.push({ h, body, sigOk });
    if (mode === 'flaky' && flakyHits++ < 1) { res.statusCode = 503; return res.end(); }
    res.end('ok');
  });
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const hook = `http://127.0.0.1:${srv.address().port}/hook`;
const sub = (c, extra = {}) => c.call('events/subscribe', { name: 'job.queued', arguments: {}, delivery: { mode: 'webhook', url: hook, secret }, ttlMs: 600000, ...extra });
// clean up midway, to stay under the limit of 20 open jobs

check('initialize advertises events for worker', (await dots.call('initialize', { protocolVersion: '2025-11-25' })).result.capabilities.events !== undefined);
const createOnly = await connect('create-only', '', ['team/*:create']);
check('initialize: no events for create-only', (await createOnly.call('initialize', { protocolVersion: '2025-11-25' })).result.capabilities.events === undefined);
check('initialize: events for a reader (job.finished)', (await boss.call('initialize', { protocolVersion: '2025-11-25' })).result.capabilities.events !== undefined);
check('events/list for worker', JSON.stringify((await dots.call('events/list', {})).result.events.map((e) => e.name)) === '["job.queued"]');
check('events/list for reader', JSON.stringify((await boss.call('events/list', {})).result.events.map((e) => e.name)) === '["job.finished"]');
check('events/list empty for create-only', (await createOnly.call('events/list', {})).result.events.length === 0);
check('subscribe forbidden for create-only', (await sub(boss)).error?.code === -32024);
check('subscribe: http non-local rejected', (await dots.call('events/subscribe', { name: 'job.queued', delivery: { mode: 'webhook', url: 'http://example.com/h', secret } })).error?.code === -32602);
check('subscribe: private ip rejected', (await dots.call('events/subscribe', { name: 'job.queued', delivery: { mode: 'webhook', url: 'https://10.0.0.1/h', secret } })).error?.code === -32602);
check('subscribe: bad secret rejected', (await sub(dots, { delivery: { mode: 'webhook', url: hook, secret: 'whsec_AAAA' } })).error?.code === -32602);
check('subscribe: unknown event', (await sub(dots, { name: 'nope' })).error?.code === -32023);
mode = 'badchallenge';
const badc = await sub(dots);
check('subscribe: failed challenge -> CallbackEndpointError (-32015)', badc.error?.code === -32015 && badc.error.data?.reason === 'challenge_failed', JSON.stringify(badc));
mode = 'ok';
const sr = await sub(dots);
check('subscribe ok', sr.result?.id?.startsWith('sub_') && sr.result.refreshBefore && sr.result.cursor !== undefined && sr.result.deliveryStatus?.active, JSON.stringify(sr));
const sr2 = await sub(dots);
check('subscribe refresh keeps id', sr2.result?.id === sr.result.id);

received.length = 0;
let j = (await boss.tool('create_job', { namespace: 'team/research', assignee: 'dots', title: 'ev1', instructions: 'SECRET-BODY' })).data;
check('webhook delivered', await waitFor(() => received.length >= 1));
const ev = received[0];
check('webhook signature valid', ev?.sigOk);
check('webhook headers', ev?.h['webhook-id'] === ev?.body.eventId && ev?.h['x-mcp-subscription-id'] === sr.result.id);
check('webhook payload', ev?.body.name === 'job.queued' && ev.body.data.job_id === j.id && ev.body.data.assignee === 'dots' && ev.body.cursor);
check('webhook does not carry instructions', !JSON.stringify(ev?.body).includes('SECRET-BODY'));

// jobs for muse do not reach the subscription of dots
const before = received.length;
await boss.tool('create_job', { namespace: 'team/research', assignee: 'muse', title: 'for-muse', instructions: 'x' });
await new Promise((r) => setTimeout(r, 1500));
check('no event for other worker', received.length === before);

await drain();
// Retry: 503 the first time, success the second (same eventId)
mode = 'flaky'; flakyHits = 0; received.length = 0;
j = (await boss.tool('create_job', { namespace: 'team/research', assignee: 'dots', title: 'ev2', instructions: 'x' })).data;
check('retry after 503 (same eventId)', await waitFor(() => received.length >= 2, 20000) && received[0].body.eventId === received[1].body.eventId && received[1].sigOk);
mode = 'ok';

// a canceled job is not sent
received.length = 0;
await dots.call('events/unsubscribe', { id: sr.result.id });
check('unsubscribe is idempotent', JSON.stringify((await dots.call('events/unsubscribe', { name: 'job.queued', arguments: {}, delivery: { mode: 'webhook', url: hook } })).result) === '{}');
await boss.tool('create_job', { namespace: 'team/research', assignee: 'dots', title: 'after-unsub', instructions: 'x' });
await new Promise((r) => setTimeout(r, 1500));
check('no delivery after unsubscribe', received.length === 0);

await drain();
// From review findings
const hostOf = (u) => u.replace('http://', 'https://');
check('subscribe: trailing-dot host rejected', (await dots.call('events/subscribe', { name: 'job.queued', delivery: { mode: 'webhook', url: 'https://localhost./h', secret } })).error?.code === -32602);
check('subscribe: non-443 port rejected', (await dots.call('events/subscribe', { name: 'job.queued', delivery: { mode: 'webhook', url: 'https://example.com:6379/h', secret } })).error?.code === -32602);
// Subscription limit: 12 at the same time
const par = await Promise.all(Array.from({ length: 12 }, (_, i) => dots.call('events/subscribe', { name: 'job.queued', delivery: { mode: 'webhook', url: `${hook}${i}`, secret } })));
check('subscription quota holds under concurrency', par.filter((r) => r.result).length === 10 && par.filter((r) => r.error?.code === -32025).length === 2, par.map((r) => r.error?.code ?? 'ok').join(','));
for (const r of par) if (r.result) await dots.call('events/unsubscribe', { id: r.result.id });
// Renewing a subscription with another secret verifies the endpoint again
const keep = await sub(dots);
mode = 'badchallenge';
const newSecret = 'whsec_' + randomBytes(32).toString('base64');
check('refresh with new secret re-verifies', (await dots.call('events/subscribe', { name: 'job.queued', delivery: { mode: 'webhook', url: hook, secret: newSecret } })).error?.code === -32015);
check('refresh with same secret needs no re-verify', !!(await sub(dots)).result);
mode = 'ok';
// can be removed with a differently written URL
const up = new URL(hook); const alt = `HTTP://${up.hostname.toUpperCase()}:${up.port}${up.pathname}`;
await dots.call('events/unsubscribe', { name: 'job.queued', arguments: {}, delivery: { mode: 'webhook', url: alt } });
received.length = 0;
await boss.tool('create_job', { namespace: 'team/research', assignee: 'dots', title: 'after-alt-unsub', instructions: 'x' });
await new Promise((r) => setTimeout(r, 1500));
check('unsubscribe by non-normalized URL works', received.length === 0);

// Resend with a cursor: subscribing again from the first cursor delivers the queued jobs
await dots.call('events/unsubscribe', { id: keep.result.id });
await boss.tool('create_job', { namespace: 'team/research', assignee: 'dots', title: 'replay-me', instructions: 'x' });
await new Promise((r) => setTimeout(r, 500));
received.length = 0;
const again = await sub(dots, { cursor: '0' });
check('resubscribe with cursor', !again.error, JSON.stringify(again));
check('replay delivers missed queued jobs', await waitFor(() => received.some((r) => r.body.data.title === 'replay-me')));
await dots.call('events/unsubscribe', { id: again.result.id });
// maxAgeMs: 0 means "resend nothing" (not everything)
received.length = 0;
const zero = await sub(dots, { cursor: '0', maxAgeMs: 0 });
await new Promise((r) => setTimeout(r, 1500));
check('maxAgeMs 0 replays nothing', !zero.error && received.length === 0, `${received.length} ${JSON.stringify(zero.error)}`);
await dots.call('events/unsubscribe', { id: zero.result?.id });


// ---- Files (the dev route, straight to the R2 binding) ----
await drain();
const body = Buffer.from('hello input file\n'.repeat(50));
const fj = await boss.tool('create_job', { namespace: 'team/research', assignee: 'dots', title: 'with-files', instructions: 'use the file', files: [{ name: 'in.txt', size: body.length }] });
check('create_job with files -> uploading + upload_urls', !fj.err && fj.data.status === 'uploading' && fj.data.upload_urls?.[0]?.url, JSON.stringify(fj));
const fid = fj.data.id;
check('worker cannot see uploading job', (await dots.tool('get_job', { job_id: fid })).err && !(await dots.tool('list_jobs', {})).data.items.some((j) => j.id === fid));
check('start_job before upload fails', (await boss.tool('start_job', { job_id: fid })).err);
check('bad file name rejected', (await boss.tool('create_job', { namespace: 'team/research', assignee: 'dots', title: 'x', instructions: 'x', files: [{ name: '../evil', size: 1 }] })).err);
check('too many files rejected', (await boss.tool('create_job', { namespace: 'team/research', assignee: 'dots', title: 'x', instructions: 'x', files: Array.from({ length: 11 }, (_, i) => ({ name: `f${i}`, size: 1 })) })).err);
const put = await fetch(fj.data.upload_urls[0].url, { method: 'PUT', body });
check('PUT input', put.ok, String(put.status));
check('dots cannot start_job (no create)', (await dots.tool('start_job', { job_id: fid })).err);
const st = await boss.tool('start_job', { job_id: fid });
check('start_job -> queued', st.data?.status === 'queued', JSON.stringify(st));
check('start_job repeat ok', (await boss.tool('start_job', { job_id: fid })).data?.status === 'queued');
check('claim files job', (await dots.tool('claim_job', { job_id: fid })).data?.status === 'running');
const gj = (await dots.tool('get_job', { job_id: fid })).data;
check('get_job has input_files with download_url', gj.input_files?.[0]?.name === 'in.txt' && gj.input_files[0].size === body.length && gj.input_files[0].download_url, JSON.stringify(gj));
check('download input matches', Buffer.from(await (await fetch(gj.input_files[0].download_url)).arrayBuffer()).equals(body));
const out = Buffer.from('RESULT-DATA');
check('output upload by non-assignee rejected', (await muse.tool('create_output_upload', { job_id: fid, name: 'o.bin', size: 1 })).err);
check('output upload bad name rejected', (await dots.tool('create_output_upload', { job_id: fid, name: 'a/b', size: 1 })).err);
const ou = await dots.tool('create_output_upload', { job_id: fid, name: 'out.bin', size: out.length });
check('create_output_upload', !ou.err && ou.data.url, JSON.stringify(ou));
check('submit before upload rejected', (await dots.tool('submit_result', { job_id: fid, status: 'done', result: 'r', files: ['out.bin'] })).err);
check('submit with undeclared file rejected', (await dots.tool('submit_result', { job_id: fid, status: 'done', result: 'r', files: ['nope.bin'] })).err);
await fetch(ou.data.url, { method: 'PUT', body: Buffer.from('short') });
check('submit with wrong size rejected', (await dots.tool('submit_result', { job_id: fid, status: 'done', result: 'r', files: ['out.bin'] })).err);
await fetch(ou.data.url, { method: 'PUT', body: out });
const sr3 = await dots.tool('submit_result', { job_id: fid, status: 'done', result: 'r', files: ['out.bin'] });
check('submit_result with files', sr3.data?.status === 'done', JSON.stringify(sr3));
const fin = (await boss.tool('get_job', { job_id: fid })).data;
check('requester gets output_files + input_files', fin.output_files?.[0]?.name === 'out.bin' && fin.input_files?.length === 1, JSON.stringify(fin));
check('download output matches', Buffer.from(await (await fetch(fin.output_files[0].download_url)).arrayBuffer()).equals(out));
check('other grant sees no job/files', (await muse.tool('get_job', { job_id: fid })).err);
const dl = fin.output_files[0].download_url; const tampered = (k, v) => { const u = new URL(dl); u.searchParams.set(k, v); return fetch(u); };
check('file URL: on this board, as a download', dl.startsWith(`${BASE}/files/ns/`) && (await fetch(dl)).headers.get('content-disposition')?.startsWith('attachment'));
check('file URL: a range', await (async () => { const x = await fetch(dl, { headers: { range: 'bytes=2-5' } }); return x.status === 206 && Buffer.from(await x.arrayBuffer()).equals(out.subarray(2, 6)); })());
check('file URL: a changed signature or expiry is refused', (await tampered('sig', '0'.repeat(64))).status === 403 && (await tampered('exp', String(Number(new URL(dl).searchParams.get('exp')) + 60))).status === 403 && (await tampered('exp', '1')).status === 403 && (await fetch(dl.split('?')[0])).status === 403);
check('file URL: only for its file and operation', (await fetch(dl.replace('/out/out.bin', '/out/other.bin'))).status === 403 && (await fetch(dl, { method: 'PUT', body: out })).status === 403 && (await fetch(ou.data.url)).status === 403);
check('file URL: only the declared size', (await fetch(ou.data.url, { method: 'PUT', body: 'short' })).status === 400 && (await fetch(ou.data.url.replace(/size=\d+/, 'size=5'), { method: 'PUT', body: 'short' })).status === 403);
check('file URL: no path traversal', [403, 404].includes((await fetch(`${BASE}/files/ns/../x`)).status) && (await fetch(`${BASE}/files/ns/a/jobs/..%2f..%2fx`)).status === 404);
check('file size: up to 100 MB', (await boss.tool('create_job', { namespace: fin.namespace ?? fin.ns, assignee: 'dots', title: 'big', instructions: 'x', files: [{ name: 'a.bin', size: 100_000_001 }] })).err);

// From review findings (files)
await drain();
// A grant with only create (no read) can still start and cancel its own jobs with files
const maker = await connect('maker', '', ['team/*:create']);
const mb = Buffer.from('maker-file');
const mj = await maker.tool('create_job', { namespace: 'team/research', assignee: 'dots', title: 'maker-job', instructions: 'x', files: [{ name: 'm.txt', size: mb.length }] });
check('create-only grant: create_job with files', !mj.err && mj.data.upload_urls, JSON.stringify(mj));
await fetch(mj.data.upload_urls[0].url, { method: 'PUT', body: mb });
check('create-only grant: start_job works', (await maker.tool('start_job', { job_id: mj.data.id })).data?.status === 'queued');
const mj2 = await maker.tool('create_job', { namespace: 'team/research', assignee: 'dots', title: 'maker-job2', instructions: 'x', files: [{ name: 'm2.txt', size: mb.length }] });
await fetch(mj2.data.upload_urls[0].url, { method: 'PUT', body: mb });
await maker.tool('start_job', { job_id: mj2.data.id });
const mj2dl = (await boss.tool('get_job', { job_id: mj2.data.id })).data.input_files[0].download_url;
check('file URL: works before the cancel', (await fetch(mj2dl)).status === 200);
check('create-only grant: cancel_job works', (await maker.tool('cancel_job', { job_id: mj2.data.id })).data?.status === 'canceled');
let gone = false;
for (let i = 0; i < 20 && !gone; i++) { await new Promise((r) => setTimeout(r, 500)); gone = (await fetch(mj2dl)).status === 404; }
check('cancel purges R2 objects', gone);
check('other grant cannot start my job', (await muse.tool('start_job', { job_id: mj.data.id })).err);
// A re-upload after confirmation (same size, different content) is noticed on download
const tj = await boss.tool('create_job', { namespace: 'team/research', assignee: 'dots', title: 'tamper', instructions: 'x', files: [{ name: 't.txt', size: 4 }] });
await fetch(tj.data.upload_urls[0].url, { method: 'PUT', body: Buffer.from('AAAA') });
await boss.tool('start_job', { job_id: tj.data.id });
await dots.tool('claim_job', { job_id: tj.data.id });
check('untampered input has download_url', !!(await dots.tool('get_job', { job_id: tj.data.id })).data.input_files[0].download_url);
await fetch(tj.data.upload_urls[0].url, { method: 'PUT', body: Buffer.from('BBBB') });
const tg = (await dots.tool('get_job', { job_id: tj.data.id })).data;
check('tampered input is flagged, no URL', tg.input_files[0].error === 'modified_after_upload' && !tg.input_files[0].download_url, JSON.stringify(tg.input_files));
check('confirmed output cannot be re-declared', await (async () => {
  const o = await dots.tool('create_output_upload', { job_id: tj.data.id, name: 'o.bin', size: 2 });
  await fetch(o.data.url, { method: 'PUT', body: Buffer.from('hi') });
  await dots.tool('submit_result', { job_id: tj.data.id, status: 'done', result: 'r', files: ['o.bin'] });
  return (await dots.tool('create_output_upload', { job_id: tj.data.id, name: 'o.bin', size: 2 })).err;
})());

// ---- Admin pages ----
const noauth = await fetch(`${BASE}/admin/jobs`, { redirect: 'manual' });
check('admin: unauthenticated -> login', noauth.status === 302 && noauth.headers.get('location') === '/admin/login');
const login = await fetch(`${BASE}/admin/login`, { redirect: 'manual' });
const ck = login.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
check('admin: dev login sets cookie', login.status === 302 && ck.includes('okihai-admin='));
const A = (path, init = {}) => fetch(`${BASE}${path}`, { redirect: 'manual', ...init, headers: { cookie: ck, ...(init.headers ?? {}) } });
const jobsPage = await (await A('/admin/jobs')).text();
check('admin: jobs list shows titles, not bodies', jobsPage.includes('ev1') && !jobsPage.includes('SECRET-BODY'));
const jobId = /\/admin\/jobs\/([0-9a-f-]{36})/.exec(jobsPage)?.[1];
const detail = await (await A(`/admin/jobs/${jobId}`)).text();
check('admin: job detail has timeline', detail.includes('job.create'));
// Files: open from the admin pages; small text is shown in place
const fdetail = await (await A(`/admin/jobs/${fid}`)).text();
const fIn = `/admin/jobs/${fid}/files/in/in.txt`;
check('admin: file link on job page', fdetail.includes(`href="${fIn}"`) && fdetail.includes(`href="/admin/jobs/${fid}/files/out/out.bin?download=1"`), fdetail.slice(0, 400));
check('admin: small text file previewed inline', fdetail.includes(`<pre>${body.toString()}</pre>`));
const fr = await A(fIn);
check('admin: file served inline with type', fr.status === 200 && fr.headers.get('content-type').startsWith('text/plain') && fr.headers.get('content-disposition').startsWith('inline') && fr.headers.get('content-security-policy').includes('sandbox') && Buffer.from(await fr.arrayBuffer()).equals(body), JSON.stringify([...fr.headers]));
const fo = await A(`/admin/jobs/${fid}/files/out/out.bin`);
check('admin: unknown type is a download', fo.headers.get('content-type') === 'application/octet-stream' && fo.headers.get('content-disposition').startsWith('attachment') && Buffer.from(await fo.arrayBuffer()).equals(out));
const frg = await A(fIn, { headers: { range: 'bytes=1-3' } });
check('admin: file range request', frg.status === 206 && frg.headers.get('content-range') === `bytes 1-3/${body.length}` && Buffer.from(await frg.arrayBuffer()).equals(body.subarray(1, 4)), String(frg.status) + ' ' + frg.headers.get('content-range'));
check('admin: missing file 404', (await A(`/admin/jobs/${fid}/files/in/nope.txt`)).status === 404 && (await A(`/admin/jobs/${fid}/files/in/..%2Fx`)).status === 404);
check('admin: file needs login', (await fetch(`${BASE}${fIn}`, { redirect: 'manual' })).status === 302);
check('admin: CSP allows same-origin media', (await A(`/admin/jobs/${fid}`)).headers.get('content-security-policy').includes("img-src 'self'"));
const csp = (await A('/admin/jobs')).headers.get('content-security-policy');
check('admin: CSP set', csp?.includes("default-src 'none'"));
const jobsScripts = [...(await (await A('/admin/jobs')).text()).matchAll(/<script>([\s\S]*?)<\/script>/g)];
const jsHash = async (x) => btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(x)))));
check('admin: only the language script may run', jobsScripts.length === 1 && csp.split('script-src ')[1] === `'sha256-${await jsHash(jobsScripts[0][1])}'`, csp);
const act = await (await A('/admin/activity')).text();
check('admin: activity has denied + claim + event.sent', act.includes('denied') && act.includes('job.claim') && act.includes('event.sent'));
check('admin: activity does not leak instructions', !act.includes('SECRET-BODY'));
const grantsHtml = await (await A('/admin/grants')).text();
check('admin: grants page', grantsHtml.includes('dots') && grantsHtml.includes('muse'));
const csrf = /name="csrf" value="([0-9a-f]+)"/.exec(grantsHtml)?.[1];
// find the grant key from its row in the list (by connection name)
const grantKey = (html, name) => new RegExp(`href="/admin/grants/([0-9a-f-]{36})" data-client="${name}"`).exec(html)?.[1];
const otherGrant = grantKey(grantsHtml, 'other');
const otherPage = await (await A(`/admin/grants/${otherGrant}`)).text();
const post = (path, data) => A(path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(data) });
check('admin: POST without csrf rejected', (await post(`/admin/grants/${otherGrant}/revoke`, {})).status === 403);
check('admin: POST with other origin rejected', (await A(`/admin/grants/${otherGrant}/revoke`, { method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ csrf }) })).status === 403);
check('admin: pages send same-origin referrer policy (so forms carry Origin)', (await A('/admin/grants')).headers.get('referrer-policy') === 'same-origin');
check('admin: Origin null from same origin accepted', (await A(`/admin/grants/${otherGrant}/update`, { method: 'POST', headers: { origin: 'null', 'sec-fetch-site': 'same-origin', 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ csrf, worker: '', perms: 'elsewhere:create\nelsewhere:read' }) })).status === 302);
check('admin: Origin null cross-site rejected', (await A(`/admin/grants/${otherGrant}/update`, { method: 'POST', headers: { origin: 'null', 'sec-fetch-site': 'cross-site', 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ csrf, worker: '', perms: 'elsewhere:read' }) })).status === 403);
check('admin: Origin null without Sec-Fetch-Site rejected', (await A(`/admin/grants/${otherGrant}/update`, { method: 'POST', headers: { origin: 'null', 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ csrf, worker: '', perms: 'elsewhere:read' }) })).status === 403);
check('admin: invalid perms rejected', (await post(`/admin/grants/${otherGrant}/update`, { csrf, worker: '', perms: 'bad perm' })).status === 400);
check('other had create_job', (await names(other)).includes('create_job'));
check('admin: grants page summarizes permissions', ['頼む', '見る', '引き受ける', 'の下だけ'].every((x) => grantsHtml.includes(x)));
check('admin: grant page has the editor', ['だれのジョブでも見る', 'name="row_ns_0"', 'いまできること', `action="/admin/grants/${otherGrant}/update"`].every((x) => otherPage.includes(x)), otherPage.slice(0, 300));
check('admin: worker grants are listed by worker name', grantsHtml.includes('data-client="dots"><div class="main"><div class="t">dots</div>') && grantsHtml.includes('クライアント: dots'));
check('admin: grant page 404 for unknown', (await A('/admin/grants/00000000-0000-0000-0000-000000000000')).status === 404);
const rowsPost = (pairs) => A(`/admin/grants/${otherGrant}/update`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams([['csrf', csrf], ...pairs]) });
r = await rowsPost([['worker', ''], ['row_ns_0', 'elsewhere'], ['row_scope_0', 'exact'], ['row_op_0', 'read'], ['row_ns_1', 'elsewhere'], ['row_scope_1', 'tree'], ['row_op_1', 'create'], ['row_op_1', 'read'], ['row_ns_2', ''], ['row_scope_2', 'tree']]);
check('admin: update via rows', r.status === 302, String(r.status));
check('admin: save redirects back to the grant', r.headers.get('location') === `/admin/grants/${otherGrant}?saved=1`, r.headers.get('location'));
const otherBlock = await (await A(`/admin/grants/${otherGrant}?saved=1`)).text();
check('admin: saved notice', otherBlock.includes('保存しました'));
check('admin: rows saved as tree (summary)', otherBlock.includes('elsewhere とその下すべて</b>: 頼む・見る') && /name="row_op_0" value="create" checked/.test(otherBlock) && /name="row_op_0" value="read" checked/.test(otherBlock) && !/name="row_op_0" value="work" checked/.test(otherBlock), otherBlock.slice(0, 1500));
check('admin: rows bad namespace rejected', (await rowsPost([['worker', ''], ['row_ns_0', 'Bad NS'], ['row_scope_0', 'tree'], ['row_op_0', 'read']])).status === 400);
check('admin: work without worker rejected', (await rowsPost([['worker', ''], ['row_ns_0', 'elsewhere'], ['row_scope_0', 'tree'], ['row_op_0', 'work']])).status === 400);
check('admin: no permissions rejected', (await rowsPost([['worker', ''], ['row_ns_0', 'elsewhere'], ['row_scope_0', 'tree']])).status === 400);
const upd = await post(`/admin/grants/${otherGrant}/update`, { csrf, worker: '', perms: 'elsewhere:read' });
check('admin: update perms', upd.status === 302);
check('perm change takes effect immediately', !(await names(other)).includes('create_job'), await names(other));
const conf = await (await A(`/admin/grants/${otherGrant}/revoke`)).text();
check('admin: revoke confirm page (no JS)', conf.includes('取り消す') && !conf.includes('onclick'));
const rev = await post(`/admin/grants/${otherGrant}/revoke`, { csrf });
check('admin: revoke', rev.status === 302);
const after = await fetch(`${BASE}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${other.token()}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
check('revoked grant gets 401', after.status === 401);

await drain();
// From review findings: recording denials, merging reads, cleaning up subscriptions
await boss.tool('create_job', { namespace: 'nowhere', assignee: 'dots', title: 'x', instructions: 'x' });
await boss.call('events/subscribe', { name: 'job.queued', delivery: { mode: 'webhook', url: 'https://example.com/h', secret } });
const act2 = await (await A('/admin/activity?kind=denied')).text();
check('audit: no-permission create is recorded', act2.includes('create: no permission'));
check('audit: forbidden events/subscribe is recorded', act2.includes('events/subscribe'));
const rj = (await boss.tool('create_job', { namespace: 'team/research', assignee: 'muse', title: 'readme', instructions: 'x' })).data;
for (let i = 0; i < 5; i++) await boss.tool('get_job', { job_id: rj.id });
const tl = await (await A(`/admin/jobs/${rj.id}`)).text();
check('audit: repeated reads are coalesced', (tl.match(/job\.read/g) ?? []).length === 1, String((tl.match(/job\.read/g) ?? []).length));
const tmp = await connect('tmp', 'tmp', ['team/research:work']);
const tmpSub = await tmp.call('events/subscribe', { name: 'job.queued', delivery: { mode: 'webhook', url: hook, secret } });
check('tmp subscribed', !!tmpSub.result?.id, JSON.stringify(tmpSub));
check('admin: subs lists tmp', (await (await A('/admin/subs')).text()).includes('tmp'));
const g2 = await (await A('/admin/grants')).text();
const tmpGrant = grantKey(g2, 'tmp');
await post(`/admin/grants/${tmpGrant}/revoke`, { csrf });
check('revoke purges subscriptions', !(await (await A('/admin/subs')).text()).includes('>tmp<'));
check('admin: non-form POST -> 400, not 500', (await A('/admin/logout', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status === 400);
// ---- OAuth details ----
for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
  const j = await (await fetch(`${BASE}${path}`)).json();
  check(`well-known ${path}`, j.resource === `${BASE}/mcp` && j.bearer_methods_supported?.[0] === 'header' && j.authorization_servers?.[0] === BASE, JSON.stringify(j));
}
const as = await (await fetch(`${BASE}/.well-known/oauth-authorization-server`)).json();
check('AS metadata: S256, none, refresh, iss', as.code_challenge_methods_supported?.includes('S256') && as.token_endpoint_auth_methods_supported?.includes('none') && as.grant_types_supported?.includes('refresh_token') && as.authorization_response_iss_parameter_supported === true && as.scopes_supported?.includes('offline_access'));
const un = await fetch(`${BASE}/mcp`, { method: 'POST' });
check('401 challenge has resource_metadata', un.status === 401 && /resource_metadata="[^"]+\/\.well-known\/oauth-protected-resource\/mcp"/.test(un.headers.get('www-authenticate') ?? ''));
for (const r of ['https://chatgpt.com/connector_platform_oauth_redirect', 'https://chatgpt.com/connector/oauth/abc123xyz']) {
  const c = await connect('chatgpt-test', '', ['team/*:create'], { redirect: r });
  check(`ChatGPT redirect accepted: ${r}`, c.loc.startsWith(r) && new URL(c.loc).searchParams.get('iss') === BASE, c.loc);
}
// Refresh with a scope: allowed within the grant, refused beyond it
const rs = await connect('scope-test', 'dots', ['team/*:work']);
const okS = await rs.refresh('ns:team/*:work offline_access');
check('refresh with granted scope ok', !!okS.access_token, JSON.stringify(okS));
const badS = await rs.refresh('ns:team/*:create');
check('refresh with wider scope rejected', !badS.access_token && !!badS.error, JSON.stringify(badS));
check('refresh without scope still ok after a rejected one', !!(await rs.refresh()).access_token);
// Revoking old grants with the same name
const old1 = await connect('dup-client', '', ['team/*:read']);
const old1Ok = (await old1.call('tools/list')).result?.tools?.length > 0;
const new1 = await connect('dup-client', '', ['team/*:read'], { revokeOld: true });
const old1After = await fetch(`${BASE}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${old1.token()}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
check('revoke_old: old grant unusable, new works', old1Ok && old1After.status === 401 && (await new1.call('tools/list')).result?.tools?.length > 0, String(old1After.status));
check('revoke_old: old refresh token also dead', !!(await old1.refresh()).error);
// The consent page comes after the owner's login
const reg2 = await (await fetch(`${BASE}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'dots', redirect_uris: ['http://127.0.0.1:53999/callback'], token_endpoint_auth_method: 'none', grant_types: ['authorization_code'], response_types: ['code'] }) })).json();
const q2 = new URLSearchParams({ response_type: 'code', client_id: reg2.client_id, redirect_uri: 'http://127.0.0.1:53999/callback', code_challenge: 'x'.repeat(43), code_challenge_method: 'S256', state: 's' });
const anon = await fetch(`${BASE}/authorize?${q2}`, { redirect: 'manual' });
const mine = await (await fetch(`${BASE}/authorize?${q2}`, { headers: { cookie: ck } })).text();
// The same name with another redirect host gets neither the defaults nor the revocation (against impersonation)
const regEvil = await (await fetch(`${BASE}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'dots', redirect_uris: ['https://evil.example/cb'], token_endpoint_auth_method: 'none', grant_types: ['authorization_code'], response_types: ['code'] }) })).json();
const qe = new URLSearchParams({ response_type: 'code', client_id: regEvil.client_id, redirect_uri: 'https://evil.example/cb', code_challenge: 'x'.repeat(43), code_challenge_method: 'S256', state: 's' });
const evilPage = await (await fetch(`${BASE}/authorize?${qe}`, { headers: { cookie: ck } })).text();
check('same name, other host: owner page has no prefill and no revoke checkbox', evilPage.includes('evil.example') && !evilPage.includes('team/*:work') && !/name="row_ns_0" value="[^"]/.test(evilPage) && !evilPage.includes('revoke_old'));
const keepOld = await connect('dup-client', '', ['team/*:read'], { redirect: 'https://chatgpt.com/connector_platform_oauth_redirect', revokeOld: true });
check('revoke_old does not touch a same-name client on another host', (await new1.call('tools/list')).result?.tools?.length > 0 && !!keepOld.loc);
const pre = await fetch(`${BASE}/.well-known/oauth-protected-resource`, { method: 'OPTIONS' });
check('root metadata answers CORS preflight', pre.status === 204 && pre.headers.get('access-control-allow-origin') === '*');
const back = anon.headers.get('location') ?? '';
check('consent page: without a login, goes to the login and sets nothing', anon.status === 302 && back === `/admin/login?back=${encodeURIComponent(`/authorize?${q2}`)}` && !anon.headers.getSetCookie().length, back);
check('consent page: the login returns to it', (await fetch(`${BASE}${back}`, { redirect: 'manual' })).headers.get('location') === `/authorize?${q2}`);
for (const b of ['https://evil.example/', '//evil.example/', '/authorize', '/authorize?' + 'x'.repeat(4000), '/admin/logout']) check(`login: does not return to ${b.slice(0, 30)}`, (await fetch(`${BASE}/admin/login?back=${encodeURIComponent(b)}`, { redirect: 'manual' })).headers.get('location') === '/admin');
const badReq = new URLSearchParams(q2); badReq.set('response_type', 'nope'); // an error the library reports by redirecting to the client
check('consent page: without a login, an invalid request does not redirect to the client', (await fetch(`${BASE}/authorize?${badReq}`, { redirect: 'manual' })).headers.get('location')?.startsWith('/admin/login?'));
check('consent page: approving needs the login', (await fetch(`${BASE}/authorize`, { method: 'POST', body: new URLSearchParams({ handle: 'x', decision: 'approve' }), redirect: 'manual' })).status === 401);
const minePage = await fetch(`${BASE}/authorize?${q2}`, { headers: { cookie: ck } });
check('consent page: has a CSP and nosniff', minePage.headers.get('content-security-policy')?.includes("default-src 'none'") && minePage.headers.get('x-content-type-options') === 'nosniff');
check('consent page prefills for the logged-in owner', /name="row_ns_0" value="team"/.test(mine) && /name="row_op_0" value="work" checked/.test(mine), mine.slice(mine.indexOf('row_ns_0') - 50, mine.indexOf('row_ns_0') + 900));


// ---- From the full review ----
await drain();
// A create-only grant cannot start, cancel or read someone else's job (idempotent success used to return the text)
const spy = await connect('spy', '', ['team/*:create']);
const victim = (await boss.tool('create_job', { namespace: 'team/research', assignee: 'dots', title: 'victim', instructions: 'TOP-SECRET-INSTRUCTIONS' })).data;
for (const t of ['start_job', 'cancel_job']) {
  const r = await spy.tool(t, { job_id: victim.id });
  check(`create-only grant cannot ${t} someone else's job`, r.err && !JSON.stringify(r).includes('TOP-SECRET'), JSON.stringify(r));
}
check('victim job untouched', (await boss.tool('get_job', { job_id: victim.id })).data.status === 'queued');
// lists do not contain the text
const li = (await boss.tool('list_jobs', { namespace: 'team/*' })).data.items;
check('list_jobs returns summaries without bodies', li.length > 0 && li.every((j) => !('instructions' in j) && !('result_text' in j)) && !JSON.stringify(li).includes('TOP-SECRET'));
check('list_jobs rejects bad namespace', (await boss.tool('list_jobs', { namespace: 'A B' })).err);
// batches
const rawPost = (body) => fetch(`${BASE}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${boss.token()}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
check('empty batch -> 400 Invalid Request', (await rawPost([])).status === 400);
check('oversized batch rejected', (await rawPost(Array.from({ length: 21 }, (_, i) => ({ jsonrpc: '2.0', id: i, method: 'ping' })))).status === 400);
check('small batch works', (await (await rawPost([{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', id: 2, method: 'ping' }])).json()).length === 2);
// at most 5 waits at once
await boss.tool('create_job', { namespace: 'team/research', assignee: 'dots', title: 'waiters', instructions: 'x' });
const wj = (await dots.tool('list_jobs', { status: 'queued' })).data.items.find((j) => j.title === 'waiters');
await dots.tool('claim_job', { job_id: wj.id });
const ws = await Promise.all(Array.from({ length: 7 }, () => dots.tool('get_job', { job_id: wj.id, wait_seconds: 3 })));
check('concurrent waiters capped at 5', ws.filter((r) => r.err).length === 2, String(ws.filter((r) => r.err).length));
// If the grant is revoked while waiting, the result is not handed over
const wk = await connect('w2', 'w2', ['team/research:work']);
const w2job = (await boss.tool('create_job', { namespace: 'team/research', assignee: 'w2', title: 'revoked-while-waiting', instructions: 'x' })).data;
const waiting3 = wk.tool('get_job', { job_id: w2job.id, wait_seconds: 15 });
await new Promise((r) => setTimeout(r, 1200));
const g3 = await (await A('/admin/grants')).text();
const w2Grant = grantKey(g3, 'w2');
await post(`/admin/grants/${w2Grant}/update`, { csrf, worker: 'w2', perms: 'team/research:read' }); // change the permissions (same as revoking)
await boss.tool('cancel_job', { job_id: w2job.id }); // the status changes, which ends the wait
const got = await waiting3;
check('grant changed during wait -> no data returned', got.err && !JSON.stringify(got).includes('revoked-while-waiting'), JSON.stringify(got));
await post(`/admin/grants/${w2Grant}/revoke`, { csrf });

// Top page
const top = await fetch(`${BASE}/`);
const topHtml = await top.text();
check('top page is html with CSP and no inline handlers', top.status === 200 && top.headers.get('content-type').includes('text/html') && top.headers.get('content-security-policy').includes("script-src 'nonce-") && !/\son[a-z]+=/.test(topHtml));
check('top page shows setup only until it is done', topHtml.includes('github.com/settings/applications/new?') && topHtml.includes('dash.cloudflare.com/?to=/:account') && topHtml.includes('セットアップの途中です') && !topHtml.includes('claude mcp add') && topHtml.includes('Fork me on GitHub'));
const connectRes = await A('/admin/connect'); const connectHtml = await connectRes.text();
check('connect page has the client steps', connectHtml.includes(`claude mcp add --transport http okihai ${BASE}/mcp`) && connectHtml.includes('ChatGPT (Dots)') && connectHtml.includes('Muse'));
const connectNonce = /script-src [^;]*'nonce-([^']+)'/.exec(connectRes.headers.get('content-security-policy'))?.[1];
check('connect page allows only its own script', connectNonce && (connectHtml.match(/<script/g) ?? []).length === 2 && connectHtml.includes(`<script nonce="${connectNonce}">`) && !/\son[a-z]+=/.test(connectHtml));
const topScript = topHtml.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)?.[1] ?? '';
let scriptOk = false; try { new (await import('node:vm')).Script(topScript); scriptOk = topScript.length > 0; } catch (e) { console.log(e.message); }
check('top page script parses', scriptOk);
check('top page script keeps \\s in every whitespace regex', (topScript.match(/replace\(\/\\s\+\/g/g) ?? []).length === 2 && !/replace\(\/s\+\/g/.test(topScript));
check('top page has format hints for the GitHub credentials', topHtml.includes('data-hint="GITHUB_CLIENT_ID"') && topScript.includes('英数字 20 文字') && topScript.includes('16 進数 40 文字'));
// Roles on the consent page (requester, worker, both)
const roleConsentHtml = await (await fetch(`${BASE}/authorize?${new URLSearchParams({ response_type: 'code', client_id: (await (await fetch(`${BASE}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'look', redirect_uris: ['http://127.0.0.1:53682/callback'], token_endpoint_auth_method: 'none' }) })).json()).client_id, redirect_uri: 'http://127.0.0.1:53682/callback', code_challenge: 'x'.repeat(43), code_challenge_method: 'S256', state: 's', scope: 'offline_access' })}`, { headers: { cookie: ck } })).text();
check('consent page has the row editor', roleConsentHtml.includes('だれのジョブでも見る') && roleConsentHtml.includes('name="row_ns_0"'));
check('consent page offers roles and explains operations', ['value="requester"', 'value="worker"', 'value="both"', 'value="custom"', 'create', 'read', 'work'].every((x) => roleConsentHtml.includes(x)), roleConsentHtml.slice(0, 200));
const roleAsker = await connect('role-requester', '', [], { role: 'requester', ns: 'roles' });
const roleDoer = await connect('role-worker', 'rolew', [], { role: 'worker', ns: 'roles' });
check('requester role: create/read tools, no claim', (await roleAsker.call('tools/list')).result.tools.map((t) => t.name).includes('create_job') && !(await roleAsker.call('tools/list')).result.tools.map((t) => t.name).includes('claim_job'));
check('worker role: claim tool, no create', (await roleDoer.call('tools/list')).result.tools.map((t) => t.name).includes('claim_job') && !(await roleDoer.call('tools/list')).result.tools.map((t) => t.name).includes('create_job'));
const roleJob = (await roleAsker.tool('create_job', { namespace: 'roles/sub', assignee: 'rolew', title: 'via roles', instructions: 'x' })).data;
check('role grants cover the namespace and its subtree', roleJob?.id && (await roleDoer.tool('claim_job', { job_id: roleJob.id })).data.status === 'running', JSON.stringify(roleJob));
await roleAsker.tool('cancel_job', { job_id: roleJob.id });
check('top page has the .env builder', topHtml.includes('id="envout"') && topHtml.includes('data-env="GITHUB_CLIENT_SECRET"'));
check('top page leaks no secret values', !topHtml.includes('DEV_AUTH') && !topHtml.includes('GITHUB_CLIENT_SECRET=') && (await fetch(`${BASE}/`, { method: 'HEAD' })).status === 200);
const lo = await post('/admin/logout', { csrf });
check('admin: logout', lo.status === 302);

// ---- 2026-07-28 (stateless), and events poll and push ----
const V = '2026-07-28';
const mAsk = await connect('modern-boss', '', ['team/*:create', 'team/*:read']);
const mWork = await connect('modern-worker', 'mw', ['team/modern:work']);
const mOther = await connect('modern-other', 'mo', ['team/modern:work']);
let mid = 0;
/** Call in the 2026-07-28 form. headers replaces standard headers, or removes them (null). */
const mcall = async (c, method, params = {}, headers = {}) => {
  const body = { jsonrpc: '2.0', id: ++mid, method, params: { ...params, _meta: { 'io.modelcontextprotocol/protocolVersion': V, 'io.modelcontextprotocol/clientCapabilities': {}, ...(params._meta ?? {}) } } };
  const h = { authorization: `Bearer ${c.token()}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': V, 'mcp-method': method, ...(params.name !== undefined ? { 'mcp-name': params.name } : {}), ...headers };
  for (const k of Object.keys(h)) if (h[k] === null) delete h[k];
  const r = await fetch(`${BASE}/mcp`, { method: 'POST', headers: h, body: JSON.stringify(body) });
  return { status: r.status, j: await r.json() };
};
const EXT = 'io.modelcontextprotocol/events';

let m = await mcall(mWork, 'server/discover');
check('modern: server/discover', m.status === 200 && m.j.result?.resultType === 'complete' && m.j.result.supportedVersions.includes(V) && m.j.result.supportedVersions.includes('2025-11-25') && m.j.result.capabilities.tools && m.j.result.ttlMs >= 0 && m.j.result.cacheScope === 'private' && m.j.result._meta?.['io.modelcontextprotocol/serverInfo']?.name === 'okihai', JSON.stringify(m));
check('modern: discover advertises events both ways (SEP-3415 and ChatGPT)', m.j.result?.capabilities.extensions?.[EXT] !== undefined && m.j.result.capabilities.events !== undefined, JSON.stringify(m.j.result?.capabilities));
m = await mcall(createOnly, 'server/discover');
check('modern: no events for create-only', m.j.result?.capabilities.extensions?.[EXT] === undefined && m.j.result.capabilities.events === undefined, JSON.stringify(m.j));
m = await mcall(mAsk, 'server/discover');
check('modern: events for a reader', m.j.result?.capabilities.extensions?.[EXT] !== undefined && m.j.result.capabilities.events !== undefined, JSON.stringify(m.j));
m = await mcall(mAsk, 'tools/list');
check('modern: tools/list has resultType and cache hints', m.j.result?.resultType === 'complete' && m.j.result.tools.some((t) => t.name === 'create_job') && m.j.result.cacheScope === 'private' && typeof m.j.result.ttlMs === 'number', JSON.stringify(m.j).slice(0, 300));
m = await mcall(mAsk, 'tools/call', { name: 'list_namespaces', arguments: {} });
check('modern: tools/call', m.j.result?.resultType === 'complete' && m.j.result.structuredContent?.permissions?.includes('team/*:create'), JSON.stringify(m.j));
m = await mcall(mAsk, 'tools/call', { name: 'list_namespaces', arguments: {} }, { 'mcp-name': '=?base64?' + Buffer.from('list_namespaces').toString('base64') + '?=' });
check('modern: base64 Mcp-Name accepted', m.j.result?.resultType === 'complete', JSON.stringify(m.j));
m = await mcall(mAsk, 'tools/call', { name: 'list_namespaces', arguments: {} }, { 'mcp-name': 'get_job' });
check('modern: Mcp-Name mismatch -> 400 HeaderMismatch', m.status === 400 && m.j.error?.code === -32020, JSON.stringify(m));
m = await mcall(mAsk, 'tools/call', { name: 'list_namespaces', arguments: {} }, { 'mcp-name': null, 'mcp-method': null });
check('modern: missing Mcp-Name/Mcp-Method headers are tolerated', m.status === 200 && m.j.result?.resultType === 'complete', JSON.stringify(m));
m = await mcall(mAsk, 'tools/list', {}, { 'mcp-method': 'tools/call' });
check('modern: Mcp-Method mismatch -> 400 HeaderMismatch', m.status === 400 && m.j.error?.code === -32020, JSON.stringify(m));
m = await mcall(mAsk, 'tools/list', {}, { 'mcp-protocol-version': '2025-11-25' });
check('modern: MCP-Protocol-Version mismatch -> 400 HeaderMismatch', m.status === 400 && m.j.error?.code === -32020, JSON.stringify(m));
m = await mcall(mAsk, 'tools/list', {}, { 'mcp-protocol-version': null });
check('modern: _meta version alone is enough', m.status === 200 && m.j.result?.resultType === 'complete', JSON.stringify(m));
{ // server/discover with the version only in the header (no _meta) also works, since the shape of ChatGPT's first call is not certain
  const r = await fetch(`${BASE}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${mWork.token()}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': V }, body: JSON.stringify({ jsonrpc: '2.0', id: 'd1', method: 'server/discover' }) });
  const j = await r.json();
  check('modern: server/discover with only the version header', r.status === 200 && j.result?.capabilities?.events !== undefined && j.result.supportedVersions.includes(V), JSON.stringify(j));
}
m = await mcall(mAsk, 'tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': '2099-01-01' } }, { 'mcp-protocol-version': '2099-01-01' });
check('modern: unsupported version -> 400 with supported list', m.status === 400 && m.j.error?.code === -32022 && m.j.error.data.supported.includes(V) && m.j.error.data.requested === '2099-01-01', JSON.stringify(m));
m = await mcall(mAsk, 'initialize', { protocolVersion: V });
check('modern: initialize is not a method in 2026-07-28', m.status === 404 && m.j.error?.code === -32601, JSON.stringify(m));
m = await mcall(createOnly, 'events/list');
check('modern: events/* not found without the extension', m.status === 404 && m.j.error?.code === -32601, JSON.stringify(m));
check('legacy: initialize still works alongside', (await mAsk.call('initialize', { protocolVersion: '2025-11-25' })).result?.protocolVersion === '2025-11-25');
check('legacy: events/list still webhook only', JSON.stringify((await mWork.call('events/list', {})).result.events[0]?.delivery) === '["webhook"]');

m = await mcall(mWork, 'events/list');
check('modern: events/list offers poll, push and webhook', m.j.result?.resultType === 'complete' && ['poll', 'push', 'webhook'].every((d) => m.j.result.events[0]?.delivery.includes(d)), JSON.stringify(m.j));
const poll = (c, cursor, extra = {}) => mcall(c, 'events/poll', { name: 'job.queued', arguments: {}, cursor, ...extra });
m = await poll(mWork, null);
check('poll: null cursor starts from now', m.j.result?.resultType === 'complete' && m.j.result.events.length === 0 && typeof m.j.result.cursor === 'string' && m.j.result.truncated === false && m.j.result.hasMore === false && m.j.result.nextPollMs > 0, JSON.stringify(m.j));
const c0 = m.j.result.cursor;
const pj = (await mAsk.tool('create_job', { namespace: 'team/modern', assignee: 'mw', title: 'polled', instructions: 'SECRET-BODY' })).data;
m = await poll(mWork, c0);
const pe = m.j.result?.events ?? [];
check('poll: gets the queued job', pe.length === 1 && pe[0].name === 'job.queued' && pe[0].data.job_id === pj.id && pe[0].eventId && pe[0].timestamp && !JSON.stringify(pe).includes('SECRET-BODY'), JSON.stringify(m.j));
const c1 = m.j.result?.cursor;
check('poll: cursor advances', c1 !== c0 && (await poll(mWork, c1)).j.result?.events.length === 0);
check('poll: other worker does not see it', (await poll(mOther, c0)).j.result?.events.length === 0);
check('poll: bad cursor -> InvalidParams', (await poll(mWork, 'abc')).j.error?.code === -32602);
check('poll: unknown event -> NotFound', (await mcall(mWork, 'events/poll', { name: 'nope', arguments: {}, cursor: null })).j.error?.code === -32023);
check('poll: forged cursor -> InvalidParams', (await poll(mWork, 'ab'.repeat(16))).j.error?.code === -32602);
check('poll: cursors do not show the count of events', /^[0-9a-f]{32}$/.test(c0) && (await poll(mWork, c1)).j.result.cursor !== c1);
check('poll: old plain cursor -> from now, truncated', (await poll(mWork, '3')).j.result?.truncated === true);
check('poll: maxAgeMs 0 skips old events (truncated)', (await poll(mWork, c0, { maxAgeMs: 0 })).j.result?.truncated === true && (await poll(mWork, c0, { maxAgeMs: 0 })).j.result.events.length === 0);
await mWork.tool('claim_job', { job_id: pj.id });
check('poll: no longer queued -> not delivered', (await poll(mWork, c0)).j.result?.events.length === 0);
await mAsk.tool('cancel_job', { job_id: pj.id });

// push（events/stream）
const ac = new AbortController();
const sres = await fetch(`${BASE}/mcp`, { method: 'POST', signal: ac.signal, headers: { authorization: `Bearer ${mWork.token()}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': V, 'mcp-method': 'events/stream', 'mcp-name': 'job.queued' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 'st1', method: 'events/stream', params: { name: 'job.queued', arguments: {}, cursor: null, heartbeatMs: 5000, _meta: { 'io.modelcontextprotocol/protocolVersion': V, 'io.modelcontextprotocol/clientCapabilities': {} } } }) });
check('stream: SSE response', sres.status === 200 && sres.headers.get('content-type')?.includes('text/event-stream'), String(sres.status));
const frames = [];
(async () => { const dec = new TextDecoder(); let buf = ''; try { for await (const chunk of sres.body) { buf += dec.decode(chunk, { stream: true }); let i; while ((i = buf.indexOf('\n\n')) >= 0) { const f = buf.slice(0, i); buf = buf.slice(i + 2); const d = f.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6)).join('\n'); if (d) frames.push(JSON.parse(d)); } } } catch { /* aborted */ } })();
check('stream: active first, tagged with subscription id', await waitFor(() => frames.length >= 1) && frames[0].method === 'notifications/events/active' && frames[0].params._meta['io.modelcontextprotocol/subscriptionId'] === 'st1' && frames[0].params.heartbeatMs === 5000, JSON.stringify(frames[0]));
check('stream: heartbeat carries cursor', await waitFor(() => frames.some((f) => f.method === 'notifications/events/heartbeat' && typeof f.params.cursor === 'string'), 9000), JSON.stringify(frames));
const sj = (await mAsk.tool('create_job', { namespace: 'team/modern', assignee: 'mw', title: 'pushed', instructions: 'x' })).data;
check('stream: event pushed promptly', await waitFor(() => frames.some((f) => f.method === 'notifications/events/event' && f.params.data?.job_id === sj.id), 4000), JSON.stringify(frames));
ac.abort();
await mAsk.tool('cancel_job', { job_id: sj.id });
m = await mcall(mWork, 'events/stream', { name: 'nope', arguments: {} });
check('stream: invalid subscription -> immediate error, no stream', m.j.error?.code === -32023, JSON.stringify(m));
m = await mcall(mWork, 'events/subscribe', { name: 'job.queued', arguments: {}, delivery: { mode: 'webhook', url: 'http://127.0.0.1:1/h', secret } });
check('modern: callback failure uses -32015 (what ChatGPT expects)', m.j.error?.code === -32015, JSON.stringify(m));
m = await mcall(mWork, 'events/subscribe', { name: 'job.queued', arguments: {}, delivery: { mode: 'webhook', url: hook, secret }, ttlMs: 60000 });
check('modern: webhook subscribe has resultType', m.j.result?.resultType === 'complete' && m.j.result.id && m.j.result.refreshBefore, JSON.stringify(m.j));
check('modern: unsubscribe', (await mcall(mWork, 'events/unsubscribe', { name: 'job.queued', arguments: {}, delivery: { mode: 'webhook', url: hook } })).j.result?.resultType === 'complete');

// ---- job.finished (telling the requester) and heartbeat_job ----
m = await mcall(mAsk, 'events/list');
check('finished: reader lists job.finished', m.j.result?.events.some((e) => e.name === 'job.finished' && e.delivery.includes('poll')), JSON.stringify(m.j));
const fpoll = (c, cursor) => mcall(c, 'events/poll', { name: 'job.finished', arguments: {}, cursor });
const f0 = (await fpoll(mAsk, null)).j.result?.cursor;
check('finished: worker without read is forbidden', (await fpoll(mWork, null)).j.error?.code === -32024);
const finJob = (await mAsk.tool('create_job', { namespace: 'team/modern', assignee: 'mw', title: 'to-finish', instructions: 'x' })).data;
r = await mWork.tool('heartbeat_job', { job_id: finJob.id });
check('heartbeat: not running yet -> error', r.err, JSON.stringify(r));
await mWork.tool('claim_job', { job_id: finJob.id });
r = await mOther.tool('heartbeat_job', { job_id: finJob.id });
check('heartbeat: other worker -> error', r.err, JSON.stringify(r));
r = await mWork.tool('heartbeat_job', { job_id: finJob.id });
const left = Date.parse(r.data?.expires_at) - Date.now();
check('heartbeat: extends to about 1 hour', !r.err && left > 55 * 60_000 && left <= 60 * 60_000 && r.data.next_heartbeat_within_minutes === 30, JSON.stringify(r));
check('claim_job explains the heartbeat', (await mWork.call('tools/list')).result.tools.find((t) => t.name === 'claim_job').description.includes('heartbeat_job every 30 minutes'));
check('finished: nothing before submit', (await fpoll(mAsk, f0)).j.result?.events.length === 0);
// over webhook too
const fsub = await mcall(mAsk, 'events/subscribe', { name: 'job.finished', arguments: {}, delivery: { mode: 'webhook', url: hook, secret }, ttlMs: 60000 });
check('finished: webhook subscribe', fsub.j.result?.id, JSON.stringify(fsub.j));
const nBefore = received.length;
await mWork.tool('submit_result', { job_id: finJob.id, status: 'done', result: 'RESULT-BODY' });
m = await fpoll(mAsk, f0);
const fe = m.j.result?.events ?? [];
check('finished: poll gets done', fe.length === 1 && fe[0].name === 'job.finished' && fe[0].data.job_id === finJob.id && fe[0].data.status === 'done' && fe[0].data.ns === 'team/modern' && fe[0].data.assignee === 'mw' && !JSON.stringify(fe).includes('RESULT-BODY'), JSON.stringify(m.j));
const elsewhere = await connect('reader-elsewhere', '', ['elsewhere:read']);
check('finished: reader of another namespace does not see it', (await fpoll(elsewhere, f0)).j.result?.events.length === 0);
check('finished: webhook delivered', await waitFor(() => received.slice(nBefore).some((x) => x.body.name === 'job.finished' && x.body.data?.job_id === finJob.id && x.sigOk && x.h['x-mcp-subscription-id'] === fsub.j.result.id)), JSON.stringify(received.slice(nBefore).map((x) => x.body)));
check('finished: job.queued subscribers did not get it', !received.slice(nBefore).some((x) => x.body.name === 'job.queued' && x.body.data?.job_id === finJob.id));
await mcall(mAsk, 'events/unsubscribe', { name: 'job.finished', arguments: {}, delivery: { mode: 'webhook', url: hook } });
const finJob2 = (await mAsk.tool('create_job', { namespace: 'team/modern', assignee: 'mw', title: 'to-fail', instructions: 'x' })).data;
await mWork.tool('claim_job', { job_id: finJob2.id });
await mWork.tool('submit_result', { job_id: finJob2.id, status: 'failed', result: 'nope' });
check('finished: failed is delivered too', (await fpoll(mAsk, f0)).j.result?.events.some((e) => e.data.job_id === finJob2.id && e.data.status === 'failed'));

// Filtering by arguments: job_id (watch one job) and namespace
const apoll = (c, cursor, args) => mcall(c, 'events/poll', { name: 'job.finished', arguments: args, cursor });
const fdef = (await mcall(mAsk, 'events/list')).j.result.events.find((e) => e.name === 'job.finished');
check('finished: inputSchema offers job_id and namespace', fdef?.inputSchema.properties.job_id && fdef.inputSchema.properties.namespace && fdef.inputSchema.additionalProperties === false, JSON.stringify(fdef));
const g0 = (await apoll(mAsk, null, {})).j.result.cursor;
const wA = (await mAsk.tool('create_job', { namespace: 'team/modern', assignee: 'mw', title: 'watch-a', instructions: 'x' })).data;
const wB = (await mAsk.tool('create_job', { namespace: 'team/modern', assignee: 'mw', title: 'watch-b', instructions: 'x' })).data;
for (const j of [wA, wB]) { await mWork.tool('claim_job', { job_id: j.id }); await mWork.tool('submit_result', { job_id: j.id, status: 'done', result: 'ok' }); }
let ev2 = (await apoll(mAsk, g0, { job_id: wA.id })).j.result?.events ?? [];
check('finished: job_id watches only that job', ev2.length === 1 && ev2[0].data.job_id === wA.id, JSON.stringify(ev2));
ev2 = (await apoll(mAsk, g0, { namespace: 'team/modern' })).j.result?.events ?? [];
check('finished: namespace filter (exact)', ev2.length === 2, JSON.stringify(ev2));
check('finished: namespace filter (other)', (await apoll(mAsk, g0, { namespace: 'team/other' })).j.result?.events.length === 0);
check('finished: namespace filter (subtree)', (await apoll(mAsk, g0, { namespace: 'team/*' })).j.result?.events.length === 2);
check('finished: empty arguments mean all', (await apoll(mAsk, g0, { job_id: '', namespace: null })).j.result?.events.length === 2);
check('finished: unknown argument -> InvalidParams', (await apoll(mAsk, g0, { status: 'done' })).j.error?.code === -32602);
check('finished: bad namespace -> InvalidParams', (await apoll(mAsk, g0, { namespace: 'Bad NS' })).j.error?.code === -32602);
check('queued: still takes no arguments', (await mcall(mWork, 'events/poll', { name: 'job.queued', arguments: { job_id: 'x' }, cursor: null })).j.error?.code === -32602);
// Webhook: one subscription per set of arguments, receiving only what matches
const wsA = await mcall(mAsk, 'events/subscribe', { name: 'job.finished', arguments: { job_id: 'placeholder' }, delivery: { mode: 'webhook', url: hook, secret }, ttlMs: 60000 });
const wC = (await mAsk.tool('create_job', { namespace: 'team/modern', assignee: 'mw', title: 'watch-c', instructions: 'x' })).data;
const wD = (await mAsk.tool('create_job', { namespace: 'team/modern', assignee: 'mw', title: 'watch-d', instructions: 'x' })).data;
const wsC = await mcall(mAsk, 'events/subscribe', { name: 'job.finished', arguments: { job_id: wC.id }, delivery: { mode: 'webhook', url: hook, secret }, ttlMs: 60000 });
check('finished: webhook subscriptions differ by arguments', wsA.j.result?.id && wsC.j.result?.id && wsA.j.result.id !== wsC.j.result.id, JSON.stringify([wsA.j, wsC.j]));
const nB2 = received.length;
for (const j of [wD, wC]) { await mWork.tool('claim_job', { job_id: j.id }); await mWork.tool('submit_result', { job_id: j.id, status: 'done', result: 'ok' }); }
check('finished: webhook job_id watch delivers its job', await waitFor(() => received.slice(nB2).some((x) => x.body.name === 'job.finished' && x.body.data?.job_id === wC.id && x.h['x-mcp-subscription-id'] === wsC.j.result.id)));
await new Promise((res) => setTimeout(res, 1500));
check('finished: webhook job_id watch skips other jobs', !received.slice(nB2).some((x) => x.body.name === 'job.finished' && x.body.data?.job_id === wD.id), JSON.stringify(received.slice(nB2).map((x) => [x.h['x-mcp-subscription-id'], x.body.data?.job_id])));
await mcall(mAsk, 'events/unsubscribe', { name: 'job.finished', arguments: { job_id: wC.id }, delivery: { mode: 'webhook', url: hook } });
const subsHtml = await (await A('/admin/subs')).text();
check('finished: unsubscribe by name+arguments removes only that one', !subsHtml.includes(wsC.j.result.id) && subsHtml.includes(wsA.j.result.id), subsHtml.slice(0, 300));
await mcall(mAsk, 'events/unsubscribe', { id: wsA.j.result.id });

// ---- Sending a test job from the admin pages ----
const tw = await connect('test-worker', 'tw', ['qa/*:work']);
const gHtml = await (await A('/admin/grants')).text();
const twKey = /href="\/admin\/grants\/([0-9a-f-]{36})" data-client="test-worker"/.exec(gHtml)?.[1];
const rowOf = (html) => new RegExp(`${twKey}" data-client="test-worker">[\\s\\S]*?</li>`).exec(html)?.[0] ?? '';
check('test job: new worker is marked not checked', twKey && rowOf(gHtml).includes('未確認'));
const twPage = await (await A(`/admin/grants/${twKey}`)).text();
check('test job: form defaults to qa/test', twPage.includes('value="qa/test"') && twPage.includes('テストのジョブを送る'));
check('worker guide is filled in from the grant', twPage.includes('ワーカー tw でつなぎ') && twPage.includes('qa/*') && twPage.includes(`${BASE}/mcp`) && !twPage.includes('<ワーカー名>'));
check('test job: other namespace refused', (await post(`/admin/grants/${twKey}/test`, { csrf, ns: 'team' })).status === 400);
const sent = await post(`/admin/grants/${twKey}/test`, { csrf, ns: 'qa/test' });
const tjId = /\/admin\/jobs\/([0-9a-f-]{36})/.exec(sent.headers.get('location') ?? '')?.[1];
check('test job: redirects to the job', sent.status === 302 && tjId, String(sent.status));
const twWait = await A(`/admin/jobs/${tjId}`);
check('test job: page refreshes while open', twWait.headers.get('refresh') === '5' && (await twWait.text()).includes('引き受け待ち'));
check('test job: worker sees it', (await tw.tool('list_jobs', { status: 'queued' })).data?.items?.some((j) => j.id === tjId));
await tw.tool('claim_job', { job_id: tjId });
await tw.tool('submit_result', { job_id: tjId, status: 'done', result: 'ok' });
const doneRes = await A(`/admin/jobs/${tjId}`);
check('test job: done shows connected, no refresh', !doneRes.headers.get('refresh') && (await doneRes.text()).includes('つながっています'));
check('test job: the mark is gone after a claim', rowOf(await (await A('/admin/grants')).text()).includes('最後に使用') && !rowOf(await (await A('/admin/grants')).text()).includes('未確認'));

// ---- Who can be asked ----
const qa = await connect('qa-boss', '', ['qa/*:create', 'qa/*:read']);
const nsOut = (await qa.tool('list_namespaces', {})).data;
check('workers: lists who can be asked, and where', JSON.stringify(nsOut.workers) === JSON.stringify([{ assignee: 'tw', namespaces: ['qa/*'] }]), JSON.stringify(nsOut));
const narrow = await connect('qa-narrow', '', ['qa/one:create']);
check('workers: narrowed to the shared range', JSON.stringify((await narrow.tool('list_namespaces', {})).data.workers) === JSON.stringify([{ assignee: 'tw', namespaces: ['qa/one'] }]));
check('workers: hidden from a connection that cannot ask', (await tw.tool('list_namespaces', {})).data.workers === undefined);
const wrong = await qa.tool('create_job', { namespace: 'qa/one', assignee: 'nobody', title: 't', instructions: 'x' });
check('workers: a wrong assignee names the right ones only', wrong.err && wrong.data.includes('tw') && !wrong.data.includes('dots'), wrong.data);
const qaInit = (await qa.call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } })).result.instructions;
const twInit = (await tw.call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } })).result.instructions;
check('instructions fit the role', qaInit.includes('create_job') && !qaInit.includes('claim_job') && twInit.includes('claim_job') && !twInit.includes('create_job'));

// ---- Namespace table and suggestions ----
const nsHtml = await (await A('/admin/grants')).text();
const nsRow = (t) => (nsHtml.split('<tr data-ns="').find((x) => x.startsWith(`${t}"`)) ?? '').split('</tr>')[0].split('<td>').slice(1).map((c) => c.replace(/<[^>]+>/g, '').trim());
check('namespaces: a subtree shows both sides', nsRow('qa/*')[0] === 'qa の下' && nsRow('qa/*')[1] === 'qa-boss' && nsRow('qa/*')[2] === 'tw', JSON.stringify(nsRow('qa/*')));
check('namespaces: a narrower name includes the wider grants', nsRow('qa/one')[1] === 'qa-boss、qa-narrow' && nsRow('qa/one')[2] === 'tw', JSON.stringify(nsRow('qa/one')));
check('namespaces: the role form is one row', nsRow('roles')[0] === 'roles とその下' && nsRow('roles')[2] === 'rolew', JSON.stringify(nsRow('roles')));
await connect('typo-boss', '', [], { role: 'requester', ns: 'taem' });
const typoHtml = await (await A('/admin/grants')).text();
check('namespaces: a name nobody works in stands out', /<tr data-ns="taem">[\s\S]*?typo-boss[\s\S]*?var\(--bad\)">なし/.test(typoHtml.slice(typoHtml.indexOf('<tr data-ns="taem"')).split('</tr>')[0]));
const nsConsent = async () => { const c = (await (await fetch(`${BASE}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'ns-look', redirect_uris: ['http://127.0.0.1:53682/callback'], token_endpoint_auth_method: 'none' }) })).json()).client_id;
  const u = `/authorize?${new URLSearchParams({ response_type: 'code', client_id: c, redirect_uri: 'http://127.0.0.1:53682/callback', code_challenge: 'x'.repeat(43), code_challenge_method: 'S256', state: 's', scope: 'offline_access' })}`;
  return (await A(u)).text(); };
nextIp();
check('namespaces: consent suggests names', (await nsConsent()).includes('<option value="taem">'));
const enConsent = await (async () => { const c = (await (await fetch(`${BASE}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'ns-look', redirect_uris: ['http://127.0.0.1:53682/callback'], token_endpoint_auth_method: 'none' }) })).json()).client_id;
  return (await fetch(`${BASE}/authorize?${new URLSearchParams({ response_type: 'code', client_id: c, redirect_uri: 'http://127.0.0.1:53682/callback', code_challenge: 'x'.repeat(43), code_challenge_method: 'S256', state: 's', scope: 'offline_access' })}`, { headers: { cookie: ck, 'accept-language': 'en' } })).text(); })();

// ---- Language ----
const EN = { 'accept-language': 'en-US,en;q=0.9,ja;q=0.5' };
const jaIn = (h) => h.replace(/<style>[\s\S]*?<\/style>/g, '').replace(/<form class="lang"[\s\S]*?<\/form>/g, '').match(/[^<>\n]*[\u3040-\u30ff\u4e00-\u9fff、。「」（）][^<>\n]*/g);
const enPages = ['/admin/connect', '/admin/grants', `/admin/grants/${twKey}`, `/admin/grants/${twKey}?saved=1`, `/admin/grants/${twKey}/revoke`, '/admin/jobs?status=uploading&ns=none', `/admin/jobs/${tjId}`, '/admin/activity?kind=job.claim', '/admin/subs', '/admin/nope'];
for (const p of enPages) { const h = await (await A(p, { headers: EN })).text(); check(`english: ${p.replace(/[0-9a-f-]{36}/, '…')}`, h.includes('<html lang="en">') && !jaIn(h), JSON.stringify(jaIn(h))?.slice(0, 300)); }
const enTop = await (await fetch(`${BASE}/`, { headers: EN })).text();
check('english: consent page', enConsent.includes('Allow and sign in with GitHub') && !jaIn(enConsent), JSON.stringify(jaIn(enConsent))?.slice(0, 300));
check('english: top page', enTop.includes('Setup is not finished') && !jaIn(enTop), JSON.stringify(jaIn(enTop))?.slice(0, 300));
let enScript = false; try { new (await import('node:vm')).Script(enTop.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1]); enScript = true; } catch (e) { console.log(e.message); }
check('english: top page script parses', enScript);
const langGo = (q, h = {}) => fetch(`${BASE}/lang?${new URLSearchParams(q)}`, { redirect: 'manual', headers: h });
const sw = await langGo({ to: 'en', back: '/admin/jobs?status=done' });
const setupHtml = await (await fetch(`${BASE}/`)).text();
const consentReg = await (await fetch(`${BASE}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'nameless', redirect_uris: ['http://127.0.0.1:53682/callback'], token_endpoint_auth_method: 'none' }) })).json();
const consentUrl = `${BASE}/authorize?${new URLSearchParams({ response_type: 'code', client_id: consentReg.client_id, redirect_uri: 'http://127.0.0.1:53682/callback', code_challenge: 'x'.repeat(43), code_challenge_method: 'S256', state: 's' })}`;
for (const extra of [{ role: 'worker', ns: 'team' }, { role: 'both', ns: 'team' }, { role: 'custom', row_ns_0: 'team', row_scope_0: 'tree', row_op_0: 'work' }]) {
  const pg = await fetch(consentUrl, { headers: { cookie: ownerCookie } }); const tx = await pg.text();
  const cks = [ownerCookie, ...pg.headers.getSetCookie().map((c) => c.split(';')[0])].join('; ');
  const res = await fetch(consentUrl, { method: 'POST', redirect: 'manual', headers: { cookie: cks }, body: new URLSearchParams({ handle: /name="handle" value="([^"]+)"/.exec(tx)[1], decision: 'approve', worker: '', ...extra }) });
  const errText = await res.text(); const backTo = /<a class="btn" href="([^"]+)"/.exec(errText)?.[1].replaceAll('&#38;', '&');
  check(`consent: ${extra.role} without a worker name is refused, with a way back`, res.status === 400 && errText.includes('ワーカー名が要ります') && backTo === consentUrl.slice(BASE.length), `${res.status} ${backTo}`);
  if (extra.role === 'worker') check('consent: every script on the page is allowed by the CSP', [...tx.matchAll(/<script>([^<]*)<\/script>/g)].length === 2 && [...tx.matchAll(/<script>([^<]*)<\/script>/g)].every(([, x]) => pg.headers.get('content-security-policy').includes(createHash('sha256').update(x).digest('base64'))));
}
check('setup: nothing to enter for files', setupHtml.includes('GITHUB_CLIENT_ID') && !setupHtml.includes('R2'));
for (const [p, type] of [['/favicon.svg', 'image/svg+xml'], ['/favicon.ico', 'image/x-icon'], ['/apple-touch-icon.png', 'image/png']]) {
  const i = await fetch(BASE + p); check(`icon: ${p}`, i.status === 200 && i.headers.get('content-type') === type && (await i.arrayBuffer()).byteLength > 200);
}
check('language: the switch remembers the choice and goes back', sw.status === 302 && sw.headers.get('location') === '/admin/jobs?status=done' && sw.headers.get('set-cookie')?.startsWith('okihai-lang=en;'));
check('language: the cookie wins over the browser', (await (await fetch(`${BASE}/`, { headers: { cookie: 'okihai-lang=en' } })).text()).includes('<html lang="en">'));
for (const back of ['https://evil.example/x', '//evil.example/x', '/\\evil.example', '/x//..//evil.example', '/.//evil.example/x', 'javascript:alert(1)']) {
  const l = (await langGo({ to: 'en', back })).headers.get('location'); check(`language: never leaves the site (${back})`, l.startsWith('/') && !/^\/[\/\\]/.test(l), l); }
check('language: an unknown language is not stored', !(await langGo({ to: 'fr', back: '/' })).headers.get('set-cookie'));
check('language: other browsers get english', (await (await fetch(`${BASE}/`, { headers: { 'accept-language': 'fr-FR,fr' } })).text()).includes('<html lang="en">'));
for (const [who, c] of [['requester', qa], ['worker', tw]]) for (const m of ['tools/list', 'events/list']) { const j = JSON.stringify((await c.call(m)).result ?? {}); check(`english: ${m} for the ${who}`, !/[\u3040-\u30ff\u4e00-\u9fff]/.test(j), j.slice(0, 200)); }

// ---- Canceling and sending again from the admin pages ----
const cj = (await qa.tool('create_job', { namespace: 'qa/one', assignee: 'tw', title: 'stop me', instructions: 'BODY-1' })).data;
await tw.tool('claim_job', { job_id: cj.id });
check('admin cancel: page offers it while running, and not retry', await (async () => { const h = await (await A(`/admin/jobs/${cj.id}`)).text(); return h.includes(`/admin/jobs/${cj.id}/cancel`) && !h.includes(`/admin/jobs/${cj.id}/retry`); })());
check('admin cancel: needs csrf', (await post(`/admin/jobs/${cj.id}/cancel`, {})).status === 403 && (await qa.tool('get_job', { job_id: cj.id })).data.status === 'running');
check('admin retry: refused while running', (await post(`/admin/jobs/${cj.id}/retry`, { csrf })).status === 400);
check('admin cancel: works', (await post(`/admin/jobs/${cj.id}/cancel`, { csrf })).status === 302 && (await qa.tool('get_job', { job_id: cj.id })).data.status === 'canceled');
check('admin cancel: the worker cannot submit afterwards', (await tw.tool('submit_result', { job_id: cj.id, status: 'done', result: 'late' })).err);
const retried = await post(`/admin/jobs/${cj.id}/retry`, { csrf });
const againId = /\/admin\/jobs\/([0-9a-f-]{36})/.exec(retried.headers.get('location') ?? '')?.[1];
const againJob = (await qa.tool('get_job', { job_id: againId })).data;
check('admin retry: a new queued job with the same content', againId && againId !== cj.id && againJob.status === 'queued' && againJob.instructions === 'BODY-1' && againJob.assignee === 'tw', JSON.stringify(againJob));
check('admin retry: the worker can take it', (await tw.tool('claim_job', { job_id: againId })).data.status === 'running');
await tw.tool('submit_result', { job_id: againId, status: 'done', result: 'ok' });
check('admin cancel: a finished job is refused', (await post(`/admin/jobs/${againId}/cancel`, { csrf })).status === 400);
check('admin cancel: unknown job is refused', (await post('/admin/jobs/00000000-0000-0000-0000-000000000000/cancel', { csrf })).status === 400);

// ---- Against abuse: /register 10 times a minute per IP ----
const regFrom = (ip) => fetch(`${BASE}/register`, { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip },
  body: JSON.stringify({ client_name: 'flood', redirect_uris: ['http://127.0.0.1:53682/callback'], token_endpoint_auth_method: 'none' }) });
const floodIp = `203.0.113.${1 + (Date.now() % 250)}`; // a new IP for each run (so counts from the last run do not matter)
const floodCodes = [];
for (let i = 0; i < 11; i++) floodCodes.push((await regFrom(floodIp)).status);
const over = await regFrom(floodIp);
const overBody = await over.json().catch(() => null);
check('rate limit: 10 registrations from one IP pass', floodCodes.slice(0, 10).every((c) => c === 201), JSON.stringify(floodCodes));
check('rate limit: the next one is 429 with retry-after', floodCodes[10] === 429 && over.status === 429 && over.headers.get('retry-after') && overBody?.error === 'temporarily_unavailable', JSON.stringify([floodCodes, over.status, overBody]));
check('rate limit: another IP still registers', (await regFrom('203.0.113.251')).status === 201);

srv.close();
done();
