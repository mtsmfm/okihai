// Checks against AWS's official presigned URL example (Signature Version 4, query string). node test/sigv4.test.mjs
import { presign } from '../src/sigv4.ts';
const url = await presign({
  method: 'GET', host: 'examplebucket.s3.amazonaws.com', path: '/test.txt', region: 'us-east-1', expiresSec: 86400,
  accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', now: new Date('2013-05-24T00:00:00Z'),
});
const want = 'aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404';
const ok = url.endsWith('X-Amz-Signature=' + want);
console.log(ok ? 'ok   sigv4 matches the AWS documented example' : 'FAIL sigv4\n' + url);
process.exit(ok ? 0 : 1);
