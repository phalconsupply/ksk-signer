// Tìm vị trí đặt chữ ký trên PDF phiếu khám bằng cách dò chữ trong mẫu in
// (ví dụ "NGƯỜI KẾT LUẬN" rồi dòng "(Ký, ghi rõ họ tên)" ngay bên dưới).
// Toạ độ trả về theo điểm (pt), gốc trên-trái của trang, khớp với prepareSignature().

import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';

if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getURL) {
  pdfjs.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('pdf.worker.min.mjs');
}

export const ANCHORS = {
  doctor: {
    titles: ['NGƯỜI KẾT LUẬN', 'BÁC SĨ KẾT LUẬN', 'BÁC SĨ KHÁM'],
    hints: ['(Ký số, ghi rõ họ tên)', '(Ký, ghi rõ họ tên)', '(Ký và ghi rõ họ, tên)', '(Ký và ghi rõ họ tên)'],
  },
  clinic: {
    titles: ['CƠ SỞ KHÁM BỆNH, CHỮA BỆNH', 'CƠ SỞ KHÁM BỆNH', 'THỦ TRƯỞNG ĐƠN VỊ', 'GIÁM ĐỐC'],
    hints: ['(Ký số và đóng dấu)', '(Ký, đóng dấu)', '(Ký tên và đóng dấu)', '(Ký, ghi rõ họ tên và đóng dấu)'],
  },
  school: {
    titles: ['ĐẠI DIỆN CƠ SỞ GIÁO DỤC', 'CƠ SỞ GIÁO DỤC', 'HIỆU TRƯỞNG', 'BAN GIÁM HIỆU', 'THỦ TRƯỞNG ĐƠN VỊ'],
    hints: ['(Ký số và đóng dấu)', '(Ký, đóng dấu)', '(Ký tên và đóng dấu)', '(Ký, ghi rõ họ tên và đóng dấu)'],
  },
};

const norm = (s) =>
  String(s || '')
    .normalize('NFC')
    .replace(/[\s ​­]+/g, '')
    .toLowerCase();
const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

async function readLayout(pdfBytes) {
  const doc = await pdfjs.getDocument({ data: pdfBytes.slice(), isEvalSupported: false, disableFontFace: true }).promise;
  const pages = [];
  try {
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const viewport = page.getViewport({ scale: 1 });
      const items = (await page.getTextContent()).items
        .filter((it) => typeof it.str === 'string' && it.str.trim())
        .map((it) => {
          const t = pdfjs.Util.transform(viewport.transform, it.transform);
          return { text: it.str, left: t[4], right: t[4] + it.width, baseline: t[5] };
        })
        .sort((a, b) => a.baseline - b.baseline || a.left - b.left);
      const lines = [];
      for (const it of items) {
        const line = lines[lines.length - 1];
        if (line && Math.abs(line[0].baseline - it.baseline) <= 2.5) line.push(it);
        else lines.push([it]);
      }
      lines.forEach((l) => l.sort((a, b) => a.left - b.left));
      const sigRects = [];
      for (const a of await page.getAnnotations()) {
        if (a.fieldType !== 'Sig' || !Array.isArray(a.rect)) continue;
        const [x1, y1, x2, y2] = viewport.convertToViewportRectangle(a.rect);
        sigRects.push({ left: Math.min(x1, x2), right: Math.max(x1, x2), top: Math.min(y1, y2), bottom: Math.max(y1, y2) });
      }
      pages.push({ page: n, width: viewport.width, height: viewport.height, lines, sigRects });
      page.cleanup();
    }
  } finally {
    await doc.destroy();
  }
  return pages;
}

