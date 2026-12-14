// Gửi vài lệnh thử tới native host qua stdin/stdout theo giao thức native messaging.
import { spawn } from 'node:child_process';
const exe = process.argv[2] || 'native/build/ksk-signer-host.exe';
const child = spawn(exe, [], { stdio: ['pipe', 'pipe', 'inherit'] });
let buf = Buffer.alloc(0);
const waiters = [];
child.stdout.on('data', (d) => {
  buf = Buffer.concat([buf, d]);
  while (buf.length >= 4 && buf.length >= 4 + buf.readInt32LE(0)) {
    const len = buf.readInt32LE(0);
    waiters.shift()(JSON.parse(buf.subarray(4, 4 + len).toString('utf8')));
    buf = buf.subarray(4 + len);
  }
});
const send = (msg) => new Promise((r) => {
  waiters.push(r);
  const body = Buffer.from(JSON.stringify(msg), 'utf8');
  const head = Buffer.alloc(4); head.writeInt32LE(body.length);
  child.stdin.write(Buffer.concat([head, body]));
});
console.log('hello     ', await send({ id: 1, cmd: 'hello' }));
const list = await send({ id: 2, cmd: 'listCerts' });
console.log('listCerts ', { ok: list.ok, count: list.certs?.length, subjects: list.certs?.map((c) => c.subject) });
console.log('bad hash  ', await send({ id: 3, cmd: 'signHash', thumbprint: 'AA', hash: 'abc' }));
console.log('no cert   ', await send({ id: 4, cmd: 'signHash', thumbprint: '00'.repeat(20), hash: Buffer.alloc(32).toString('base64') }));
console.log('unknown   ', await send({ id: 5, cmd: 'nope' }));
child.stdin.end();
