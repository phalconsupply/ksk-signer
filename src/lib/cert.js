// Đọc thông tin hiển thị từ chứng thư số Việt Nam: tên, CCCD (cá nhân), MST (tổ chức), nhà cung cấp.

import { parseCertificate } from './cms.js';
import { fromBase64 } from './bytes.js';

const NAMES = {
  '2.5.4.3': 'CN',
  '2.5.4.10': 'O',
  '2.5.4.11': 'OU',
  '2.5.4.7': 'L',
  '2.5.4.8': 'ST',
  '2.5.4.6': 'C',
  '2.5.4.12': 'T',
  '2.5.4.5': 'SERIALNUMBER',
  '0.9.2342.19200300.100.1.1': 'UID',
  '1.2.840.113549.1.9.1': 'E',
};

function rdnMap(name) {
  const out = {};
  for (const tv of name.typesAndValues) {
    const key = NAMES[tv.type] || tv.type;
    const v = tv.value && tv.value.valueBlock ? String(tv.value.valueBlock.value ?? '') : '';
    (out[key] ||= []).push(v.trim());
  }
  return out;
}

const PROVIDERS = [
  [/VIETTEL/i, 'Viettel-CA'],
  [/VNPT/i, 'VNPT-CA'],
  [/BKAV/i, 'BKAV-CA'],
  [/FPT/i, 'FPT-CA'],
  [/NACENCOMM|\bCA2\b/i, 'CA2'],
  [/NEWTEL/i, 'NewTel-CA'],
  [/EASYCA|SOFTDREAMS/i, 'EasyCA'],
  [/MISA/i, 'MISA-CA'],
  [/VGCA|BAN CO YEU/i, 'VGCA'],
  [/VIETNAMPOST|VNPOST/i, 'VNPost-CA'],
  [/TRUSTCA/i, 'TrustCA'],
  [/FASTCA/i, 'FastCA'],
];

export function providerName(issuerText) {
  for (const [re, name] of PROVIDERS) if (re.test(issuerText)) return name;
  return 'USB Token';
}

// UID trong chứng thư VN có dạng "CCCD:0790...", "CMND:...", "MST:0101234567", "MNS:..."
function identifiers(subject) {
  const ids = {};
  const values = [...(subject.UID || []), ...(subject.SERIALNUMBER || [])];
  for (const v of values) {
    const m = /^(CCCD|CMND|HC|MST|MNS)\s*[:\-]\s*([\w-]+)/i.exec(v);
    if (m) ids[m[1].toUpperCase()] = m[2];
  }
  return ids;
}

/** Thông tin chứng thư từ DER (Uint8Array) hoặc base64. */
export function describeCertificate(der) {
  const bytes = typeof der === 'string' ? fromBase64(der) : der;
  const cert = parseCertificate(bytes);
  const subject = rdnMap(cert.subject);
  const issuer = rdnMap(cert.issuer);
  const ids = identifiers(subject);
  const issuerText = [...(issuer.CN || []), ...(issuer.O || [])].join(' ');
  const notBefore = cert.notBefore.value;
  const notAfter = cert.notAfter.value;
  return {
    commonName: (subject.CN || [''])[0],
    organization: (subject.O || [''])[0],
    cccd: ids.CCCD || ids.CMND || '',
    taxCode: ids.MST || ids.MNS || '',
    isOrganization: Boolean(ids.MST || ids.MNS) && !(ids.CCCD || ids.CMND),
    issuerName: (issuer.CN || [''])[0],
    provider: providerName(issuerText),
    notBefore,
    notAfter,
    expired: Date.now() > notAfter.getTime(),
  };
}
