// Chữ ký PDF (PAdES, SubFilter adbe.pkcs7.detached) bằng incremental update.
//
// Luồng:
//   1. prepareSignature(): nối thêm vào cuối PDF gốc một trường chữ ký (widget + /Sig có chỗ trống
//      /Contents), cập nhật trang và AcroForm, rồi tính SHA-256 trên /ByteRange.
//   2. Bên ngoài dựng CMS (cms.js) và ký bằng USB Token.
//   3. embedSignature(): ghi CMS (hex) vào chỗ trống /Contents.
//
// Không ghi lại toàn bộ tệp, chỉ nối thêm, nên các chữ ký có sẵn (Lần 1) không bị phá khi ký Lần 2.

import { PDFDocument, PDFName, PDFArray, PDFDict, PDFRef, PDFHexString, PDFNumber } from 'pdf-lib';
import { latin1Encode, latin1Decode, concatBytes, sha256, toHex } from './bytes.js';

const BYTE_RANGE_PLACEHOLDER = '/ByteRange [0 0000000000 0000000000 0000000000]';

// ---------------------------------------------------------------- đọc chữ ký có sẵn

// Liệt kê các /ByteRange hợp lệ trong tệp (mỗi chữ ký số có một /ByteRange).
export function listSignatures(bytes) {
  const text = latin1Decode(bytes);
  const out = [];
  for (const m of text.matchAll(/\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/g)) {
    const [a, b, c, d] = m.slice(1, 5).map(Number);
    if (a !== 0 || b <= 0 || c <= b || c + d > bytes.length) continue;
    out.push({ byteRange: [a, b, c, d], coversToEnd: c + d === bytes.length });
  }
  return out;
}

// ---------------------------------------------------------------- tiện ích cú pháp PDF

function pdfDate(d) {
  const p = (n, w = 2) => String(Math.abs(n)).padStart(w, '0');
  const tz = -d.getTimezoneOffset();
  const sign = tz >= 0 ? '+' : '-';
  return `D:${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}${sign}${p(Math.trunc(tz / 60))}'${p(tz % 60)}'`;
}

const textString = (s) => PDFHexString.fromText(String(s || '')).toString();
const num = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(2));

function cloneDict(ctx, dict) {
  const copy = PDFDict.withContext(ctx);
  if (dict) for (const [k, v] of dict.entries()) copy.set(k, v);
  return copy;
}

// Mảng mới gồm phần tử cũ (mảng trực tiếp hoặc tham chiếu tới mảng) + phần tử thêm.
function appendToArray(ctx, raw, item) {
  const arr = PDFArray.withContext(ctx);
  const existing = raw instanceof PDFRef ? ctx.lookupMaybe(raw, PDFArray) : raw instanceof PDFArray ? raw : null;
  if (existing) for (let i = 0; i < existing.size(); i++) arr.push(existing.get(i));
  arr.push(item);
  return arr;
}

function lastStartXref(bytes) {
  const tail = latin1Decode(bytes.subarray(Math.max(0, bytes.length - 4096)));
  const i = tail.lastIndexOf('startxref');
  const m = i >= 0 ? /startxref\s+(\d+)/.exec(tail.slice(i)) : null;
  if (!m) throw new Error('PDF không có startxref, không thể ký nối tiếp.');
  return Number(m[1]);
}

function declaredSize(bytes) {
  const text = latin1Decode(bytes.subarray(Math.max(0, bytes.length - 65536)));
  let size = 0;
  for (const m of text.matchAll(/\/Size\s+(\d+)/g)) size = Math.max(size, Number(m[1]));
  return size;
}

// ---------------------------------------------------------------- bước 1: chuẩn bị

/**
 * @param {Uint8Array} pdfBytes
 * @param {object} o
 * @param {number} o.page         Trang đặt chữ ký (đánh số từ 1).
 * @param {{x:number,yFromTop:number,width:number,height:number}} o.rect  Toạ độ điểm (pt), gốc trên-trái của trang.
 * @param {{jpeg:Uint8Array,pixelWidth:number,pixelHeight:number}|null} o.stamp  Ảnh hiển thị của chữ ký.
 * @param {string} o.signerName
 * @param {string} [o.reason]
 * @param {string} [o.location]
 * @param {Date}   [o.signingTime]
 * @param {number} [o.reserveBytes]  Dung lượng chừa cho CMS (byte).
 */