// Vị trí các lần xuất hiện của một cụm chữ trong một dòng (chữ có thể bị tách nhiều mảnh).
function findInLine(line, phrase) {
  const target = norm(phrase);
  let joined = '';
  const spans = line.map((it) => {
    const start = joined.length;
    joined += norm(it.text);
    return { it, start, end: joined.length };
  });
  const hits = [];
  for (let from = 0; ; ) {
    const i = joined.indexOf(target, from);
    if (i < 0) break;
    const parts = spans.filter((s) => s.start < i + target.length && s.end > i).map((s) => s.it);
    if (parts.length) {
      hits.push({
        left: Math.min(...parts.map((p) => p.left)),
        right: Math.max(...parts.map((p) => p.right)),
        baseline: Math.max(...parts.map((p) => p.baseline)),
      });
    }
    from = i + target.length;
  }
  return hits;
}

function findAnchors(pages, { titles, hints }) {
  const found = [];
  for (const pg of pages) {
    pg.lines.forEach((line, idx) => {
      for (const title of titles) {
        for (const hit of findInLine(line, title)) {
          // Dòng hướng dẫn "(Ký ...)" ngay dưới tiêu đề, cùng cột.
          let hint = null;
          for (let j = idx + 1; j < pg.lines.length; j++) {
            const dy = pg.lines[j][0].baseline - hit.baseline;
            if (dy > 60) break;
            for (const h of hints) {
              const near = findInLine(pg.lines[j], h).find((x) => x.right >= hit.left - 40 && x.left <= hit.right + 40);
              if (near) {
                hint = near;
                break;
              }
            }
            if (hint) break;
          }
          found.push({ pg, title, hit, hint, centerX: (hit.left + hit.right) / 2, top: (hint || hit).baseline + 4 });
        }
      }
    });
  }
  // Ưu tiên: trang sau cùng, có dòng hướng dẫn, nằm thấp nhất.
  found.sort((a, b) => b.pg.page - a.pg.page || Number(!!b.hint) - Number(!!a.hint) || b.top - a.top);
  return found;
}

// Đẩy khung xuống dưới nếu chồng lên chữ ký đã có.
function avoidExisting(box, pg) {
  for (let pass = 0; pass < 3; pass++) {
    const hit = pg.sigRects.find(
      (r) => r.left < box.x + box.width && r.right > box.x && r.top < box.yFromTop + box.height && r.bottom > box.yFromTop,
    );
    if (!hit) break;
    box.yFromTop = hit.bottom + 6;
  }
  box.yFromTop = clamp(box.yFromTop, 10, Math.max(10, pg.height - box.height - 10));
  return box;
}

/**
 * @param {Uint8Array} pdfBytes
 * @param {'doctor'|'clinic'|'school'} role
 * @param {{width:number,height:number}} size
 */
export async function locateSignatureBox(pdfBytes, role, size = { width: 170, height: 62 }) {
  const pages = await readLayout(pdfBytes);
  if (!pages.length) throw new Error('PDF không có trang nào.');
  const place = (pg, centerX, top, anchor, found) =>
    avoidExisting(
      {
        page: pg.page,
        x: clamp(centerX - size.width / 2, 16, Math.max(16, pg.width - size.width - 16)),
        yFromTop: top,
        width: size.width,
        height: size.height,
        anchor,
        found,
        pageWidth: pg.width,
        pageHeight: pg.height,
        pageCount: pages.length,
      },
      pg,
    );

  const hits = findAnchors(pages, ANCHORS[role]);
  if (hits.length) {
    const h = hits[0];
    return place(h.pg, h.centerX, h.top, h.hint ? `${h.title} (dưới dòng hướng dẫn ký)` : h.title, true);
  }
  // Mẫu không có ô ký riêng cho tổ chức: đặt ngay dưới chữ ký bác sĩ.
  if (role !== 'doctor') {
    const doc = findAnchors(pages, ANCHORS.doctor);
    if (doc.length) {
      const h = doc[0];
      return place(h.pg, h.centerX, h.top + size.height + 8, `Dưới ô ${h.title}`, true);
    }
  }
  const last = pages[pages.length - 1];
  return place(last, last.width - size.width / 2 - 40, last.height - size.height - 60, 'Góc dưới trang cuối (không tìm thấy ô ký)', false);
}
