// Quy trình ký một phiếu.
//   Lần 1 (Bác sĩ kết luận): dựng PDF từ trang -> ký -> lưu, trạng thái init -> inprogress.
//   Lần 2 (Cơ sở KCB / Cơ sở giáo dục): tải PDF đã ký Lần 1 -> ký nối tiếp -> lưu, inprogress -> completed.

import { fromBase64, toBase64, concatBytes } from './bytes.js';
import { prepareSignature, embedSignature, listSignatures } from './pades.js';
import { buildSignedAttributes, assembleCms, parseCertificate, keyAlgorithm, ecdsaRawToDer, verifyCms } from './cms.js';
import { locateSignatureBox } from './anchors.js';
import { renderStamp } from './stamp.js';
import { recordId, recordStatus, isSyncRecord, digitsOnly } from './records.js';

const skip = (reason) => ({ outcome: 'skipped', reason });

/**
 * @param {object} p
 * @param {object} p.record           Bản ghi từ danh sách.
 * @param {1|2} p.round
 * @param {object} p.cert             { thumbprint, der: Uint8Array, chain: Uint8Array[], info }
 * @param {object} p.options          { orgFor: 'clinic'|'school', requireDoctorMatch, location, signMode: 'server'|'local' }
 * @param {string} [p.pin]            Chỉ truyền ở lần ký đầu của lô; sau đó host dùng khoá đã mở.
 * @param {Function} p.portalCall
 * @param {import('./native.js').NativeHost} p.host
 * @param {Function} [p.onStep]       Báo tiến độ từng bước.
 * @param {Function} [p.log]          Ghi nhật ký chi tiết.
 */
