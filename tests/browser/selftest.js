// Tự kiểm thử trong trình duyệt (trang extension thật): pdf.js dưới CSP extension, canvas,
// native host qua connectNative, ký 2 lần, xác minh CMS, xuất ảnh trang đã ký.
import * as pkijs from 'pkijs';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { PDFDocument, rgb } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { NativeHost } from '../../src/lib/native.js';
import { locateSignatureBox } from '../../src/lib/anchors.js';
import { renderStamp } from '../../src/lib/stamp.js';
import { prepareSignature, embedSignature, listSignatures } from '../../src/lib/pades.js';
import { buildSignedAttributes, assembleCms } from '../../src/lib/cms.js';
import { describeCertificate } from '../../src/lib/cert.js';
import { fromBase64, toBase64, concatBytes } from '../../src/lib/bytes.js';

async function samplePdf() {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const font = await doc.embedFont(await (await fetch('arial.ttf')).arrayBuffer(), { subset: true });
  const bold = await doc.embedFont(await (await fetch('arialbd.ttf')).arrayBuffer(), { subset: true });
  const page = doc.addPage([595.28, 841.89]);
  const text = (s, x, y, f = font, size = 11) => page.drawText(s, { x, y, size, font: f, color: rgb(0, 0, 0) });
  text('PHIẾU KHÁM SỨC KHỎE', 190, 780, bold, 16);
  text('Họ và tên: NGUYỄN VĂN A        Ngày sinh: 01/01/1990', 60, 730);
  text('Kết luận: Đủ sức khỏe học tập và làm việc. Phân loại sức khỏe: Loại I', 60, 700);
  text('CƠ SỞ KHÁM BỆNH, CHỮA BỆNH', 50, 300, bold);
  text('(Ký số và đóng dấu)', 85, 285);
  text('Ngày 14 tháng 12 năm 2026', 355, 320, font, 10);
  text('NGƯỜI KẾT LUẬN', 375, 300, bold);
  text('(Ký, ghi rõ họ tên)', 370, 285);
  return doc.save({ useObjectStreams: false });
}

async function signRound(host, cert, pdf, role, name) {
  const box = await locateSignatureBox(pdf, role);
  const signingTime = new Date();
  const stamp = await renderStamp({ width: box.width, height: box.height, signerName: name, provider: cert.info.provider, signingTime, isOrganization: role !== 'doctor' });
  const prepared = await prepareSignature(pdf, { page: box.page, rect: box, stamp, signerName: name, reason: 'Tự kiểm thử', location: 'Việt Nam', signingTime });
  const { attributes, hash } = await buildSignedAttributes({ contentDigest: prepared.digest, certDer: cert.der, signingTime });
  const signature = await host.signHash(cert.thumbprint, hash);
  const cms = assembleCms({ attributes, certDer: cert.der, chainDers: [], signature });
  return { pdf: embedSignature(prepared, cms), box, cmsBytes: cms.length, stampBytes: stamp.jpeg.length };
}

async function verifyAll(pdf) {
  const out = [];
  for (const { byteRange: [a, b, c, d] } of listSignatures(pdf)) {
    const hex = new TextDecoder('latin1').decode(pdf.subarray(b + 1, c - 1)).replace(/(00)+$/, '');
    const der = new Uint8Array(hex.match(/../g).map((h) => parseInt(h, 16)));
    const sd = new pkijs.SignedData({ schema: pkijs.ContentInfo.fromBER(der.buffer).content });
    const data = concatBytes([pdf.subarray(a, a + b), pdf.subarray(c, c + d)]);
    out.push((await sd.verify({ signer: 0, data: data.buffer, checkChain: false, extendedMode: true })).signatureVerified);
  }
  return out;
}

async function renderPng(pdf) {
  const doc = await pdfjs.getDocument({ data: pdf.slice(), isEvalSupported: false }).promise;
  const page = await doc.getPage(1);
  const viewport = page.getViewport({ scale: 1.5 });
  const canvas = new OffscreenCanvas(viewport.width, viewport.height);
  await page.render({ canvasContext: canvas.getContext('2d'), viewport, annotationMode: pdfjs.AnnotationMode.ENABLE }).promise;
  return toBase64(new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer()));
}

async function run() {
  const params = new URLSearchParams(location.search.slice(1).replace(/;/g, "&"));
  const host = new NativeHost();
  const hello = await host.hello();
  const der = new Uint8Array(params.get("der").match(/../g).map((h) => parseInt(h, 16)));
  const cert = { thumbprint: params.get('tp'), der, info: describeCertificate(der) };

  const original = await samplePdf();
  const r1 = await signRound(host, cert, original, 'doctor', 'BS. TRẦN THỊ B');
  const r2 = await signRound(host, cert, r1.pdf, 'clinic', 'PHÒNG KHÁM ĐA KHOA THỬ NGHIỆM');
  return {
    host: hello.version,
    cert: { commonName: cert.info.commonName, provider: cert.info.provider },
    round1Box: r1.box,
    round2Box: r2.box,
    cmsBytes: [r1.cmsBytes, r2.cmsBytes],
    signatures: listSignatures(r2.pdf).length,
    verified: await verifyAll(r2.pdf),
    signedPdf: toBase64(r2.pdf),
    png: await renderPng(r2.pdf),
  };
}

run().then(
  (r) => (window.__result = r),
  (e) => (window.__result = { error: `${e.code || ''} ${e.message}\n${e.stack}` }),
);
