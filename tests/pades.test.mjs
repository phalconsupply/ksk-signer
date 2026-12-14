// Kiểm thử ký PDF 2 lần nối tiếp bằng khoá RSA tự tạo (thay cho USB Token).
// Chạy: npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import { privateEncrypt, constants } from 'node:crypto';
import * as asn1js from 'asn1js';
import * as pkijs from 'pkijs';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { prepareSignature, embedSignature, listSignatures } from '../src/lib/pades.js';
import { buildSignedAttributes, assembleCms, verifyCms, OID } from '../src/lib/cms.js';
import { concatBytes } from '../src/lib/bytes.js';

pkijs.setEngine('node', new pkijs.CryptoEngine({ crypto: globalThis.crypto }));

async function makeIdentity(cn) {
  const keys = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const cert = new pkijs.Certificate();
  cert.version = 2;
  cert.serialNumber = new asn1js.Integer({ value: Date.now() % 1e9 });
  const name = [
    new pkijs.AttributeTypeAndValue({ type: '2.5.4.3', value: new asn1js.Utf8String({ value: cn }) }),
    new pkijs.AttributeTypeAndValue({ type: '0.9.2342.19200300.100.1.1', value: new asn1js.Utf8String({ value: 'CCCD:079000000001' }) }),
  ];
  cert.subject.typesAndValues = name;
  cert.issuer.typesAndValues = name;
  cert.notBefore.value = new Date(Date.now() - 86400000);
  cert.notAfter.value = new Date(Date.now() + 365 * 86400000);
  await cert.subjectPublicKeyInfo.importKey(keys.publicKey);
  await cert.sign(keys.privateKey, 'SHA-256');
  const der = new Uint8Array(cert.toSchema().toBER(false));
  const pkcs8 = Buffer.from(await crypto.subtle.exportKey('pkcs8', keys.privateKey));
  const pem = `-----BEGIN PRIVATE KEY-----\n${pkcs8.toString('base64')}\n-----END PRIVATE KEY-----\n`;
  return { der, pem };
}

// Giống token: nhận hash SHA-256, trả chữ ký RSA PKCS#1 v1.5.
function signHash(pem, hash) {
  const digestInfo = Buffer.concat([Buffer.from('3031300d060960864801650304020105000420', 'hex'), Buffer.from(hash)]);
  return new Uint8Array(privateEncrypt({ key: pem, padding: constants.RSA_PKCS1_PADDING }, digestInfo));
}

async function signOnce(pdf, identity, label, yFromTop) {
  const prepared = await prepareSignature(pdf, {
    page: 1,
    rect: { x: 300, yFromTop, width: 200, height: 70 },
    stamp: null,
    signerName: label,
    reason: 'Kiểm thử',
    location: 'VietNam',
  });
  const { attributes, hash } = await buildSignedAttributes({ contentDigest: prepared.digest, certDer: identity.der, signingTime: prepared.signingTime });
  const cms = assembleCms({ attributes, certDer: identity.der, signature: signHash(identity.pem, hash) });
  return embedSignature(prepared, cms);
}

async function verifyAll(pdf) {
  const sigs = listSignatures(pdf);
  const results = [];
  for (const { byteRange: [a, b, c, d] } of sigs) {
    const hex = Buffer.from(pdf.subarray(b + 1, c - 1)).toString('latin1').replace(/0+$/, '');
    const der = Buffer.from(hex.length % 2 ? hex + '0' : hex, 'hex');
    const ci = pkijs.ContentInfo.fromBER(der.buffer.slice(der.byteOffset, der.byteOffset + der.byteLength));
    const sd = new pkijs.SignedData({ schema: ci.content });
    const data = concatBytes([pdf.subarray(a, a + b), pdf.subarray(c, c + d)]);
    const r = await sd.verify({ signer: 0, data: data.buffer, checkChain: false, extendedMode: true });
    results.push(r.signatureVerified);
  }
  return results;
}

test('ký 2 lần nối tiếp, cả 2 chữ ký đều hợp lệ', async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595, 842]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  page.drawText('PHIEU KHAM SUC KHOE - TEST', { x: 50, y: 780, size: 16, font });
  const original = await doc.save({ useObjectStreams: false });

  const doctor = await makeIdentity('BAC SI TEST');
  const clinic = await makeIdentity('PHONG KHAM TEST');

  const round1 = await signOnce(original, doctor, 'Bac si', 600);
  assert.deepEqual(await verifyAll(round1), [true]);

  const round2 = await signOnce(round1, clinic, 'Co so', 700);
  const sigs = listSignatures(round2);
  assert.equal(sigs.length, 2);
  assert.equal(sigs[1].coversToEnd, true);
  assert.deepEqual(await verifyAll(round2), [true, true], 'chữ ký Lần 1 phải còn hợp lệ sau khi ký Lần 2');

  // Cấu trúc PDF còn đọc được và có 2 trường chữ ký.
  const reloaded = await PDFDocument.load(round2);
  assert.equal(reloaded.getForm().getFields().length, 2);

  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const loaded = await pdfjs.getDocument({ data: round2.slice(), isEvalSupported: false }).promise;
  const annots = await (await loaded.getPage(1)).getAnnotations();
  assert.equal(annots.filter((a) => a.fieldType === 'Sig').length, 2);
});

test('PDF dùng object stream (xref stream) vẫn ký được', async () => {
  const doc = await PDFDocument.create();
  doc.addPage([595, 842]);
  const original = await doc.save({ useObjectStreams: true });
  const id = await makeIdentity('TEST');
  const signed = await signOnce(original, id, 'Test', 500);
  assert.deepEqual(await verifyAll(signed), [true]);
  const reloaded = await PDFDocument.load(signed);
  assert.equal(reloaded.getForm().getFields().length, 1);
});

test('tự kiểm tra CMS trước khi lưu: đúng thì đạt, sửa nội dung thì trượt; ESSCertIDv2 có issuerSerial', async () => {
  const doc = await PDFDocument.create();
  doc.addPage([595, 842]);
  const pdf = await doc.save({ useObjectStreams: false });
  const who = await makeIdentity('BAC SI KIEM TRA');
  const prepared = await prepareSignature(pdf, { page: 1, rect: { x: 300, yFromTop: 600, width: 200, height: 70 }, stamp: null, signerName: 'x' });
  const { attributes, hash } = await buildSignedAttributes({ contentDigest: prepared.digest, certDer: who.der, signingTime: prepared.signingTime });
  const cms = assembleCms({ attributes, certDer: who.der, signature: signHash(who.pem, hash) });
  const [, b, c, d] = prepared.byteRange;
  const content = concatBytes([prepared.pdf.subarray(0, b), prepared.pdf.subarray(c, c + d)]);
  assert.equal(await verifyCms(cms, content), true);
  const tampered = content.slice();
  tampered[10] ^= 1;
  assert.equal(await verifyCms(cms, tampered), false);

  const ess = attributes.find((a) => a.type === OID.signingCertificateV2).values[0];
  const certId = ess.valueBlock.value[0].valueBlock.value[0];
  assert.equal(certId.valueBlock.value.length, 2, 'ESSCertIDv2 gồm certHash và issuerSerial');
});
