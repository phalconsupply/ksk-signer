// Đọc các trường của bản ghi phiếu khám từ API CSDL KSK (tên trường có thể khác nhau giữa các loại phiếu).

export const STATUS_LABELS = {
  init: 'Chưa ký',
  inprogress: 'Chờ ký cơ sở',
  completed: 'Đã hoàn tất',
};

const first = (...vals) => {
  for (const v of vals) if (v != null && String(v).trim() !== '') return String(v).trim();
  return '';
};

export const recordId = (r) => first(r.id, r.check_up_id);
export const patientName = (r) => first(r.patient && r.patient.full_name, r.full_name, r.patient_name);
export const patientCccd = (r) => first(r.patient && r.patient.id_number, r.id_number);
export const examDate = (r) => first(r.ngay_kham, r.ngayKham, r.examination_date, r.created_at);
export const doctorCccd = (r) => first(r.doctor_citizen_id, r.cccd_bac_si, r.doctorCitizenId);
export const recordStatus = (r) => first(r.status) || 'init';

// Phiếu đồng bộ từ phần mềm khác không ký qua giao diện nhập tay.
export const isSyncRecord = (r) => [r.dataSource, r.submissionMethod, r.submission_method, r.source_type].some((v) => String(v || '').toUpperCase() === 'SYNC');

/** Ngày dạng YYYYMMDD từ "2026-12-14", "2026-12-14T08:00:00", "14/12/2026". */
export function dayKey(value) {
  const s = String(value || '').trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return `${m[1]}${m[2]}${m[3]}`;
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(s);
  if (m) return `${m[3]}${m[2].padStart(2, '0')}${m[1].padStart(2, '0')}`;
  return '';
}

export function formatDate(value) {
  const k = dayKey(value);
  return k ? `${k.slice(6, 8)}/${k.slice(4, 6)}/${k.slice(0, 4)}` : '';
}

/** Khoá phát hiện phiếu trùng: cùng CCCD và cùng ngày khám. */
export function duplicateKey(r) {
  const cccd = patientCccd(r).replace(/\D/g, '');
  const day = dayKey(examDate(r));
  return cccd && day ? `${cccd}|${day}` : '';
}

export const digitsOnly = (s) => String(s || '').replace(/\D/g, '');

export function maskCccd(s) {
  const d = digitsOnly(s);
  return d.length >= 9 ? `${d.slice(0, 3)}*****${d.slice(-3)}` : d;
}
