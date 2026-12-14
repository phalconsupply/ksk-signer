// Chạy tests/browser/selftest.js trong Chromium có nạp extension, dùng native host thật.
// Cần: đã build (npm run build), đã chạy native/install.ps1, và một chứng thư có khoá riêng trong kho Windows.
//   node scripts/browser-selftest.mjs --thumbprint <THUMBPRINT> [--chromium <đường dẫn chrome.exe>]
import * as esbuild from 'esbuild';
import { spawn, execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, rmSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const arg = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const out = join(root, '.selftest');
const thumbprint = arg('thumbprint');
if (!thumbprint) throw new Error('Thiếu --thumbprint');

function findChromium() {
  if (arg('chromium')) return arg('chromium');
  const base = join(process.env.LOCALAPPDATA, 'ms-playwright');
  for (const d of readdirSync(base).filter((n) => /^chromium-\d+$/.test(n)).sort().reverse()) {
    for (const sub of ['chrome-win64', 'chrome-win']) {
      const exe = join(base, d, sub, 'chrome.exe');
      if (existsSync(exe)) return exe;
    }
  }
  throw new Error('Không tìm thấy Chromium. Truyền --chromium <chrome.exe>.');
}

// 1. Gói extension + trang tự kiểm thử.
rmSync(out, { recursive: true, force: true });
cpSync(join(root, 'dist'), out, { recursive: true });
await esbuild.build({ entryPoints: [join(root, 'tests/browser/selftest.js')], outfile: join(out, 'selftest.js'), bundle: true, format: 'esm', target: 'chrome116', logLevel: 'error' });
writeFileSync(join(out, 'selftest.html'), '<!doctype html><meta charset="utf-8"><title>selftest</title><script type="module" src="selftest.js"></script>');
for (const f of ['arial.ttf', 'arialbd.ttf']) cpSync(join(process.env.WINDIR, 'Fonts', f), join(out, f));

const der = execFileSync('powershell', ['-NoProfile', '-Command', `[Convert]::ToBase64String((Get-Item Cert:\\CurrentUser\\My\\${thumbprint}).RawData)`]).toString().trim();
const { id } = JSON.parse((await import('node:fs')).readFileSync(join(root, 'keys/extension-id.json'), 'utf8'));

// 2. Mở Chromium với extension.
const port = 9333;
const profile = join(tmpdir(), `ksk-selftest-${Date.now()}`);
const browser = spawn(findChromium(), [
  '--headless=new',
  `--user-data-dir=${profile}`,
  `--load-extension=${out}`,
  `--disable-extensions-except=${out}`,
  `--remote-debugging-port=${port}`,
  '--no-first-run',
  '--no-default-browser-check',
  'about:blank',
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  let target;
  for (let i = 0; i < 50 && !target; i++) {
    await sleep(300);
    try {
      const url = `chrome-extension://${id}/selftest.html?tp=${thumbprint};der=${Buffer.from(der, 'base64').toString('hex')}`;
      target = await (await fetch(`http://127.0.0.1:${port}/json/new?${encodeURI(url)}`, { method: 'PUT' })).json();
    } catch {
      /* trình duyệt chưa sẵn sàng */
    }
  }
  if (!target) throw new Error('Không kết nối được DevTools của Chromium.');

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = j)));
  let seq = 0;
  const pending = new Map();
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (pending.has(msg.id)) pending.get(msg.id)(msg), pending.delete(msg.id);
  };
  const evaluate = (expression) =>
    new Promise((r) => {
      const msgId = ++seq;
      pending.set(msgId, r);
      ws.send(JSON.stringify({ id: msgId, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
    });

  let result = null;
  for (let i = 0; i < 120 && !result; i++) {
    await sleep(500);
    const r = await evaluate('window.__result ? JSON.stringify(window.__result) : null');
    if (r.result && r.result.result && r.result.result.value) result = JSON.parse(r.result.result.value);
  }
  ws.close();
  if (!result) throw new Error('Hết thời gian chờ kết quả tự kiểm thử.');
  if (result.error) throw new Error(result.error);

  mkdirSync(join(out, 'result'), { recursive: true });
  writeFileSync(join(out, 'result', 'signed.pdf'), Buffer.from(result.signedPdf, 'base64'));
  writeFileSync(join(out, 'result', 'page1.png'), Buffer.from(result.png, 'base64'));
  delete result.signedPdf;
  delete result.png;
  console.log(JSON.stringify(result, null, 2));
  console.log(`Đã lưu ${join(out, 'result')}`);
} finally {
  browser.kill();
  await sleep(500);
  rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
}
