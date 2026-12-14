// Side panel: kết nối, chọn chứng thư, tải danh sách phiếu và chạy ký hàng loạt.

import { NativeHost, FATAL_SIGNER_CODES } from '../lib/native.js';
import { portalCall } from '../lib/portal.js';
import { describeCertificate } from '../lib/cert.js';
import { fromBase64 } from '../lib/bytes.js';
import { signRecord, isPrepareRefusal } from '../lib/flow.js';
import { recordId, patientName, patientCccd, examDate, duplicateKey, formatDate, maskCccd } from '../lib/records.js';

const $ = (id) => document.getElementById(id);
const host = new NativeHost();

const VERSION = chrome.runtime.getManifest().version;
const TRACE_LIMIT = 3000;

const state = {
  certs: [], // { thumbprint, der, chain, info }
  records: [],
  running: false,
  stopRequested: false,
  stopBatch: null, // gọi để huỷ bước đang chờ khi bấm Dừng
  log: [],
  trace: [], // nhật ký chi tiết: { at, source, message }
};

// Lỗi phải dừng cả lô: lặp lại với phiếu khác cũng sẽ lỗi y hệt.
const FATAL_PORTAL_CODES = new Set(['AUTH_EXPIRED', 'PAGE_INCOMPATIBLE', 'NO_TAB', 'NO_CONTENT_SCRIPT']);

// Máy chủ CSDL KSK giới hạn tần suất gọi (HTTP 429) và có lúc từ chối hàng loạt (ERROR_99).
// Ký có điều tiết, tự nghỉ khi máy chủ bận, và dừng nếu lỗi kéo dài thay vì đốt hết danh sách.
const PACE = {
  startGapMs: 3000, // khoảng cách ban đầu giữa 2 lần bắt đầu ký một phiếu
  minGapMs: 2000, // nhanh nhất cho phép
  maxGapMs: 30000, // chậm nhất khi máy chủ liên tục báo bận
  listPageGapMs: 800, // giãn cách giữa các trang khi tải danh sách
  busyWaitMs: [20000, 45000, 90000, 120000], // nghỉ khi gặp lỗi tạm thời, tăng theo số lỗi liên tiếp
  maxAttempts: 3, // số lần thử một phiếu khi gặp lỗi tạm thời
  maxConsecutiveErrors: 4, // lỗi liên tiếp thì tạm nghỉ dài
  cooldownMs: 5 * 60000,
  maxCooldowns: 2, // nghỉ dài quá số lần này mà vẫn lỗi thì dừng hẳn
  maxScanPages: 30, // số trang tối đa dò tìm phiếu chưa xử lý mỗi lượt
  // Máy chủ ký của cổng có giới hạn lượt ký: 14/12/2026 ký được 10 phiếu rồi bị ERROR_99 với mọi phiếu.
  // Khi máy chủ chặn chung, chờ và thử lại bước chuẩn bị (chưa ký nên không tốn lượt ký, không hỏi PIN).
  probeEveryMs: 10 * 60000, // thử lại mỗi 10 phút khi máy chủ đang chặn
  maxBlockedMs: 16 * 3600000, // chặn quá 16 giờ thì dừng hẳn
  refusalTriesPerRecord: 3, // một phiếu bị từ chối riêng (phiếu khác vẫn ký được) quá số lần này thì bỏ qua
  rateWindowMs: 3600000, // khung tính "Tối đa phiếu/giờ"
};
const AUTO_CHUNK = 10; // chế độ tự động: mỗi lượt lấy 10 phiếu
// __kskTimeScale chỉ dùng trong bài mô phỏng (scripts/runner-sim.mjs) để chạy nhanh các khoảng nghỉ.
const scaled = (ms) => ms * (globalThis.__kskTimeScale || 1);
const sleep = (ms) => new Promise((r) => setTimeout(r, scaled(ms)));
const isRateLimited = (e) => /\bHTTP 429\b|\b429\b.*quá nhiều|Too Many Requests/i.test(`${e && e.message}`) || (e && e.status === 429);

// ---------------------------------------------------------------- tiện ích giao diện

function setStatus(dotId, textId, kind, text) {
  $(dotId).className = `dot ${kind}`;
  $(textId).textContent = text;
}

function addLog(kind, message, record) {
  const entry = {
    time: new Date(),
    kind,
    message,
    id: record ? recordId(record) : '',
    name: record ? patientName(record) : '',
  };
  state.log.push(entry);
  trace('kết quả', record ? `${entry.id}: ${kind}: ${message}` : message);
  const li = document.createElement('li');
  const t = document.createElement('span');
  t.className = 't';
  t.textContent = entry.time.toLocaleTimeString('vi-VN');
  const body = document.createElement('span');
  body.className = kind;
  body.textContent = record ? `${entry.name || entry.id}: ${message}` : message;
  li.append(t, body);
  $('log').prepend(li);
}

// ---------------------------------------------------------------- nhật ký chi tiết

let persistTimer = null;
function trace(source, message, at = Date.now()) {
  const entry = { at, source, message: String(message) };
  state.trace.push(entry);
  if (state.trace.length > TRACE_LIMIT) state.trace.splice(0, state.trace.length - TRACE_LIMIT);
  console.debug(`[${source}]`, entry.message);

  const li = document.createElement('li');
  li.className = 'detail';
  li.textContent = `${new Date(at).toLocaleTimeString('vi-VN')} [${source}] ${entry.message}`;
  $('log').prepend(li);
  while ($('log').children.length > 1500) $('log').lastElementChild.remove();

  // Lưu lại để xuất được cả khi đã đóng/mở lại bảng điều khiển.
  clearTimeout(persistTimer);
  persistTimer = setTimeout(() => chrome.storage.local.set({ trace: state.trace.slice(-1000) }), 1000);
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === 'ksk-trace') trace(msg.source, msg.message, msg.at);
});

