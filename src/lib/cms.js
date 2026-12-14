// Dựng CMS SignedData (detached) cho chữ ký PDF.
// Token chỉ ký hash của signedAttributes; phần còn lại dựng ở đây bằng pkijs.

import * as asn1js from 'asn1js';
import * as pkijs from 'pkijs';
import { sha256 } from './bytes.js';

export const OID = {
  data: '1.2.840.113549.1.7.1',
  signedData: '1.2.840.113549.1.7.2',
  contentType: '1.2.840.113549.1.9.3',
  messageDigest: '1.2.840.113549.1.9.4',
  signingTime: '1.2.840.113549.1.9.5',
  signingCertificateV2: '1.2.840.113549.1.9.16.2.47',
  sha256: '2.16.840.1.101.3.4.2.1',
  rsaEncryption: '1.2.840.113549.1.1.1',
  ecPublicKey: '1.2.840.10045.2.1',
  ecdsaWithSha256: '1.2.840.10045.4.3.2',
};

const buf = (u8) => u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);

export function parseCertificate(der) {
  return pkijs.Certificate.fromBER(buf(der));
}

export function keyAlgorithm(cert) {
  const oid = cert.subjectPublicKeyInfo.algorithm.algorithmId;
  if (oid === OID.rsaEncryption) return 'RSA';
  if (oid === OID.ecPublicKey) return 'ECDSA';
  throw new Error(`Loại khoá chưa hỗ trợ: ${oid}`);
}

function compareBytes(a, b) {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

/**
 * Tạo signedAttributes và hash cần đưa cho token ký.
 * @returns {{attributes: pkijs.Attribute[], hash: Uint8Array}}
 */
export async function buildSignedAttributes({ contentDigest, certDer, signingTime }) {
  // signingCertificateV2 (ESS): gắn chữ ký với đúng chứng thư, theo yêu cầu của PAdES/CAdES.
  // ESSCertIDv2 { certHash, issuerSerial { issuer: GeneralNames[directoryName], serialNumber } };
  // hashAlgorithm bỏ trống vì mặc định là SHA-256 (DER không ghi giá trị mặc định).
  const cert = parseCertificate(certDer);
  const issuerSerial = new asn1js.Sequence({
    value: [
      new asn1js.Sequence({ value: [new asn1js.Constructed({ idBlock: { tagClass: 3, tagNumber: 4 }, value: [cert.issuer.toSchema()] })] }),
      cert.serialNumber,
    ],
  });
  const essCertIdV2 = new asn1js.Sequence({ value: [new asn1js.OctetString({ valueHex: buf(await sha256(certDer)) }), issuerSerial] });
  const signingCertificateV2 = new asn1js.Sequence({ value: [new asn1js.Sequence({ value: [essCertIdV2] })] });

  const attrs = [
    new pkijs.Attribute({ type: OID.contentType, values: [new asn1js.ObjectIdentifier({ value: OID.data })] }),
    new pkijs.Attribute({ type: OID.signingTime, values: [new asn1js.UTCTime({ valueDate: signingTime })] }),
    new pkijs.Attribute({ type: OID.messageDigest, values: [new asn1js.OctetString({ valueHex: buf(contentDigest) })] }),
    new pkijs.Attribute({ type: OID.signingCertificateV2, values: [signingCertificateV2] }),
  ];
  // DER: các phần tử SET OF sắp theo thứ tự byte.
  const encoded = attrs.map((a) => ({ a, der: new Uint8Array(a.toSchema().toBER(false)) }));
  encoded.sort((x, y) => compareBytes(x.der, y.der));
  const attributes = encoded.map((e) => e.a);
  const toBeSigned = new Uint8Array(new asn1js.Set({ value: attributes.map((a) => a.toSchema()) }).toBER(false));
  return { attributes, hash: await sha256(toBeSigned) };
}

// Windows (CNG) trả chữ ký ECDSA dạng r||s; CMS cần SEQUENCE { INTEGER r, INTEGER s }.
export function ecdsaRawToDer(raw) {
  const half = raw.length / 2;
  const int = (bytes) => {
    let i = 0;
    while (i < bytes.length - 1 && bytes[i] === 0) i++;
    let v = bytes.subarray(i);
    if (v[0] & 0x80) v = Uint8Array.of(0, ...v);
    return new asn1js.Integer({ valueHex: buf(v) });
  };
  return new Uint8Array(new asn1js.Sequence({ value: [int(raw.subarray(0, half)), int(raw.subarray(half))] }).toBER(false));
}

/**
 * Ghép CMS SignedData hoàn chỉnh (DER).
 * @param {object} p
 * @param {pkijs.Attribute[]} p.attributes  Kết quả buildSignedAttributes().
 * @param {Uint8Array} p.certDer            Chứng thư người ký.
 * @param {Uint8Array[]} [p.chainDers]      Chứng thư trung gian (không bắt buộc).
 * @param {Uint8Array} p.signature          Chữ ký từ token.
 */
// SHA-256 kèm tham số NULL, dạng phổ biến mà các bộ kiểm tra chữ ký PDF đều đọc được.
const sha256Alg = () => new pkijs.AlgorithmIdentifier({ algorithmId: OID.sha256, algorithmParams: new asn1js.Null() });

/**
 * Tự kiểm tra CMS trước khi gửi đi: chữ ký từ token phải khớp signedAttributes và nội dung PDF.
 * @param {Uint8Array} cmsDer
 * @param {Uint8Array} signedContent  Các đoạn PDF trong ByteRange, nối lại.
 * @returns {Promise<boolean>}
 */
export async function verifyCms(cmsDer, signedContent) {
  const ci = pkijs.ContentInfo.fromBER(buf(cmsDer));
  const sd = new pkijs.SignedData({ schema: ci.content });
  try {
    const r = await sd.verify({ signer: 0, data: buf(signedContent), checkChain: false, extendedMode: true });
    return !!(r && r.signatureVerified === true);
  } catch {
    return false; // pkijs báo sai lệch (digest/chữ ký) bằng ngoại lệ
  }
}

export function assembleCms({ attributes, certDer, chainDers = [], signature }) {
  const cert = parseCertificate(certDer);
  const alg = keyAlgorithm(cert);
  const sigValue = alg === 'ECDSA' && signature[0] !== 0x30 ? ecdsaRawToDer(signature) : signature;

  const signerInfo = new pkijs.SignerInfo({
    version: 1,
    sid: new pkijs.IssuerAndSerialNumber({ issuer: cert.issuer, serialNumber: cert.serialNumber }),
    digestAlgorithm: sha256Alg(),
    signedAttrs: new pkijs.SignedAndUnsignedAttributes({ type: 0, attributes }),
    signatureAlgorithm:
      alg === 'RSA'
        ? new pkijs.AlgorithmIdentifier({ algorithmId: OID.rsaEncryption, algorithmParams: new asn1js.Null() })
        : new pkijs.AlgorithmIdentifier({ algorithmId: OID.ecdsaWithSha256 }),
    signature: new asn1js.OctetString({ valueHex: buf(sigValue) }),
  });

  const signedData = new pkijs.SignedData({
    version: 1,
    digestAlgorithms: [sha256Alg()],
    encapContentInfo: new pkijs.EncapsulatedContentInfo({ eContentType: OID.data }),
    certificates: [cert, ...chainDers.map(parseCertificate)],
    signerInfos: [signerInfo],
  });

  const contentInfo = new pkijs.ContentInfo({ contentType: OID.signedData, content: signedData.toSchema(true) });
  return new Uint8Array(contentInfo.toSchema().toBER(false));
}
