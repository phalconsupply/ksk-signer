// Vẽ hình hiển thị của chữ ký (khung + tên + thời gian) thành JPEG.
// Vẽ bằng canvas để tiếng Việt hiển thị đúng mà không phải nhúng font vào PDF.

const SCALE = 3; // độ phân giải: 3 pixel cho mỗi điểm PDF

function fmtTime(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/**
 * @param {object} o
 * @param {number} o.width   pt
 * @param {number} o.height  pt
 * @param {string} o.signerName
 * @param {string} [o.organization]
 * @param {string} [o.provider]
 * @param {Date}   o.signingTime
 * @param {boolean} [o.isOrganization]
 * @param {'jpeg'|'png'} [o.format]  Mặc định jpeg (nhúng vào PDF); png khi gửi cho máy chủ của cổng.
 * @returns {Promise<{jpeg?:Uint8Array,png?:Uint8Array,pixelWidth:number,pixelHeight:number}>}
 */
export async function renderStamp(o) {
  const w = Math.round(o.width * SCALE);
  const h = Math.round(o.height * SCALE);
  const canvas = new OffscreenCanvas(w, h);
  const g = canvas.getContext('2d');
  const color = o.isOrganization ? '#b3261e' : '#0b57d0';

  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, w, h);
  g.strokeStyle = color;
  g.lineWidth = 1.2 * SCALE;
  g.strokeRect(g.lineWidth / 2, g.lineWidth / 2, w - g.lineWidth, h - g.lineWidth);

  const lines = [
    { text: 'Đã ký số bởi:', size: 7, bold: false },
    { text: o.signerName || '', size: 9, bold: true },
    ...(o.organization && o.organization !== o.signerName ? [{ text: o.organization, size: 7, bold: false }] : []),
    { text: `Thời gian: ${fmtTime(o.signingTime)}`, size: 7, bold: false },
    ...(o.provider ? [{ text: `Chứng thư: ${o.provider}`, size: 6.5, bold: false }] : []),
  ];

  const pad = 5 * SCALE;
  const maxWidth = w - pad * 2;
  // Co chữ để vừa khung theo cả chiều ngang lẫn chiều dọc.
  let k = 1;
  const font = (l) => `${l.bold ? 'bold ' : ''}${l.size * k * SCALE}px "Segoe UI", Arial, sans-serif`;
  for (; k > 0.5; k -= 0.05) {
    const totalH = lines.reduce((s, l) => s + l.size * k * SCALE * 1.25, 0);
    const fits = lines.every((l) => {
      g.font = font(l);
      return g.measureText(l.text).width <= maxWidth;
    });
    if (fits && totalH <= h - pad * 2) break;
  }

  g.fillStyle = color;
  g.textBaseline = 'top';
  const totalH = lines.reduce((s, l) => s + l.size * k * SCALE * 1.25, 0);
  let y = Math.max(pad, (h - totalH) / 2);
  for (const l of lines) {
    g.font = font(l);
    g.fillText(l.text, pad, y, maxWidth);
    y += l.size * k * SCALE * 1.25;
  }

  if (o.format === 'png') {
    const png = await canvas.convertToBlob({ type: 'image/png' });
    return { png: new Uint8Array(await png.arrayBuffer()), pixelWidth: w, pixelHeight: h };
  }
  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.92 });
  return { jpeg: new Uint8Array(await blob.arrayBuffer()), pixelWidth: w, pixelHeight: h };
}