export async function signRecord({ record, round, cert, options, pin, portalCall, host, onStep = () => {}, log = () => {} }) {
  const id = recordId(record);
  const status = recordStatus(record);
  if (isSyncRecord(record)) return skip('Phiếu đồng bộ (SYNC), không ký qua nhập tay');

  let pdf;
  let signerName;
  let role;
  let reason;
  const warnings = [];
  let formInfo = '';

  if (round === 1) {
    if (status !== 'init') return skip(`Trạng thái "${status}", không phải phiếu chưa ký`);
    onStep('Dựng PDF phiếu');
    const rendered = await portalCall('renderPdf', { id });
    pdf = fromBase64(rendered.pdfBase64);
    if (listSignatures(pdf).length) return skip('PDF đã có chữ ký');

    // Cơ sở khám bệnh không bắt buộc ghi CCCD bác sĩ trên phiếu (cơ sở giáo dục thì có).
    // Chỉ chặn khi phiếu có ghi CCCD bác sĩ và CCCD đó khác chứng thư đang ký.
    const docCccd = digitsOnly(rendered.summary.doctorCitizenId);
    const certCccd = digitsOnly(cert.info.cccd);
    if (options.requireDoctorMatch && docCccd && certCccd && docCccd !== certCccd) {
      return skip('CCCD bác sĩ ghi trên phiếu khác CCCD trên chứng thư đang ký');
    }
    if (!docCccd) warnings.push('phiếu không ghi CCCD bác sĩ');
    signerName = rendered.summary.conclusionDoctorName || cert.info.commonName;
    formInfo = [rendered.summary.formType && `mẫu ${rendered.summary.formType}`, rendered.summary.examinationDate && `ngày khám ${rendered.summary.examinationDate}`]
      .filter(Boolean)
      .join(', ');
    role = 'doctor';
    reason = 'Bác sĩ kết luận ký phiếu khám sức khỏe';
  } else {
    if (status !== 'inprogress') return skip(`Trạng thái "${status}", không phải phiếu chờ ký cơ sở`);
    onStep('Tải PDF đã ký Lần 1');
    pdf = fromBase64((await portalCall('downloadSignedPdf', { id })).pdfBase64);
    const existing = listSignatures(pdf);
    if (!existing.length) {
      // Không ký đè lên một PDF chưa có chữ ký bác sĩ: có thể làm mất dữ liệu đã ký.
      return { outcome: 'error', reason: 'PDF trên hệ thống chưa có chữ ký Bác sĩ, dừng phiếu này để tránh ghi đè' };
    }
    if (existing.length >= 2) return skip(`PDF đã có ${existing.length} chữ ký`);
    role = options.orgFor === 'school' ? 'school' : 'clinic';
    reason = role === 'school' ? 'Cơ sở giáo dục ký xác nhận' : 'Cơ sở khám bệnh, chữa bệnh ký xác nhận';
  }

  onStep('Tìm vị trí ô ký');
  const box = await locateSignatureBox(pdf, role);
  if (!box.found) warnings.push(`Không thấy ô ký trong mẫu, đặt ở ${box.anchor}`);
  log(
    `${id}: PDF ${box.pageCount} trang, ${Math.round(pdf.length / 1024)} KB${formInfo ? `, ${formInfo}` : ''}; ` +
      `ô ký trang ${box.page} x=${Math.round(box.x)} y=${Math.round(box.yFromTop)} ${Math.round(box.width)}×${Math.round(box.height)} ` +
      `trên trang ${Math.round(box.pageWidth)}×${Math.round(box.pageHeight)} (${box.anchor})`,
  );

  // Hình chữ ký hiển thị chủ thể của chứng thư đang ký: bác sĩ (Lần 1) hoặc tổ chức (Lần 2).
  const displayName = round === 1 ? signerName : cert.info.organization || cert.info.commonName;
  const signingTime = new Date();
  const newStatus = round === 1 ? 'inprogress' : 'completed';
  const ctx = { id, pdf, box, cert, pin, round, displayName, signingTime, newStatus, reason, options, portalCall, host, onStep, log, warnings };

  // Cách ký:
  //   server: luồng ký USB Token của cổng (máy chủ dựng chữ ký PDF, token chỉ ký hash). Máy chủ chỉ nhận lưu PDF do nó ký.
  //   local : tự dựng chữ ký PAdES tại máy (thử nghiệm; thực tế 14/12/2026 máy chủ trả CHECKUP_UPDATE_ERROR).
  // Không tự chuyển từ server sang local: máy chủ không nhận PDF tự ký, chuyển chỉ tốn lượt ký của token.
  return options.signMode === 'local' ? signLocally(ctx) : signViaServer(ctx);
}

/**
 * Máy chủ ký từ chối ngay ở bước chuẩn bị (HTTP 4xx như ERROR_99), lúc token CHƯA ký gì nên không tốn lượt ký/PIN.
 * Khác với bận (429, 5xx, quá giờ) hay hết phiên đăng nhập.
 */
export function isPrepareRefusal(e) {
  if (!e || e.stage !== 'prepare') return false;
  const m = /\bHTTP (\d{3})\b/.exec(`${e.message}`);
  const status = m ? Number(m[1]) : 0;
  return status >= 400 && status < 500 && ![401, 403, 408, 429].includes(status) && e.code !== 'AUTH_EXPIRED';
}

const done = (c, via) => ({ outcome: 'signed', reason: c.warnings.join('; '), page: c.box.page, anchor: c.box.anchor, via });

