// Gửi lệnh từ side panel tới content script trong tab admin.csdlksk.vn đang mở.

const PORTAL_URL = 'https://admin.csdlksk.vn/*';

export class PortalError extends Error {
  constructor(message, code = '') {
    super(message);
    this.code = code;
  }
}

async function findPortalTab() {
  const tabs = await chrome.tabs.query({ url: PORTAL_URL });
  if (!tabs.length) throw new PortalError('Chưa mở trang admin.csdlksk.vn. Hãy mở và đăng nhập trước.', 'NO_TAB');
  const [current] = await chrome.tabs.query({ active: true, currentWindow: true });
  const score = (t) =>
    (t.discarded ? 0 : 100) + (/\/auth\/login\b/i.test(t.url || '') ? 0 : 50) + (current && t.windowId === current.windowId ? 10 : 0) + (t.active ? 5 : 0);
  return tabs.sort((a, b) => score(b) - score(a))[0];
}

// Thời gian chờ tối đa cho từng lệnh (lần dựng PDF đầu tiên phải dò bundle của trang nên lâu hơn).
const TIMEOUTS = { renderPdf: 180000, diagnose: 180000, saveSigned: 90000, downloadSignedPdf: 90000, tokenSignPrepare: 90000, tokenSignFinalize: 220000 };

export async function portalCall(cmd, args = {}) {
  const tab = await findPortalTab();
  const timeout = TIMEOUTS[cmd] || 45000;
  let timer;
  let res;
  try {
    res = await Promise.race([
      chrome.tabs.sendMessage(tab.id, { target: 'ksk-content', cmd, args }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new PortalError(`Trang CSDL KSK không phản hồi sau ${timeout / 1000} giây (${cmd}).`, 'TIMEOUT')), timeout);
      }),
    ]);
  } catch (e) {
    if (e instanceof PortalError) throw e;
    throw new PortalError('Không kết nối được với trang CSDL KSK. Hãy tải lại trang (F5) rồi thử lại.', 'NO_CONTENT_SCRIPT');
  } finally {
    clearTimeout(timer);
  }
  if (!res) throw new PortalError('Trang CSDL KSK không phản hồi.', 'NO_RESPONSE');
  if (!res.ok) throw new PortalError(res.error || 'Lỗi không xác định từ trang CSDL KSK.', res.code || '');
  return res.result;
}
