// Mô phỏng chế độ ký tự động trong Chromium: side panel thật, cổng CSDL KSK và host giả lập.
// Kiểm tra: lấy 10 phiếu/lượt, tự lấy tiếp, chờ khi máy chủ chặn (ERROR_99) rồi ký tiếp khi mở lại, nghỉ khi 429, giới hạn phiếu/giờ.
//   npm run build && node scripts/runner-sim.mjs
import { createServer } from 'node:http';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, extname } from 'node:path';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import * as asn1js from 'asn1js';
import * as pkijs from 'pkijs';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { prepareSignature, embedSignature } from '../src/lib/pades.js';

pkijs.setEngine('node', new pkijs.CryptoEngine({ crypto: globalThis.crypto }));
const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const dist = join(root, 'dist');
const b64 = (u8) => Buffer.from(u8).toString('base64');

// ---- dữ liệu mẫu
const keys = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const cert = new pkijs.Certificate();
cert.version = 2;
cert.serialNumber = new asn1js.Integer({ value: 12345 });
const name = [
  new pkijs.AttributeTypeAndValue({ type: '2.5.4.3', value: new asn1js.Utf8String({ value: 'BS MO PHONG' }) }),
  new pkijs.AttributeTypeAndValue({ type: '0.9.2342.19200300.100.1.1', value: new asn1js.Utf8String({ value: 'CCCD:079000000001' }) }),
];
cert.subject.typesAndValues = name;
cert.issuer.typesAndValues = name;
cert.notBefore.value = new Date(Date.now() - 86400000);
cert.notAfter.value = new Date(Date.now() + 365 * 86400000);
await cert.subjectPublicKeyInfo.importKey(keys.publicKey);
await cert.sign(keys.privateKey, 'SHA-256');
const certDer = new Uint8Array(cert.toSchema().toBER(false));
const jwk = await crypto.subtle.exportKey('jwk', keys.privateKey); // host giả lập ký RSA thật (n, d)

const doc = await PDFDocument.create();
const font = await doc.embedFont(StandardFonts.Helvetica);
const page = doc.addPage([595, 842]);
page.drawText('PHIEU KHAM SUC KHOE (mo phong)', { x: 60, y: 780, size: 14, font });
const unsigned = await doc.save({ useObjectStreams: false });
const prepared = await prepareSignature(unsigned, { page: 1, rect: { x: 360, yFromTop: 600, width: 170, height: 62 }, signerName: 'BS MO PHONG', signingTime: new Date() });
const signed = embedSignature(prepared, new Uint8Array(64).fill(7));

// ---- phục vụ dist/ qua http (module script cần http)
const types = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.png': 'image/png' };
const server = createServer((req, res) => {
  const file = join(dist, decodeURIComponent(new URL(req.url, 'http://x').pathname));
  if (!existsSync(file)) return res.writeHead(404).end();
  res.writeHead(200, { 'content-type': types[extname(file)] || 'application/octet-stream' });
  res.end(readFileSync(file));
}).listen(8766);

