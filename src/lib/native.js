// Kết nối tới native host (ksk-signer-host.exe) qua chrome.runtime.connectNative.

const HOST_NAME = 'vn.ksk_signer.host';

export class SignerError extends Error {
  constructor(message, code = 'ERROR') {
    super(message);
    this.code = code;
  }
}

// Lỗi phải dừng cả lô ngay để bảo vệ token (sai PIN nhiều lần sẽ khoá token).
export const FATAL_SIGNER_CODES = new Set(['PIN_INCORRECT', 'PIN_LOCKED', 'NO_TOKEN', 'CANCELLED', 'HOST_UNAVAILABLE', 'HOST_NOT_INSTALLED', 'CERT_NOT_FOUND']);

// Chuyển thông báo của Chrome khi mất kết nối native host thành hướng dẫn cụ thể.
function describeDisconnect(reason) {
  if (/not found/i.test(reason)) {
    return new SignerError('Chưa cài KSK Signer Host trên máy này: chạy "Cai dat.bat" trong gói cài đặt, rồi đóng hẳn và mở lại trình duyệt.', 'HOST_NOT_INSTALLED');
  }
  if (/forbidden|not allowed/i.test(reason)) {
    return new SignerError(`Host đã cài nhưng không cho phép extension này (ID ${chrome.runtime.id}). Cài lại host với đúng Extension ID.`, 'HOST_NOT_INSTALLED');
  }
  if (/failed to start|exited|communicating/i.test(reason)) {
    return new SignerError(
      `Không chạy được KSK Signer Host (${reason}). Kiểm tra: máy có .NET Framework 4.8, phần mềm diệt virus không chặn ksk-signer-host.exe; cài lại host nếu cần.`,
      'HOST_UNAVAILABLE',
    );
  }
  return new SignerError(`Mất kết nối với KSK Signer Host${reason ? `: ${reason}` : ''}.`, 'HOST_UNAVAILABLE');
}

export class NativeHost {
  constructor() {
    this.port = null;
    this.pending = new Map();
    this.seq = 0;
  }

  connect() {
    if (this.port) return this.port;
    const port = chrome.runtime.connectNative(HOST_NAME);
    port.onMessage.addListener((msg) => {
      const p = this.pending.get(msg && msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.ok) p.resolve(msg);
      else p.reject(new SignerError(msg.error || 'Lỗi không xác định từ USB Token.', msg.code || 'ERROR'));
    });
    port.onDisconnect.addListener(() => {
      const reason = (chrome.runtime.lastError && chrome.runtime.lastError.message) || '';
      const error = describeDisconnect(reason);
      this.port = null;
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(error);
      }
      this.pending.clear();
      this.lastDisconnect = error;
    });
    this.port = port;
    return port;
  }

  request(cmd, args = {}, timeout = 30000) {
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new SignerError('USB Token không phản hồi kịp. Đã dừng để bảo vệ thiết bị.', 'HOST_UNAVAILABLE'));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.connect().postMessage({ id, cmd, ...args });
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new SignerError(e.message, 'HOST_UNAVAILABLE'));
      }
    });
  }

  hello() {
    return this.request('hello', {}, 10000);
  }

  async listCerts() {
    return (await this.request('listCerts', {}, 30000)).certs || [];
  }

  /** Ký hash SHA-256 (Uint8Array 32 byte). Trả Uint8Array chữ ký. */
  async signHash(thumbprint, hash, pin) {
    let s = '';
    for (const b of hash) s += String.fromCharCode(b);
    // Thời gian chờ dài vì người dùng có thể đang nhập PIN trên hộp thoại của driver.
    const res = await this.request('signHash', { thumbprint, hash: btoa(s), ...(pin ? { pin } : {}) }, 120000);
    const raw = atob(res.signature);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }

  async getLog() {
    return this.request('getLog', {}, 10000);
  }

  forgetKeys() {
    return this.request('forgetKeys', {}, 10000).catch(() => null);
  }
}