async function signViaServer(c) {
  const image = await renderStamp({
    width: c.box.width,
    height: c.box.height,
    signerName: c.displayName,
    provider: c.cert.info.provider,
    signingTime: c.signingTime,
    isOrganization: c.round === 2,
    format: 'png',
  });
  c.onStep('Máy chủ chuẩn bị chữ ký');
  const before = listSignatures(c.pdf).length;
  let prep;
  try {
    prep = await c.portalCall('tokenSignPrepare', {
      documentId: c.id,
      pdfBase64: toBase64(c.pdf),
      box: { page: c.box.page, x: c.box.x, yFromTop: c.box.yFromTop, width: c.box.width, height: c.box.height },
      signatureImageBase64: toBase64(image.png),
      certificateBase64: toBase64(c.cert.der),
      idNumber: digitsOnly(c.cert.info.cccd),
    });
  } catch (e) {
    e.stage = 'prepare';
    throw e;
  }
  const hash = fromBase64(prep.hashBase64);
  if (hash.length !== 32) throw new Error(`Máy chủ trả giá trị cần ký dài ${hash.length} byte, không phải SHA-256.`);

  c.onStep('Ký bằng USB Token');
  let signature = await c.host.signHash(c.cert.thumbprint, hash, c.pin);
  if (keyAlgorithm(parseCertificate(c.cert.der)) === 'ECDSA' && signature[0] !== 0x30) signature = ecdsaRawToDer(signature);

  c.onStep('Máy chủ hoàn tất chữ ký');
  const fin = await c.portalCall('tokenSignFinalize', { sessionId: prep.sessionId, signatureBase64: toBase64(signature) });
  const signedPdf = fromBase64(fin.pdfBase64);
  const after = listSignatures(signedPdf).length;
  if (after <= before) throw new Error(`PDF máy chủ trả về không có thêm chữ ký (trước ${before}, sau ${after}).`);

  c.onStep('Lưu lên CSDL KSK');
  await c.portalCall('saveSigned', { recordId: c.id, pdfBase64: fin.pdfBase64, status: c.newStatus });
  return done(c, 'server');
}

async function signLocally(c) {
  const stamp = await renderStamp({
    width: c.box.width,
    height: c.box.height,
    signerName: c.displayName,
    provider: c.cert.info.provider,
    signingTime: c.signingTime,
    isOrganization: c.round === 2,
  });

  c.onStep('Chuẩn bị chữ ký');
  const prepared = await prepareSignature(c.pdf, {
    page: c.box.page,
    rect: c.box,
    stamp,
    signerName: c.displayName,
    reason: c.reason,
    location: c.options.location || 'Việt Nam',
    signingTime: c.signingTime,
  });
  c.warnings.push(...prepared.warnings);
  const { attributes, hash } = await buildSignedAttributes({ contentDigest: prepared.digest, certDer: c.cert.der, signingTime: c.signingTime });

  c.onStep('Ký bằng USB Token');
  const signature = await c.host.signHash(c.cert.thumbprint, hash, c.pin);
  const cms = assembleCms({ attributes, certDer: c.cert.der, chainDers: c.cert.chain, signature });
  const signed = embedSignature(prepared, cms);

  // Không gửi một PDF có chữ ký hỏng lên hệ thống.
  c.onStep('Tự kiểm tra chữ ký');
  const [, b, d1, d2] = prepared.byteRange;
  const content = concatBytes([signed.subarray(0, b), signed.subarray(d1, d1 + d2)]);
  if (!(await verifyCms(cms, content))) {
    throw new Error('Chữ ký vừa tạo không khớp nội dung PDF (token trả chữ ký sai định dạng?). Đã dừng, không lưu phiếu này.');
  }
  c.log(`${c.id}: tự ký tại máy, chữ ký đã tự kiểm tra hợp lệ (${cms.length} byte CMS, ${c.cert.chain.length} chứng thư trung gian).`);

  c.onStep('Lưu lên CSDL KSK');
  // Như extension mẫu: PDF tự ký thì cks_issuer là nhà cung cấp của chứng thư đã ký, không phải "JTH-CA" của máy chủ cổng.
  const { provider, issuerName } = c.cert.info;
  const issuer = (provider && provider !== 'USB Token' ? provider : issuerName) || provider || '';
  try {
    await c.portalCall('saveSigned', { recordId: c.id, pdfBase64: toBase64(signed), status: c.newStatus, issuer });
  } catch (e) {
    e.stage = 'save-local';
    throw e;
  }
  return done(c, 'local');
}