const currentRound = () => Number(document.querySelector('input[name="round"]:checked').value);

function selectedCert() {
  return state.certs.find((c) => c.thumbprint === $('cert-select').value) || null;
}

async function saveSettings() {
  await chrome.storage.local.set({
    settings: {
      thumbprint: $('cert-select').value,
      round: currentRound(),
      orgFor: $('org-for').value,
      requireDoctorMatch: $('require-doctor-match').checked,
      limit: Number($('limit').value) || 0,
      auto: $('auto-mode').checked,
      signMode: $('sign-mode').value,
      rateLimit: Number($('rate-limit').value) || 0,
    },
  });
}

async function loadSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  if (!settings) return null;
  const radio = document.querySelector(`input[name="round"][value="${settings.round}"]`);
  if (radio) radio.checked = true;
  $('org-for').value = settings.orgFor || 'clinic';
  $('require-doctor-match').checked = settings.requireDoctorMatch !== false;
  $('auto-mode').checked = settings.auto !== false;
  // Bản cũ có cách ký "auto" (máy chủ từ chối thì tự ký tại máy); máy chủ không nhận PDF tự ký nên chuyển về "server".
  $('sign-mode').value = settings.signMode === 'local' ? 'local' : 'server';
  $('rate-limit').value = settings.rateLimit || '';
  $('limit').value = settings.limit ?? '';
  syncRoundOptions();
  return settings;
}

function syncRoundOptions() {
  const round = currentRound();
  $('round1-options').hidden = round !== 1;
  $('round2-options').hidden = round !== 2;
  const auto = $('auto-mode').checked;
  $('btn-auto').hidden = !auto || state.running;
  $('btn-load').hidden = auto;
  $('limit-label').textContent = auto ? 'Dừng sau (phiếu)' : 'Số phiếu tải';
  $('limit').placeholder = auto ? 'Hết' : '50';
}

// ---------------------------------------------------------------- kết nối

async function checkPortal() {
  setStatus('portal-dot', 'portal-status', '', 'Đang kiểm tra...');
  try {
    await portalCall('ping');
    const p = await portalCall('profile');
    if (p.loggedIn) setStatus('portal-dot', 'portal-status', 'ok', p.user.fullName || p.user.username || 'Đã đăng nhập');
    else setStatus('portal-dot', 'portal-status', 'warn', 'Chưa đăng nhập');
  } catch (e) {
    setStatus('portal-dot', 'portal-status', 'err', e.message);
  }
}

async function checkHost() {
  setStatus('host-dot', 'host-status', '', 'Đang kiểm tra...');
  try {
    const hello = await host.hello();
    setStatus('host-dot', 'host-status', 'ok', `Sẵn sàng (v${hello.version})`);
    return true;
  } catch (e) {
    setStatus('host-dot', 'host-status', 'err', e.message);
    return false;
  }
}