// ---- giả lập chrome.*, cổng và host, chạy trước mọi script của trang
const stub = `
(() => {
  globalThis.__kskTimeScale = 0.01;
  window.confirm = () => true;
  const sim = (globalThis.__sim = { calls: {}, saved: [], errors: [], prepareN: 0, listCalls: 0, signHash: 0, quota: ${process.env.SIM_QUOTA || "undefined"}, quotaStep: ${Number(process.env.SIM_QUOTA) || 0}, okPrepares: 0, quotaRefusals: 0, rejectLocal: ${process.env.SIM_REJECT_LOCAL ? 'true' : 'false'}, issuers: {} });
  const N = 25;
  const db = Array.from({ length: N }, (_, i) => ({ id: 1000 + i, status: 'init', patient: { full_name: 'BN ' + (i + 1), id_number: '0790000' + String(10000 + i) }, ngay_kham: '2026-12-14T0' + (i % 9) + ':00:00' }));
  const err = (error, code) => ({ ok: false, error, code });
  const flaky = { '1004': 2 }; // 2 lần ERROR_99 rồi được
  const handle = (cmd, a) => {
    sim.calls[cmd] = (sim.calls[cmd] || 0) + 1;
    switch (cmd) {
      case 'ping': return { ok: true, result: { version: 'sim' } };
      case 'profile': return { ok: true, result: { loggedIn: true, user: { fullName: 'Tai khoan mo phong' } } };
      case 'listRecords': {
        sim.listCalls++;
        const rows = db.filter((r) => r.status === a.status);
        const items = rows.slice((a.page - 1) * a.size, a.page * a.size);
        return { ok: true, result: { items, total: rows.length, pages: Math.ceil(rows.length / a.size) } };
      }
      case 'renderPdf':
        if (String(a.id) === '1014') return err('Phiếu thiếu họ tên hoặc ngày sinh, bỏ qua để tránh in sai.', '');
        return { ok: true, result: { pdfBase64: '${b64(unsigned)}', summary: { fullName: 'X', conclusionDoctorName: 'BS', doctorCitizenId: '', healthClassification: '' } } };
      case 'tokenSignPrepare': {
        sim.prepareN++;
        if (sim.prepareN === 12) return err('[HTTP 429] Chưa thể xử lý yêu cầu lúc này.', 'HTTP_ERROR');
        // Giới hạn lượt ký: hết lượt thì ERROR_99 với mọi phiếu; sau 4 lần bị từ chối (coi như hết khung giờ) cấp thêm lượt.
        if (sim.quota !== undefined && sim.okPrepares >= sim.quota) {
          sim.quotaRefusals++;
          if (sim.quotaRefusals % 4 === 0) sim.quota += sim.quotaStep;
          return err('[HTTP 400] Lỗi không xác định', 'ERROR_99');
        }
        if (String(a.documentId) === '1008') return err('[HTTP 400] Lỗi không xác định', 'ERROR_99');
        if (flaky[String(a.documentId)] > 0) { flaky[String(a.documentId)]--; return err('[HTTP 400] Lỗi không xác định', 'ERROR_99'); }
        sim.okPrepares++;
        return { ok: true, result: { sessionId: 'S' + a.documentId, hashBase64: btoa(String.fromCharCode(...new Uint8Array(32).fill(1))) } };
      }
      case 'tokenSignFinalize': return { ok: true, result: { pdfBase64: '${b64(signed)}' } };
      case 'saveSigned': {
        const r = db.find((x) => String(x.id) === String(a.recordId));
        sim.issuers[String(a.recordId)] = a.issuer || '';
        // Giống máy chủ thật hiện nay: không nhận PDF tự ký tại máy.
        if (sim.rejectLocal && a.issuer) return err('[HTTP 400] Chưa thể xử lý yêu cầu lúc này.', 'CHECKUP_UPDATE_ERROR');
        if (sim.saved.includes(String(a.recordId))) sim.errors.push('ký trùng ' + a.recordId);
        r.status = a.status; sim.saved.push(String(a.recordId));
        return { ok: true, result: { saved: true } };
      }
      default: return err('Lệnh không hỗ trợ: ' + cmd, '');
    }
  };
  // RSA PKCS#1 v1.5 trên hash SHA-256 có sẵn, giống token.
  const b64u = (x) => Uint8Array.from(atob(x.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (x.length % 4)) % 4)), (c) => c.charCodeAt(0));
  const toBig = (u8) => BigInt('0x' + [...u8].map((b) => b.toString(16).padStart(2, '0')).join(''));
  const n = toBig(b64u('${jwk.n}')), d = toBig(b64u('${jwk.d}'));
  const modPow = (b, e, m) => { let r = 1n; b %= m; while (e > 0n) { if (e & 1n) r = (r * b) % m; b = (b * b) % m; e >>= 1n; } return r; };
  const rsaSign = (hashB64) => {
    const h = Uint8Array.from(atob(hashB64), (c) => c.charCodeAt(0));
    const prefix = [0x30,0x31,0x30,0x0d,0x06,0x09,0x60,0x86,0x48,0x01,0x65,0x03,0x04,0x02,0x01,0x05,0x00,0x04,0x20];
    const em = new Uint8Array(256); em[1] = 1; em.fill(0xff, 2, 256 - 51 - 1); em[256 - 51 - 1] = 0; em.set(prefix, 256 - 51); em.set(h, 256 - 32);
    let hex = modPow(toBig(em), d, n).toString(16).padStart(512, '0');
    return btoa(String.fromCharCode(...hex.match(/../g).map((x) => parseInt(x, 16))));
  };
  const listeners = [];
  globalThis.chrome = {
    runtime: {
      getManifest: () => ({ version: 'sim' }),
      getURL: (p) => location.origin + '/' + p,
      onMessage: { addListener: (f) => listeners.push(f) },
      sendMessage: async () => {},
      lastError: null,
      connectNative: () => {
        const on = [];
        return {
          onMessage: { addListener: (f) => on.push(f) },
          onDisconnect: { addListener: () => {} },
          postMessage: (m) => setTimeout(() => {
            let r = { id: m.id, ok: true };
            if (m.cmd === 'hello') r.version = 'sim';
            if (m.cmd === 'listCerts') r.certs = [{ thumbprint: 'SIM', der: '${b64(certDer)}', chain: [] }];
            if (m.cmd === 'signHash') { sim.signHash++; r.signature = rsaSign(m.hash); }
            if (m.cmd === 'getLog') { r.path = 'sim'; r.lines = []; }
            on.forEach((f) => f(r));
          }, 1),
        };
      },
    },
    storage: { local: { _d: {}, async get(k) { const o = {}; for (const x of [].concat(k)) if (x in this._d) o[x] = this._d[x]; return o; }, async set(o) { Object.assign(this._d, o); } } },
    tabs: {
      query: async () => [{ id: 1, url: 'https://admin.csdlksk.vn/admin/operation/health-checkup' }],
      sendMessage: async (_tab, msg) => { await new Promise((r) => setTimeout(r, 2)); return handle(msg.cmd, msg.args || {}); },
    },
  };
})();`;

