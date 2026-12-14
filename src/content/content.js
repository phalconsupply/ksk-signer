// Content script (isolated world) trên admin.csdlksk.vn.
// - Gọi REST API của cổng bằng chính phiên đăng nhập (cookie) của tab.
// - Chuyển các lệnh cần mã của trang (dựng PDF, lưu phiếu) sang page bridge (MAIN world).
// Side panel gửi lệnh tới đây bằng chrome.tabs.sendMessage({ target: 'ksk-content', cmd, args }).

import { toBase64, isPdf } from '../lib/bytes.js';

const VERSION = '0.1.10';
const ORIGIN = location.origin;
const LIST_PATH = '/api/checkup/health-examinations';

class PortalError extends Error {
  constructor(message, { status = 0, code = '', transient = false } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.transient = transient;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Gửi dòng nhật ký chi tiết về side panel (nếu đang mở). Che số CCCD trong URL.
function trace(source, message) {
  const text = String(message).replace(/(id_number=)\d+/g, '$1***');
  console.debug(`[KSK Signer/${source}]`, text);
  chrome.runtime.sendMessage({ type: 'ksk-trace', source, message: text, at: Date.now() }).catch(() => {});
}

// ---------------------------------------------------------------- REST API của cổng

async function portalFetch(path, { method = 'GET', body, as = 'json', timeout = 30000, retries = method === 'GET' ? 2 : 0 } = {}) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt) await sleep(Math.min(400 * 2 ** (attempt - 1), 4000) + Math.random() * 250);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    const t0 = performance.now();
    try {
      const res = await fetch(ORIGIN + path, {
        method,
        credentials: 'include',
        headers: { Accept: as === 'json' ? 'application/json' : '*/*', 'Accept-Language': 'vi', ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: ctrl.signal,
      });
      trace('api', `${method} ${path.split('?')[0]} -> ${res.status} (${Math.round(performance.now() - t0)} ms)`);
      if (as === 'bytes' && res.ok) return new Uint8Array(await res.arrayBuffer());
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        /* không phải JSON */
      }
      const header = json && json.header;
      if (res.status === 401 || res.status === 403 || (header && header.res_code === 'CM_AUTH_EXPIRED')) {
        throw new PortalError('Phiên đăng nhập CSDL KSK đã hết hạn. Hãy đăng nhập lại trên trang.', { status: res.status, code: 'AUTH_EXPIRED' });
      }
      if (!res.ok) {
        const msg = (header && header.res_msg) || (json && json.message) || text.slice(0, 200) || res.statusText;
        throw new PortalError(`[HTTP ${res.status}] ${msg}`, { status: res.status, transient: res.status >= 500 || res.status === 429 });
      }
      if (header && header.success === false) throw new PortalError(header.res_msg || 'Cổng CSDL KSK báo lỗi.', { code: header.res_code || '' });
      return json;
    } catch (e) {
      lastError =
        e instanceof PortalError
          ? e
          : new PortalError(e.name === 'AbortError' ? 'Quá thời gian chờ cổng CSDL KSK phản hồi.' : e.message, { transient: true });
      if (!lastError.transient) break;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError;
}

function unwrapList(json) {
  const d = (json && json.data) || {};
  const items = Array.isArray(d) ? d : Array.isArray(d.data) ? d.data : Array.isArray(d.content) ? d.content : Array.isArray(d.items) ? d.items : [];
  const total = d.total_elements ?? d.totalElements ?? d.total ?? items.length;
  const pages = d.total_pages ?? d.totalPages ?? null;
  return { items, total, pages };
}

async function listRecords({ status = 'init', page = 1, size = 50, type = '', idNumber = '' } = {}) {
  const q = new URLSearchParams({ page_number: String(page), page_size: String(size), status });
  if (type) q.set('type', type);
  if (idNumber) q.set('id_number', idNumber);
  return unwrapList(await portalFetch(`${LIST_PATH}?${q}`));
}

async function getRecord({ id }) {
  const json = await portalFetch(`${LIST_PATH}/${encodeURIComponent(id)}`);
  return (json && json.data) || json;
}

// Tệp PDF đã lưu trên cổng (đã có chữ ký Lần 1), dùng cho bước ký Lần 2.
async function downloadSignedPdf({ id }) {
  const enc = encodeURIComponent(id);
  const urls = [`${LIST_PATH}/${enc}/ca/download?source=MANUAL`, `${LIST_PATH}/${enc}/ca/download`];
  let lastError = null;
  for (const url of urls) {
    try {
      const bytes = await portalFetch(url, { as: 'bytes', timeout: 60000 });
      if (isPdf(bytes)) return { pdfBase64: toBase64(bytes) };
      lastError = new PortalError('Tệp tải về không phải PDF.');
    } catch (e) {
      if (e.code === 'AUTH_EXPIRED') throw e;
      lastError = e;
    }
  }
  // Một số bản ghi trả PDF trực tiếp trong trường base64_ca của chi tiết phiếu.
  const record = await getRecord({ id });
  const b64 = record && typeof record.base64_ca === 'string' ? record.base64_ca.replace(/^data:[^,]*,/, '') : '';
  if (b64.length > 100) return { pdfBase64: b64 };
  throw lastError || new PortalError('Không tải được tệp phiếu đã ký Lần 1.');
}

// ---------------------------------------------------------------- page bridge

let bridge = null;

function connectBridge() {
  if (bridge) return bridge;
  bridge = new Promise((resolve, reject) => {
    const channel = new MessageChannel();
    const pending = new Map();
    let seq = 0;
    const timer = setTimeout(() => {
      bridge = null;
      reject(new Error('Không kết nối được với trang CSDL KSK. Hãy tải lại trang (F5).'));
    }, 5000);
    channel.port1.onmessage = (event) => {
      const msg = event.data || {};
      if (msg.trace) {
        trace('trang', msg.trace);
        return;
      }
      if (msg.ready) {
        clearTimeout(timer);
        resolve({
          call(cmd, args, timeout = 120000) {
            return new Promise((res, rej) => {
              const id = ++seq;
              const t = setTimeout(() => {
                pending.delete(id);
                rej(new Error(`Quá thời gian chờ trang xử lý (${cmd}).`));
              }, timeout);
              pending.set(id, { res, rej, t });
              channel.port1.postMessage({ id, cmd, args });
            });
          },
        });
        return;
      }
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      clearTimeout(p.t);
      if (msg.ok) p.res(msg.result);
      else p.rej(new PortalError(msg.error, { code: msg.code || (/\b(401|403|CM_AUTH_EXPIRED)\b/.test(msg.error) ? 'AUTH_EXPIRED' : '') }));
    };
    window.postMessage({ type: 'ksk-signer:connect' }, ORIGIN, [channel.port2]);
  });
  return bridge;
}

async function pageCall(cmd, args, timeout) {
  const b = await connectBridge();
  return b.call(cmd, args, timeout);
}

// ---------------------------------------------------------------- lệnh từ side panel

const commands = {
  ping: async () => ({ version: VERSION, url: location.href }),
  listRecords,
  getRecord,
  downloadSignedPdf,
  profile: () => pageCall('profile', {}, 20000),
  diagnose: () => pageCall('diagnose', {}, 90000),
  renderPdf: async ({ id }) => {
    const r = await pageCall('renderPdf', { recordId: id }, 120000);
    return { pdfBase64: toBase64(new Uint8Array(r.pdf)), summary: r.summary };
  },
  saveSigned: (args) => pageCall('saveSigned', args, 60000),
  tokenSignPrepare: (args) => pageCall('tokenSignPrepare', args, 75000),
  tokenSignFinalize: async (args) => {
    const r = await pageCall('tokenSignFinalize', args, 200000);
    return { pdfBase64: toBase64(new Uint8Array(r.pdf)) };
  },
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== 'ksk-content' || sender.id !== chrome.runtime.id) return false;
  const fn = commands[msg.cmd];
  if (!fn) {
    sendResponse({ ok: false, error: `Lệnh không hỗ trợ: ${msg.cmd}` });
    return false;
  }
  Promise.resolve()
    .then(() => fn(msg.args || {}))
    .then(
      (result) => sendResponse({ ok: true, result }),
      (e) => sendResponse({ ok: false, error: e.message || String(e), code: e.code || '', status: e.status || 0 }),
    );
  return true;
});