async function loadCerts(preferred) {
  const select = $('cert-select');
  select.replaceChildren();
  state.certs = [];
  try {
    const raw = await host.listCerts();
    state.certs = raw
      .map((c) => {
        try {
          const der = fromBase64(c.der);
          return { thumbprint: c.thumbprint, der, chain: (c.chain || []).map(fromBase64), info: describeCertificate(der) };
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => Number(a.info.expired) - Number(b.info.expired));
  } catch (e) {
    addLog('error', `Không đọc được chứng thư: ${e.message}`);
  }
  if (!state.certs.length) {
    const opt = new Option('Không thấy chứng thư. Hãy cắm USB Token rồi bấm ↻', '');
    select.add(opt);
  }
  for (const c of state.certs) {
    const id = c.info.taxCode ? `MST ${c.info.taxCode}` : c.info.cccd ? `CCCD ${maskCccd(c.info.cccd)}` : '';
    const label = `${c.info.commonName}${id ? ` (${id})` : ''} · ${c.info.provider}${c.info.expired ? ' · HẾT HẠN' : ''}`;
    select.add(new Option(label, c.thumbprint));
  }
  if (preferred && state.certs.some((c) => c.thumbprint === preferred)) select.value = preferred;
  showCertDetail();
}

function showCertDetail() {
  const c = selectedCert();
  if (!c) {
    $('cert-detail').textContent = '';
    return;
  }
  const until = c.info.notAfter.toLocaleDateString('vi-VN');
  const kind = c.info.isOrganization ? 'Chứng thư tổ chức' : 'Chứng thư cá nhân';
  $('cert-detail').textContent = `${kind} · ${c.info.issuerName} · hiệu lực đến ${until}${c.info.organization ? ` · ${c.info.organization}` : ''}`;
}

// ---------------------------------------------------------------- danh sách phiếu

async function loadRecords() {
  const round = currentRound();
  const status = round === 1 ? 'init' : 'inprogress';
  const limit = Math.min(Math.max(Number($('limit').value) || 50, 1), 200);
  const idNumber = $('filter-cccd').value.replace(/\D/g, '');
  $('btn-load').disabled = true;
  try {
    const items = [];
    const size = Math.min(limit, 50);
    for (let page = 1; items.length < limit; page++) {
      if (page > 1) await sleep(PACE.listPageGapMs);
      const res = await portalCall('listRecords', { status, page, size, idNumber });
      items.push(...res.items);
      const pages = res.pages || Math.ceil((res.total || 0) / size);
      if (!res.items.length || page >= pages || page >= 100) break;
    }
    state.records = items.slice(0, limit);
    renderRecords({ caption: `${state.records.length} phiếu` });
    addLog('info', `Tải ${state.records.length} phiếu ${round === 1 ? 'chưa ký' : 'chờ ký cơ sở'}.`);
  } catch (e) {
    addLog('error', `Không tải được danh sách: ${e.message}`);
  } finally {
    $('btn-load').disabled = false;
  }
}

function renderRecords({ readOnly = false, caption = '' } = {}) {
  const body = $('records-body');
  body.replaceChildren();
  const seen = new Set();
  for (const r of state.records) {
    const key = duplicateKey(r);
    const dup = key && seen.has(key);
    if (key) seen.add(key);
    const tr = document.createElement('tr');
    if (dup) tr.className = 'dup';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = !dup;
    cb.disabled = readOnly;
    cb.dataset.id = recordId(r);
    const cells = [cb, patientName(r), maskCccd(patientCccd(r)), formatDate(examDate(r)) + (dup ? ' (trùng)' : '')];
    for (const c of cells) {
      const td = document.createElement('td');
      if (c instanceof Node) td.append(c);
      else td.textContent = c;
      tr.append(td);
    }
    body.append(tr);
  }
  $('records').hidden = false;
  $('records-count').textContent = caption || `${state.records.length} phiếu`;
  $('select-all').disabled = readOnly;
  $('btn-sign').hidden = readOnly || state.running;
  $('select-all').checked = true;
}

function selectedRecords() {
  const ids = new Set([...$('records-body').querySelectorAll('input[type="checkbox"]:checked')].map((cb) => cb.dataset.id));
  return state.records.filter((r) => ids.has(recordId(r)));
}

// ---------------------------------------------------------------- ký hàng loạt

// Nhịp ký tự điều chỉnh: thuận lợi thì nhanh dần tới mức sàn; máy chủ báo bận (429, ERROR_99, 5xx, quá giờ)
// thì giãn gấp đôi và tạm nghỉ trước khi thử lại.
class Pacer {
  constructor() {
    this.gap = PACE.startGapMs;
    this.last = 0;
  }
  async wait(pause) {
    const d = this.last + this.gap - Date.now();
    if (d > 0) await pause(d);
    this.last = Date.now();
  }
  ok() {
    this.gap = Math.max(PACE.minGapMs, Math.round(this.gap * 0.85));
  }
  slow() {
    this.gap = Math.min(PACE.maxGapMs, this.gap * 2);
  }
  label() {
    return `nhịp ${(this.gap / 1000).toFixed(1)} giây/phiếu`;
  }
}

// Lỗi tạm thời phía máy chủ: ký lại phiếu đó sau khi nghỉ thì có thể được.
// ERROR_99 không thuộc nhóm này: nhật ký thực tế cho thấy nó lặp lại đúng ở cùng phiếu dù đã nghỉ lâu.
const isTransient = (e) => isRateLimited(e) || e.code === 'TIMEOUT' || /\bHTTP 5\d\d\b/.test(`${e && e.message}`);

class Stopped extends Error {
  constructor() {
    super('Đã dừng theo yêu cầu.');
    this.code = 'STOPPED';
  }
}

// Kiểm tra trước khi chạy để không bắt đầu một lô chắc chắn lỗi.
async function preflight(cert, round) {
  if (!cert) return 'Chưa chọn chứng thư số.';
  if (cert.info.expired) return 'Chứng thư đã hết hạn.';
  try {
    await host.hello();
  } catch (e) {
    return `Phần mềm ký chưa sẵn sàng: ${e.message}`;
  }
  try {
    const p = await portalCall('profile');
    if (!p.loggedIn) return 'Chưa đăng nhập CSDL KSK (hoặc phiên đã hết hạn). Hãy đăng nhập lại rồi bấm "Kiểm tra lại".';
  } catch (e) {
    return e.message;
  }
  if (round === 2 && !cert.info.taxCode) {
    if (!confirm('Chứng thư đang chọn không có mã số thuế (không phải chứng thư tổ chức). Vẫn ký Lần 2?')) return 'Đã huỷ.';
  }
  if (round === 1 && cert.info.isOrganization) {
    if (!confirm('Chứng thư đang chọn là chứng thư tổ chức. Lần 1 cần chứng thư cá nhân của bác sĩ. Vẫn tiếp tục?')) return 'Đã huỷ.';
  }
  return '';
}

function newSession(cert, round) {
  let stop;
  const stopSignal = new Promise((_, reject) => (stop = () => reject(new Stopped())));
  stopSignal.catch(() => {});
  state.stopBatch = stop;
  return {
    cert,
    round,
    options: { orgFor: $('org-for').value, requireDoctorMatch: $('require-doctor-match').checked, signMode: $('sign-mode').value },
    pin: $('pin').value.trim() || undefined,
    pacer: new Pacer(),
    stopSignal,
    pause: (ms) => Promise.race([sleep(ms), stopSignal]),
    done: new Set(), // khoá CCCD + ngày khám đã ký trong phiên (chặn ký trùng)
    processed: new Set(), // mã phiếu đã xử lý xong trong phiên, không lấy lại
    attempts: new Map(), // số lần thử theo mã phiếu khi gặp lỗi tạm thời
    rateLimit: Math.max(0, Math.floor(Number($('rate-limit').value) || 0)), // tối đa phiếu ký/giờ, 0 = không giới hạn
    signedAt: [], // thời điểm ký xong từng phiếu, để tính giới hạn phiếu/giờ
    refusedIds: new Set(), // các phiếu liên tiếp bị máy chủ từ chối ở bước chuẩn bị
    refusals: new Map(), // mã phiếu -> số lần bị từ chối riêng
    blocked: null, // { since, probes, code }: máy chủ ký đang chặn chung
    served: { count: 0, first: 0, last: 0 }, // phiếu ký được qua máy chủ kể từ lúc bắt đầu / máy chủ mở lại
    counts: { signed: 0, skipped: 0, error: 0 },
    consecutiveErrors: 0,
    cooldowns: 0,
    localSaveRefusals: 0,
    seq: 0,
  };
}

const hhmm = (t) => new Date(t).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
const minutesOf = (ms) => Math.max(0, Math.round(ms / 60000));

// Chờ đến một thời điểm (đồng hồ thật), hiện đếm ngược; bấm Dừng thì thoát ngay.
async function waitUntil(s, until, label) {
  const tick = () => ($('progress').textContent = `${label} ${hhmm(until)} (còn khoảng ${Math.max(1, Math.ceil((until - Date.now()) / 60000))} phút). Bấm Dừng nếu không muốn chờ.`);
  tick();
  const timer = setInterval(tick, 15000);
  try {
    await Promise.race([new Promise((r) => setTimeout(r, Math.max(0, until - Date.now()))), s.stopSignal]);
  } finally {
    clearInterval(timer);
  }
}

// "Tối đa phiếu/giờ": đủ số phiếu trong 60 phút gần nhất thì chờ, để không chạm giới hạn lượt ký của máy chủ.
async function respectRateLimit(s) {
  if (!s.rateLimit) return;
  const windowMs = scaled(PACE.rateWindowMs);
  for (;;) {
    const now = Date.now();
    s.signedAt = s.signedAt.filter((t) => now - t < windowMs);
    if (s.signedAt.length < s.rateLimit) return;
    const until = s.signedAt[0] + windowMs + scaled(5000);
    addLog('info', `Đã ký ${s.signedAt.length} phiếu trong 60 phút gần nhất (giới hạn ${s.rateLimit} phiếu/giờ). Chờ đến ${hhmm(until)} rồi ký tiếp.`);
    await waitUntil(s, until, 'Đủ giới hạn phiếu/giờ, ký tiếp lúc');
  }
}

const servedText = (w) => (w.count ? `${w.count} phiếu (${hhmm(w.first)}–${hhmm(w.last)})` : '0 phiếu');

/**
 * Máy chủ từ chối ở bước chuẩn bị (token chưa ký gì).
 *   - Một phiếu bị từ chối: có thể chỉ riêng phiếu đó, thử phiếu khác trước ('defer').
 *   - Hai phiếu khác nhau liên tiếp bị từ chối: máy chủ chặn chung. Chờ, cứ PACE.probeEveryMs thử lại.
 *     Mỗi lần thử dùng phiếu kế tiếp ('defer'), để vài phiếu lỗi riêng không giữ cả lô chờ mãi.
 */
async function handleRefusal(s, record, id, e) {
  const code = e.code || 'HTTP 4xx';
  if (s.blocked) {
    s.blocked.probes++;
    const waited = Date.now() - s.blocked.since;
    trace('máy chủ', `Thử lại lần ${s.blocked.probes} với phiếu ${id}: máy chủ vẫn chặn (${code}), đã chờ ${minutesOf(waited)} phút.`);
    if (waited >= scaled(PACE.maxBlockedMs)) {
      addLog('error', `Dừng: máy chủ ký chặn liên tục từ ${hhmm(s.blocked.since)} (${Math.round(waited / 3600000)} giờ, ${s.blocked.probes} lần thử lại). Liên hệ quản trị CSDL KSK về định mức/lượt ký.`);
      return 'stop';
    }
    await waitUntil(s, Date.now() + scaled(PACE.probeEveryMs), `Máy chủ ký đang chặn từ ${hhmm(s.blocked.since)}. Thử lại lúc`);
    return 'defer';
  }

  s.refusedIds.add(id);
  if (s.refusedIds.size < 2) {
    const n = (s.refusals.get(id) || 0) + 1;
    s.refusals.set(id, n);
    if (n >= PACE.refusalTriesPerRecord) {
      s.processed.add(id);
      s.counts.error++;
      addLog('error', `Máy chủ ký từ chối phiếu này ${n} lần (${code}: ${e.message}). Bỏ qua phiếu này; nếu phiếu khác cũng bị thì máy chủ đang chặn chung.`, record);
      s.refusedIds.clear();
      return 'ok';
    }
    addLog('info', `Máy chủ ký từ chối (${code}: ${e.message}). Thử phiếu khác để xem máy chủ có chặn chung không.`, record);
    return 'defer';
  }

  // Hai phiếu khác nhau liên tiếp bị từ chối: máy chủ chặn chung.
  s.blocked = { since: Date.now(), probes: 0, code };
  addLog(
    'error',
    `Máy chủ ký đang chặn (${code}) từ ${hhmm(s.blocked.since)}: ${s.refusedIds.size} phiếu khác nhau liên tiếp bị từ chối ở bước chuẩn bị. ` +
      `Trước đó đã ký được ${servedText(s.served)} qua máy chủ kể từ ${s.served.reopenedAt ? `lúc máy chủ mở lại (${hhmm(s.served.reopenedAt)})` : 'lúc bắt đầu'}. ` +
      `Extension sẽ chờ và cứ ${PACE.probeEveryMs / 60000} phút thử lại 1 lần (bước chuẩn bị chưa ký nên không tốn lượt ký, không hỏi PIN); máy chủ mở lại thì tự ký tiếp.`,
  );
  await waitUntil(s, Date.now() + scaled(PACE.probeEveryMs), 'Máy chủ ký đang chặn. Thử lại lúc');
  return 'defer';
}

// Máy chủ vừa nhận ký lại sau thời gian chặn: ghi lại số liệu để biết giới hạn của máy chủ.
function serverReopened(s) {
  const b = s.blocked;
  const now = Date.now();
  const before = s.served;
  const span = before.count ? now - before.first : 0;
  let hint = '';
  if (!b.probes) {
    // Nhận lại ngay ở lần thử đầu: nhiều khả năng chỉ là vài phiếu lỗi riêng nằm cạnh nhau, không phải giới hạn lượt ký.
    hint = ' Máy chủ nhận ngay ở lần thử đầu: lần "chặn" vừa rồi có thể chỉ do vài phiếu bị từ chối riêng.';
  } else if (before.count && !s.rateLimit) {
    hint =
      ` Gợi ý: máy chủ cho ký ${before.count} phiếu rồi chặn, ${minutesOf(now - before.first)} phút sau tính từ phiếu đầu thì mở lại.` +
      (span <= 2 * scaled(PACE.rateWindowMs) ? ` Đặt "Tối đa phiếu/giờ" = ${before.count} để ký đều, không bị chặn lại.` : ' Có thể là định mức theo ngày.');
  }
  addLog('info', `Máy chủ ký mở lại lúc ${hhmm(now)} sau ${minutesOf(now - b.since)} phút chặn (${b.probes} lần thử lại). Lần trước ký được ${servedText(before)} rồi bị chặn.${hint}`);
  s.blocked = null;
  s.served = { count: 0, first: 0, last: 0, reopenedAt: now };
}

/**
 * Ký một phiếu với điều tiết tốc độ và phân loại lỗi.
 * @returns {'ok'|'retry'|'defer'|'stop'}
 *   retry: phiếu chưa xong, thử lại chính phiếu này; defer: thử phiếu khác trước, phiếu này để sau.
 */
async function signOne(s, record, total) {
  const id = recordId(record);
  const key = duplicateKey(record);
  if (key && s.done.has(key)) {
    s.processed.add(id);
    s.counts.skipped++;
    addLog('skipped', 'Bỏ qua: trùng CCCD và ngày khám với phiếu khác đã ký trong phiên', record);
    return 'ok';
  }
  await respectRateLimit(s);
  await s.pacer.wait(s.pause);
  s.seq++;
  const options = s.options;
  const progress = stepTracker(s.seq, total, patientName(record), id, s.pacer.label());
  try {
    const res = await Promise.race([
      signRecord({ record, round: s.round, cert: s.cert, options, pin: s.pin, portalCall, host, onStep: progress.step, log: (m) => trace('phiếu', m) }),
      s.stopSignal,
    ]);
    progress.done();
    s.processed.add(id);
    s.consecutiveErrors = 0;
    s.cooldowns = 0;
    s.localSaveRefusals = 0;
    s.refusedIds.clear();
    s.pacer.ok();
    s.counts[res.outcome]++;
    if (res.outcome === 'signed') {
      s.pin = undefined; // khoá đã mở, các phiếu sau không cần gửi PIN nữa
      const now = Date.now();
      if (s.blocked) serverReopened(s);
      s.signedAt.push(now);
      if (res.via === 'server') {
        if (!s.served.count) s.served.first = now;
        s.served.count++;
        s.served.last = now;
      }
      if (key) s.done.add(key);
      addLog('signed', `Đã ký ${res.via === 'local' ? 'tại máy' : 'qua máy chủ'} (trang ${res.page})${res.reason ? `. Lưu ý: ${res.reason}` : ''}`, record);
    } else {
      addLog(res.outcome, res.reason, record);
    }
    return 'ok';
  } catch (e) {
    progress.done(e);
    if (e.code === 'STOPPED') throw e;
    if (FATAL_SIGNER_CODES.has(e.code) || FATAL_PORTAL_CODES.has(e.code)) {
      s.counts.error++;
      addLog('error', e.message, record);
      addLog(
        'error',
        e.code === 'PAGE_INCOMPATIBLE'
          ? 'Dừng: trang CSDL KSK chưa tương thích (xem "Chẩn đoán trang").'
          : e.code === 'AUTH_EXPIRED'
            ? 'Dừng: phiên đăng nhập CSDL KSK đã hết. Đăng nhập lại rồi chạy tiếp.'
            : 'Dừng để bảo vệ USB Token / phiên đăng nhập.',
      );
      return 'stop';
    }
    if (isPrepareRefusal(e)) return handleRefusal(s, record, id, e);
    s.consecutiveErrors++;
    if (isTransient(e)) {
      s.pacer.slow();
      const tries = (s.attempts.get(id) || 0) + 1;
      s.attempts.set(id, tries);
      const wait = PACE.busyWaitMs[Math.min(s.consecutiveErrors, PACE.busyWaitMs.length) - 1];
      if (tries < PACE.maxAttempts) {
        addLog('info', `Máy chủ đang bận (${e.code || 'lỗi tạm thời'}): ${e.message.replace(/\.+$/, '')}. Nghỉ ${Math.round(wait / 1000)} giây rồi ký lại, ${s.pacer.label()}.`, record);
        await s.pause(wait);
        return 'retry';
      }
    }
    s.processed.add(id);
    s.counts.error++;
    // PDF tự ký tại máy (chữ ký đã tự kiểm tra hợp lệ) mà máy chủ vẫn không nhận lưu: thử tiếp chỉ tốn lượt ký của token.
    if (e.stage === 'save-local' && /\bHTTP 4\d\d\b/.test(`${e.message}`) && !isTransient(e)) {
      s.localSaveRefusals++;
      if (s.localSaveRefusals >= 2) {
        addLog('error', e.message, record);
        addLog(
          'error',
          `Dừng: máy chủ không nhận lưu PDF tự ký tại máy (${e.code || 'HTTP 4xx'}, ${s.localSaveRefusals} phiếu liên tiếp). ` +
            'Chọn cách ký "Qua máy chủ cổng".',
        );
        return 'stop';
      }
    }
    addLog('error', e.code === 'ERROR_99' ? `Máy chủ ký từ chối (ERROR_99): ${e.message}` : e.message, record);
    if (s.consecutiveErrors >= PACE.maxConsecutiveErrors) {
      s.cooldowns++;
      if (s.cooldowns > PACE.maxCooldowns) {
        addLog('error', `Dừng: máy chủ liên tục từ chối (${s.consecutiveErrors} lỗi liên tiếp, đã nghỉ ${PACE.maxCooldowns} lần). Đợi 15–30 phút rồi chạy lại.`);
        return 'stop';
      }
      addLog('info', `${s.consecutiveErrors} phiếu lỗi liên tiếp, tạm nghỉ ${PACE.cooldownMs / 60000} phút cho máy chủ hồi lại.`);
      s.pacer.slow();
      await s.pause(PACE.cooldownMs);
      s.consecutiveErrors = 0;
    }
    return 'ok';
  }
}

// Chế độ tay: ký các phiếu đã chọn trong danh sách đang hiển thị.
async function runSelected(s) {
  const records = selectedRecords();
  if (!records.length) return addLog('error', 'Chưa chọn phiếu nào.');
  addLog('info', `Bắt đầu ký Lần ${s.round}: ${records.length} phiếu.`);
  const queue = [...records];
  for (let i = 0; i < queue.length; i++) {
    if (state.stopRequested) throw new Stopped();
    const r = await signOne(s, queue[i], records.length);
    if (r === 'stop') return;
    if (r === 'retry') i--;
    if (r === 'defer') queue.push(queue[i]); // thử lại sau các phiếu khác
  }
}

// Lấy tối đa AUTO_CHUNK phiếu chưa xử lý trong phiên. Phiếu ký xong rời khỏi danh sách,
// phiếu bỏ qua/lỗi vẫn nằm lại nên bắt đầu dò từ trang ước lượng sau chúng.
async function nextChunk(s, status, idNumber) {
  const leftover = [...s.processed].length - s.counts.signed;
  const firstPage = Math.max(1, Math.floor(Math.max(leftover, 0) / AUTO_CHUNK) + 1);
  const scan = async (from) => {
    for (let page = from, n = 0; n < PACE.maxScanPages; page++, n++) {
      if (n > 0) await s.pause(PACE.listPageGapMs);
      const res = await portalCall('listRecords', { status, page, size: AUTO_CHUNK, idNumber });
      const fresh = res.items.filter((r) => !s.processed.has(recordId(r)));
      if (fresh.length) return fresh;
      const pages = res.pages || Math.ceil((res.total || 0) / AUTO_CHUNK);
      if (res.items.length < AUTO_CHUNK || page >= pages) return [];
    }
    return [];
  };
  const found = await scan(firstPage);
  return found.length || firstPage === 1 ? found : scan(1);
}

// Chế độ tự động: lấy 10 phiếu, ký xong tự lấy tiếp, đến khi hết phiếu, đủ giới hạn hoặc bấm Dừng.
async function runAuto(s) {
  const status = s.round === 1 ? 'init' : 'inprogress';
  const idNumber = $('filter-cccd').value.replace(/\D/g, '');
  const cap = Math.min(Math.max(Number($('limit').value) || 0, 0), 100000) || Infinity;
  addLog('info', `Bắt đầu ký tự động Lần ${s.round}: mỗi lượt ${AUTO_CHUNK} phiếu${cap !== Infinity ? `, dừng sau ${cap} phiếu` : ''}.`);
  let chunkNo = 0;
  for (;;) {
    if (state.stopRequested) throw new Stopped();
    if (s.processed.size >= cap) {
      addLog('info', `Đã đủ giới hạn ${cap} phiếu của phiên.`);
      return;
    }
    let chunk;
    try {
      chunk = await nextChunk(s, status, idNumber);
    } catch (e) {
      if (e.code === 'STOPPED') throw e;
      if (FATAL_PORTAL_CODES.has(e.code)) {
        addLog('error', `Không lấy được danh sách: ${e.message}`);
        return;
      }
      s.pacer.slow();
      s.cooldowns++;
      if (s.cooldowns > PACE.maxCooldowns) {
        addLog('error', `Dừng: không lấy được danh sách sau nhiều lần thử (${e.message}).`);
        return;
      }
      addLog('info', `Không lấy được danh sách (${e.message}). Nghỉ ${PACE.cooldownMs / 60000} phút rồi thử lại.`);
      await s.pause(PACE.cooldownMs);
      continue;
    }
    if (!chunk.length) {
      addLog('info', `Hết phiếu ${s.round === 1 ? 'chưa ký' : 'chờ ký cơ sở'}.`);
      return;
    }
    chunkNo++;
    state.records = chunk;
    renderRecords({ readOnly: true, caption: `Lượt ${chunkNo}: ${chunk.length} phiếu` });
    trace('lô', `Lượt ${chunkNo}: ${chunk.map(recordId).join(', ')}`);
    for (let i = 0; i < chunk.length && s.processed.size < cap; i++) {
      if (state.stopRequested) throw new Stopped();
      const r = await signOne(s, chunk[i], cap === Infinity ? 0 : cap);
      if (r === 'stop') return;
      if (r === 'retry') i--;
      // 'defer': phiếu chưa vào danh sách đã xử lý nên lượt lấy danh sách sau sẽ lấy lại nó.
    }
  }
}

async function startRun(auto) {
  if (state.running) return;
  const cert = selectedCert();
  const round = currentRound();
  state.running = true; // khoá ngay để bấm đúp không chạy 2 lô
  toggleRunning(true, auto);
  $('progress').textContent = 'Đang kiểm tra trước khi ký...';
  try {
    const problem = await preflight(cert, round);
    if (problem) {
      addLog('error', problem);
      return;
    }
    if (auto) {
      const cap = Number($('limit').value) || 0;
      const msg =
        `Tự động ký Lần ${round} bằng chứng thư "${cert.info.commonName}".\n` +
        `Mỗi lượt lấy ${AUTO_CHUNK} phiếu, ký xong tự lấy tiếp ${cap ? `cho đến ${cap} phiếu` : 'cho đến khi hết'}.\n` +
        'Trong lúc chạy đừng đóng/tải lại trang CSDL KSK và đừng đăng nhập tài khoản này ở nơi khác.';
      if (!confirm(msg)) return;
    }
    await saveSettings();
    state.stopRequested = false;
    const s = newSession(cert, round);
    trace('lô', `${auto ? 'Tự động' : 'Đã chọn'}, Lần ${round}, cách ký ${s.options.signMode}, chứng thư ${cert.info.commonName} (${cert.info.provider}), PIN ${s.pin ? 'nhập sẵn' : 'driver tự hỏi'}`);
    try {
      await (auto ? runAuto(s) : runSelected(s));
    } catch (e) {
      if (e.code !== 'STOPPED') throw e;
      addLog('info', 'Đã dừng theo yêu cầu. Phiếu đang xử lý dở có thể vẫn hoàn tất ở phía sau; hãy tải lại danh sách để kiểm tra.');
    }
    addLog('info', `Kết thúc: ${s.counts.signed} đã ký, ${s.counts.skipped} bỏ qua, ${s.counts.error} lỗi.`);
  } catch (e) {
    addLog('error', `Lỗi ngoài dự kiến: ${e.message}`);
  } finally {
    state.stopBatch = null;
    state.running = false;
    $('progress').textContent = '';
    toggleRunning(false, auto);
  }
}

// Hiển thị bước đang chạy kèm số giây đã chờ; ghi thời gian từng bước vào nhật ký chi tiết.
function stepTracker(index, total, name, id, pace = '') {
  let current = null;
  let started = 0;
  const recordStart = Date.now();
  const hints = {
    'Dựng PDF phiếu': 'Lần đầu phải dò bộ dựng PDF của trang, có thể mất 30-60 giây.',
    'Ký bằng USB Token': 'Đang chờ USB Token. Nếu có hộp thoại nhập PIN, nó có thể bị che sau cửa sổ trình duyệt: thử Alt+Tab hoặc xem thanh tác vụ.',
  };
  const render = () => {
    if (!current) return;
    const secs = Math.round((Date.now() - started) / 1000);
    const el = $('progress');
    el.textContent = `${total ? `${index}/${total}` : `#${index}`} · ${name} · ${current} (${secs} giây)${pace ? ` · ${pace}` : ''}`;
    if (secs >= 15 && hints[current]) {
      const hint = document.createElement('span');
      hint.className = 'hint';
      hint.textContent = hints[current];
      el.append(hint);
    }
  };
  const timer = setInterval(render, 1000);
  const finish = () => {
    if (current) trace('bước', `${id}: ${current} xong sau ${Date.now() - started} ms`);
  };
  return {
    step(label) {
      finish();
      current = label;
      started = Date.now();
      trace('bước', `${id}: ${label}...`);
      render();
    },
    done(error) {
      clearInterval(timer);
      if (error) trace('bước', `${id}: ${current || 'bắt đầu'} LỖI sau ${Date.now() - started} ms: ${error.code || ''} ${error.message}`);
      else finish();
      trace('bước', `${id}: tổng ${Date.now() - recordStart} ms`);
      current = null;
    },
  };
}

// Trong lúc ký khoá mọi điều khiển có thể làm sai lô đang chạy.
function toggleRunning(running, auto = false) {
  $('btn-stop').hidden = !running;
  $('btn-stop').disabled = false;
  $('btn-sign').hidden = running || auto || !state.records.length;
  const ids = ['btn-load', 'btn-auto', 'btn-certs', 'cert-select', 'btn-recheck', 'btn-diagnose', 'pin', 'auto-mode', 'sign-mode', 'limit', 'rate-limit', 'filter-cccd', 'require-doctor-match', 'org-for', 'select-all'];
  for (const id of ids) $(id).disabled = running;
  document.querySelectorAll('input[name="round"], #records-body input').forEach((el) => (el.disabled = running));
  if (running) $('records').hidden = false;
  syncRoundOptions();
}

// ---------------------------------------------------------------- xuất nhật ký

function exportCsv() {
  const esc = (v) => {
    let s = String(v ?? '');
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // chặn công thức khi mở bằng Excel
    return `"${s.replace(/"/g, '""')}"`;
  };
  const rows = [['Thời gian', 'Kết quả', 'Mã phiếu', 'Họ tên', 'Ghi chú']];
  for (const e of state.log) rows.push([e.time.toLocaleString('vi-VN'), e.kind, e.id, e.name, e.message]);
  const csv = '﻿' + rows.map((r) => r.map(esc).join(',')).join('\r\n');
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `nhat-ky-ky-so-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

async function exportTrace() {
  const lines = [
    `KSK Signer v${VERSION} - nhật ký chi tiết`,
    `Thời điểm xuất: ${new Date().toLocaleString('vi-VN')}`,
    `Trình duyệt: ${navigator.userAgent}`,
    '',
    '== Nhật ký extension ==',
    ...state.trace.map((e) => `${new Date(e.at).toLocaleString('vi-VN')} [${e.source}] ${e.message}`),
    '',
    '== Log phần mềm ký (host) ==',
  ];
  try {
    const log = await host.getLog();
    lines.push(`(${log.path})`, ...log.lines);
  } catch (e) {
    lines.push(`Không lấy được log host: ${e.message}`);
  }
  const url = URL.createObjectURL(new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/plain;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `ksk-signer-nhat-ky-${new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19)}.txt`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// ---------------------------------------------------------------- khởi động

async function recheck() {
  const settings = await chrome.storage.local.get('settings').then((s) => s.settings || {});
  await Promise.all([
    checkPortal(),
    (async () => {
      if (await checkHost()) await loadCerts(settings.thumbprint);
    })(),
  ]);
}

$('btn-recheck').addEventListener('click', recheck);
$('btn-certs').addEventListener('click', async () => {
  await host.forgetKeys();
  await loadCerts($('cert-select').value);
});
$('cert-select').addEventListener('change', () => {
  showCertDetail();
  saveSettings();
});
$('btn-diagnose').addEventListener('click', async () => {
  const out = $('diagnose-output');
  out.hidden = false;
  out.textContent = 'Đang chẩn đoán (có thể mất vài chục giây)...';
  try {
    const report = await portalCall('diagnose');
    out.textContent = JSON.stringify(report, null, 2);
    trace('chẩn đoán', JSON.stringify(report));
  } catch (e) {
    out.textContent = e.message;
  }
});
document.querySelectorAll('input[name="round"]').forEach((r) =>
  r.addEventListener('change', () => {
    syncRoundOptions();
    $('records').hidden = true;
    state.records = [];
    saveSettings();
  }),
);
$('btn-load').addEventListener('click', loadRecords);
$('select-all').addEventListener('change', (e) => {
  $('records-body').querySelectorAll('input[type="checkbox"]').forEach((cb) => (cb.checked = e.target.checked));
});
$('btn-sign').addEventListener('click', () => startRun(false));
$('btn-auto').addEventListener('click', () => startRun(true));
$('sign-mode').addEventListener('change', saveSettings);
$('rate-limit').addEventListener('change', saveSettings);
$('auto-mode').addEventListener('change', () => {
  syncRoundOptions();
  saveSettings();
});
$('btn-stop').addEventListener('click', () => {
  if (!state.running) return;
  state.stopRequested = true;
  if (state.stopBatch) state.stopBatch();
  $('btn-stop').disabled = true;
  $('progress').textContent = 'Đang dừng...';
});
// Đóng bảng điều khiển giữa chừng sẽ cắt ngang phiếu đang ký: hỏi lại.
window.addEventListener('beforeunload', (e) => {
  if (state.running) e.preventDefault();
});
$('btn-export').addEventListener('click', exportCsv);
$('btn-export-trace').addEventListener('click', exportTrace);
$('show-detail').addEventListener('change', (e) => {
  $('log').classList.toggle('hide-detail', !e.target.checked);
  chrome.storage.local.set({ showDetail: e.target.checked });
});

(async () => {
  const saved = await chrome.storage.local.get(['trace', 'showDetail']);
  $('show-detail').checked = !!saved.showDetail;
  $('log').classList.toggle('hide-detail', !saved.showDetail);
  // Nhật ký của lần mở trước (để xuất được sau khi đóng bảng điều khiển).
  for (const e of saved.trace || []) trace(e.source, e.message, e.at);
  trace('khởi động', `KSK Signer v${VERSION}`);
  await loadSettings();
  await recheck();
})();
