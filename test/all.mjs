// Runs the test files at the same time, and prints each one's output when it ends
import { spawn } from 'node:child_process';
const codes = await Promise.all(['sigv4.test.mjs', 'secrets.test.mjs', 'limits.mjs', 'e2e.mjs'].map((f) => new Promise((r) => {
  const p = spawn(process.execPath, [new URL(f, import.meta.url).pathname]); let out = '';
  p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (out += d));
  p.on('close', (code) => { console.log(`---- ${f}${code === 0 ? '' : ' FAILED'} ----\n${out}`); r(code); });
})));
process.exit(codes.every((c) => c === 0) ? 0 : 1);