export async function prepareSignature(pdfBytes, o) {
  const signingTime = o.signingTime || new Date();
  const reserve = o.reserveBytes || 20000;
  const warnings = [];

  const doc = await PDFDocument.load(pdfBytes, { updateMetadata: false });
  const ctx = doc.context;
  const pages = doc.getPages();
  const pageIndex = Math.min(Math.max((o.page || pages.length) - 1, 0), pages.length - 1);
  const page = pages[pageIndex];
  if (page.getRotation().angle % 360 !== 0) warnings.push('Trang có xoay, vị trí chữ ký có thể lệch.');

  const view = page.getCropBox();
  const x1 = view.x + o.rect.x;
  const y1 = view.y + view.height - o.rect.yFromTop - o.rect.height;
  const rect = [x1, y1, x1 + o.rect.width, y1 + o.rect.height].map(num).join(' ');

  const rootRef = ctx.trailerInfo.Root;
  if (!(rootRef instanceof PDFRef)) throw new Error('PDF không có Root hợp lệ.');
  if (ctx.trailerInfo.Encrypt) throw new Error('PDF đã mã hoá, không hỗ trợ ký.');

  const prevXref = lastStartXref(pdfBytes);
  if (latin1Decode(pdfBytes.subarray(prevXref, prevXref + 4)) !== 'xref') {
    warnings.push('PDF gốc dùng xref stream; bản cập nhật dùng bảng xref thường.');
  }

  let next = Math.max(ctx.largestObjectNumber + 1, declaredSize(pdfBytes));
  const sigNum = next++;
  const widgetNum = next++;
  const apNum = next++;
  const imgNum = o.stamp ? next++ : 0;
  const fieldName = o.fieldName || `Signature${Date.now()}`;

  const objects = []; // { num, gen, body: Uint8Array }
  const add = (n, gen, body) => objects.push({ num: n, gen, body: typeof body === 'string' ? latin1Encode(body) : body });

  // /Sig: chỗ trống /Contents sẽ chứa CMS dạng hex.
  add(
    sigNum,
    0,
    `<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached ${BYTE_RANGE_PLACEHOLDER} ` +
      `/Contents <${'0'.repeat(reserve * 2)}> /M (${pdfDate(signingTime)}) /Name ${textString(o.signerName)} ` +
      `/Reason ${textString(o.reason || '')} /Location ${textString(o.location || '')} >>`,
  );

  // Hình hiển thị: ảnh JPEG vẽ sẵn (tên, thời gian...) co giãn vừa khung.
  const w = num(o.rect.width);
  const h = num(o.rect.height);
  const apContent = o.stamp ? `q ${w} 0 0 ${h} 0 0 cm /Im0 Do Q` : '';
  const apResources = o.stamp ? `/Resources << /XObject << /Im0 ${imgNum} 0 R >> >> ` : '';
  add(apNum, 0, `<< /Type /XObject /Subtype /Form /BBox [0 0 ${w} ${h}] ${apResources}/Length ${apContent.length} >>\nstream\n${apContent}\nendstream`);
  if (o.stamp) {
    const head = latin1Encode(
      `<< /Type /XObject /Subtype /Image /Width ${o.stamp.pixelWidth} /Height ${o.stamp.pixelHeight} /ColorSpace /DeviceRGB ` +
        `/BitsPerComponent 8 /Filter /DCTDecode /Length ${o.stamp.jpeg.length} >>\nstream\n`,
    );
    add(imgNum, 0, concatBytes([head, o.stamp.jpeg, latin1Encode('\nendstream')]));
  }

  // Widget của trường chữ ký. F 132 = Print + Locked.
  add(
    widgetNum,
    0,
    `<< /Type /Annot /Subtype /Widget /FT /Sig /F 132 /T ${textString(fieldName)} /V ${sigNum} 0 R ` +
      `/P ${page.ref.toString()} /Rect [${rect}] /AP << /N ${apNum} 0 R >> >>`,
  );

  // Trang: thêm widget vào /Annots.
  const widgetRef = PDFRef.of(widgetNum, 0);
  const newPage = cloneDict(ctx, page.node);
  newPage.set(PDFName.of('Annots'), appendToArray(ctx, page.node.get(PDFName.of('Annots')), widgetRef));
  add(page.ref.objectNumber, page.ref.generationNumber, newPage.toString());

  // AcroForm: thêm trường, bật SigFlags (1 = có chữ ký, 2 = chỉ nối thêm).
  const catalog = doc.catalog;
  const afRaw = catalog.get(PDFName.of('AcroForm'));
  const afDict = afRaw instanceof PDFRef ? ctx.lookupMaybe(afRaw, PDFDict) : afRaw instanceof PDFDict ? afRaw : null;
  const newAf = cloneDict(ctx, afDict);
  newAf.set(PDFName.of('Fields'), appendToArray(ctx, afDict && afDict.get(PDFName.of('Fields')), widgetRef));
  newAf.set(PDFName.of('SigFlags'), PDFNumber.of(3));
  if (afRaw instanceof PDFRef) {
    add(afRaw.objectNumber, afRaw.generationNumber, newAf.toString());
  } else {
    const afNum = next++;
    add(afNum, 0, newAf.toString());
    const newCatalog = cloneDict(ctx, catalog);
    newCatalog.set(PDFName.of('AcroForm'), PDFRef.of(afNum, 0));
    add(rootRef.objectNumber, rootRef.generationNumber, newCatalog.toString());
  }

  // ---- ghép phần nối thêm
  const parts = [pdfBytes];
  let offset = pdfBytes.length;
  const last = pdfBytes[pdfBytes.length - 1];
  if (last !== 0x0a && last !== 0x0d) {
    parts.push(latin1Encode('\n'));
    offset += 1;
  }
  const entries = [];
  let sigOffset = -1;
  for (const obj of objects) {
    const head = latin1Encode(`${obj.num} ${obj.gen} obj\n`);
    const tail = latin1Encode('\nendobj\n');
    entries.push({ num: obj.num, gen: obj.gen, offset });
    if (obj.num === sigNum) sigOffset = offset;
    parts.push(head, obj.body, tail);
    offset += head.length + obj.body.length + tail.length;
  }

  // Bảng xref: chia thành các nhóm số đối tượng liên tiếp.
  entries.sort((a, b) => a.num - b.num);
  let xref = 'xref\n';
  for (let i = 0; i < entries.length; ) {
    let j = i;
    while (j + 1 < entries.length && entries[j + 1].num === entries[j].num + 1) j++;
    xref += `${entries[i].num} ${j - i + 1}\n`;
    for (let k = i; k <= j; k++) xref += `${String(entries[k].offset).padStart(10, '0')} ${String(entries[k].gen).padStart(5, '0')} n\r\n`;
    i = j + 1;
  }
  const info = ctx.trailerInfo.Info ? ` /Info ${ctx.trailerInfo.Info.toString()}` : '';
  const id = ctx.trailerInfo.ID ? ` /ID ${ctx.trailerInfo.ID.toString()}` : '';
  xref += `trailer\n<< /Size ${next} /Root ${rootRef.toString()}${info}${id} /Prev ${prevXref} >>\nstartxref\n${offset}\n%%EOF\n`;
  parts.push(latin1Encode(xref));

  const pdf = concatBytes(parts);

  // ---- điền /ByteRange và tính hash
  const sigText = latin1Decode(pdf.subarray(sigOffset, sigOffset + 200 + reserve * 2));
  const brPos = sigOffset + sigText.indexOf(BYTE_RANGE_PLACEHOLDER);
  const contentsStart = sigOffset + sigText.indexOf('/Contents <') + '/Contents '.length;
  const contentsEnd = contentsStart + reserve * 2 + 2;
  const byteRange = [0, contentsStart, contentsEnd, pdf.length - contentsEnd];
  const brText = `/ByteRange [${byteRange.join(' ')}]`;
  if (brText.length > BYTE_RANGE_PLACEHOLDER.length) throw new Error('Tệp PDF quá lớn so với chỗ trống /ByteRange.');
  pdf.set(latin1Encode(brText.padEnd(BYTE_RANGE_PLACEHOLDER.length, ' ')), brPos);

  const digest = await sha256(concatBytes([pdf.subarray(0, contentsStart), pdf.subarray(contentsEnd)]));
  return { pdf, byteRange, contentsStart, contentsEnd, reserveBytes: reserve, digest, signingTime, warnings };
}

// ---------------------------------------------------------------- bước 3: ghi chữ ký

export function embedSignature(prepared, cmsDer) {
  const hex = toHex(cmsDer);
  if (hex.length > prepared.reserveBytes * 2) {
    throw new Error(`Chữ ký (${cmsDer.length} byte) lớn hơn chỗ trống (${prepared.reserveBytes} byte).`);
  }
  const pdf = prepared.pdf.slice();
  pdf.set(latin1Encode(hex), prepared.contentsStart + 1);
  return pdf;
}
