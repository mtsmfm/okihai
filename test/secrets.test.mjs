// Placeholder values must not count as set. node test/secrets.test.mjs
import { randomBytes } from 'node:crypto';
import { r2Ready, sessionSecret, setupDone, usable } from '../src/secrets.ts';
let fails = 0;
const check = (name, cond) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}`); if (!cond) fails++; };
const hex = (n) => randomBytes(n).toString('hex');
const good = { OWNER_GITHUB_ID: '583231', GITHUB_CLIENT_ID: 'Ov23liAbCdEfGh123456', GITHUB_CLIENT_SECRET: hex(20), ADMIN_SESSION_SECRET: randomBytes(32).toString('base64'),
  R2_ACCOUNT_ID: hex(16), R2_ACCESS_KEY_ID: hex(16), R2_SECRET_ACCESS_KEY: hex(32), R2_BUCKET_NAME: 'okihai-files' };
check('real values are usable', setupDone(good) && r2Ready(good) && sessionSecret(good) === good.ADMIN_SESSION_SECRET);
for (const d of ['', ' ', 'dummy', 'x', 'changeme', 'x'.repeat(40), '0'.repeat(40), 'placeholder', undefined]) {
  const all = Object.fromEntries(Object.keys(good).map((k) => [k, d]));
  check(`placeholder ${JSON.stringify(d)?.slice(0, 14)}: not set up, no session key`, !setupDone(all) && !r2Ready(all) && sessionSecret(all) === null);
  check(`placeholder ${JSON.stringify(d)?.slice(0, 14)}: real owner id alone is not enough`, !setupDone({ ...all, OWNER_GITHUB_ID: good.OWNER_GITHUB_ID }));
  check(`placeholder ${JSON.stringify(d)?.slice(0, 14)}: admin key falls back to the GitHub secret`, sessionSecret({ ...good, ADMIN_SESSION_SECRET: d }) === good.GITHUB_CLIENT_SECRET);
}
let weak = 0; for (let i = 0; i < 20000; i++) if (!usable({ ADMIN_SESSION_SECRET: hex(16) }, 'ADMIN_SESSION_SECRET')) weak++;
check('random keys are not rejected', weak === 0);
process.exit(fails ? 1 : 0);