const base = join(process.env.LOCALAPPDATA, 'ms-playwright');
const dir = readdirSync(base).filter((n) => /^chromium-\d+$/.test(n)).sort().pop();
const exe = ['chrome-win64', 'chrome-win'].map((s) => join(base, dir, s, 'chrome.exe')).find(existsSync);
const browser = spawn(exe, ['--headless=new', `--user-data-dir=${join(tmpdir(), 'ksk-sim-' + Date.now())}`, '--remote-debugging-port=9335', 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let target;
for (let i = 0; i < 40 && !target; i++) {
  await sleep(300);
  try { target = await (await fetch('http://127.0.0.1:9335/json/new?about:blank', { method: 'PUT' })).json(); } catch {}
}
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let seq = 0;
const pending = new Map();
const consoleErrors = [];
ws.onmessage = (m) => {
  const d = JSON.parse(m.data);
  if (pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); }
  if (d.method === 'Runtime.exceptionThrown') consoleErrors.push(d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text);
};
const send = (method, params) => new Promise((r) => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
const evaluate = async (expression) => (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result?.result?.value;
await send('Runtime.enable');
await send('Page.enable');
await send('Page.addScriptToEvaluateOnNewDocument', { source: stub });
await send('Page.navigate', { url: 'http://127.0.0.1:8766/sidepanel.html' });

let ready = false;
for (let i = 0; i < 50 && !ready; i++) { await sleep(200); ready = await evaluate(`document.getElementById('host-status').textContent.startsWith('Sẵn sàng') && document.getElementById('cert-select').value === 'SIM'`); }
if (!ready) throw new Error('Side panel không khởi động được');
if (process.env.SIM_MANUAL) {
  // Chế độ tay: tải 12 phiếu, ký các phiếu đã chọn.
  await evaluate(`(() => { const a = document.getElementById('auto-mode'); if (a.checked) a.click(); document.getElementById('limit').value = '12'; document.getElementById('btn-load').click(); })()`);
  for (let i = 0; i < 40; i++) { await sleep(200); if (await evaluate(`!document.getElementById('btn-sign').hidden`)) break; }
  await evaluate(`document.getElementById('btn-sign').click()`);
} else {
  await evaluate(`(() => { const a = document.getElementById('auto-mode'); if (!a.checked) a.click(); document.getElementById('limit').value = '${process.env.SIM_LIMIT || ''}'; document.getElementById('sign-mode').value = '${process.env.SIM_MODE || 'server'}'; document.getElementById('rate-limit').value = '${process.env.SIM_RATE || ''}'; document.getElementById('btn-auto').click(); })()`);
}
let running = true;
const t0 = Date.now();
for (let i = 0; i < 600 && running; i++) {
  await sleep(250);
  if (process.env.SIM_STOP_MS && Date.now() - t0 > Number(process.env.SIM_STOP_MS)) await evaluate(`document.getElementById('btn-stop').click()`);
  running = await evaluate(`!document.getElementById('btn-stop').hidden || document.getElementById('progress').textContent.startsWith('Đang kiểm tra')`);
}
const sim = await evaluate('JSON.stringify(__sim)');
const log = await evaluate(`[...document.querySelectorAll('#log li:not(.detail)')].reverse().map((li) => li.textContent).join('\\n')`);
const disabledAfter = await evaluate(`document.getElementById('btn-auto').disabled || document.getElementById('cert-select').disabled`);
console.log(log);
console.log('\\n--- mô phỏng', JSON.stringify(JSON.parse(sim), null, 0));
console.log('thời gian', Date.now() - t0, 'ms; còn chạy:', running, '; điều khiển còn khoá sau khi xong:', disabledAfter);
if (consoleErrors.length) console.log('LỖI JS:', consoleErrors);

const s = JSON.parse(sim);
const problems = [];
if (running) problems.push('không kết thúc');
// 1004: ERROR_99 hai lần rồi được (để sau, thử lại); 1008: luôn ERROR_99 (bỏ qua sau 3 lần); 1014: lỗi dữ liệu.
const rejectLocal = !!process.env.SIM_REJECT_LOCAL;
const local = process.env.SIM_MODE === 'local';
const expectSaved = rejectLocal ? 0 : process.env.SIM_MANUAL ? 11 : process.env.SIM_LIMIT ? Number(process.env.SIM_LIMIT) : local ? 24 : 23;
if (!process.env.SIM_STOP_MS && s.saved.length !== expectSaved) problems.push(`mong ${expectSaved} phiếu lưu, được ${s.saved.length}`);
if (process.env.SIM_STOP_MS && !/Đã dừng theo yêu cầu/.test(log)) problems.push('không dừng theo yêu cầu');
if (s.errors.length) problems.push(...s.errors);
// Không được tốn lượt ký token vô ích: mỗi lần token ký phải ra một phiếu lưu được (trừ khi máy chủ không nhận PDF tự ký).
if (!rejectLocal && s.signHash !== s.saved.length) problems.push(`token ký ${s.signHash} lần nhưng chỉ lưu ${s.saved.length} phiếu`);
// Không còn tự chuyển sang ký tại máy khi máy chủ từ chối.
const localIds = Object.entries(s.issuers).filter(([, v]) => v).map(([k]) => k);
if (!local && localIds.length) problems.push(`cách ký máy chủ mà vẫn tự ký tại máy ${localIds.length} phiếu`);
if (localIds.some((k) => s.issuers[k] === 'JTH-CA')) problems.push('PDF tự ký lại gửi cks_issuer JTH-CA');
if (rejectLocal) {
  if (!/Dừng: máy chủ không nhận lưu PDF tự ký/.test(log)) problems.push('không dừng khi máy chủ từ chối PDF tự ký');
  if (localIds.length !== 2) problems.push(`mong dừng sau 2 lần lưu PDF tự ký bị từ chối, được ${localIds.length}`);
}
if (process.env.SIM_QUOTA) {
  if (!/Máy chủ ký đang chặn/.test(log)) problems.push('không nhận ra máy chủ chặn chung');
  if ((log.match(/Máy chủ ký mở lại/g) || []).length < 2) problems.push('không tự ký tiếp khi máy chủ mở lại');
  if (!/Tối đa phiếu\/giờ" = 10/.test(log)) problems.push('không gợi ý giới hạn phiếu/giờ');
}
if (process.env.SIM_RATE && !new RegExp(`giới hạn ${process.env.SIM_RATE} phiếu/giờ`).test(log)) problems.push('không chờ theo giới hạn phiếu/giờ');
if (!rejectLocal && !process.env.SIM_MANUAL && !process.env.SIM_LIMIT && !process.env.SIM_STOP_MS && !/Hết phiếu/.test(log)) problems.push('không báo hết phiếu');
if (disabledAfter) problems.push('điều khiển vẫn bị khoá');
if (consoleErrors.length) problems.push('có lỗi JS');
console.log(problems.length ? `THẤT BẠI: ${problems.join('; ')}` : 'ĐẠT');
ws.close(); browser.kill(); server.close();
process.exit(problems.length ? 1 : 0);
