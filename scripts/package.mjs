// Đóng gói bản cài đặt mang sang máy khác: release/KSK-Signer-<version>/ và file .zip.
//   extension/   -> nạp bằng "Load unpacked" (giữ nguyên Extension ID nhờ trường "key")
//   host/        -> bấm đúp "Cai dat.bat" để cài KSK Signer Host
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const { id } = JSON.parse(readFileSync(join(root, 'keys/extension-id.json'), 'utf8'));
const name = `KSK-Signer-${version}`;
const out = join(root, 'release', name);

const run = (cmd, args, cwd = root) => execFileSync(cmd, args, { cwd, stdio: 'inherit' });
run(process.execPath, ['scripts/build.mjs']);
run('dotnet', ['build', '-c', 'Release', '-o', 'build', '--nologo', '-v', 'q'], join(root, 'native'));

rmSync(out, { recursive: true, force: true });
rmSync(`${out}.zip`, { force: true });
mkdirSync(join(out, 'host'), { recursive: true });
cpSync(join(root, 'dist'), join(out, 'extension'), { recursive: true });
for (const f of ['build/ksk-signer-host.exe', 'install.ps1', 'uninstall.ps1']) cpSync(join(root, 'native', f), join(out, 'host', f.split('/').pop()));

// .bat chỉ dùng ký tự ASCII để cmd.exe đọc đúng trên mọi bảng mã.
const bat = (script) => `@echo off\r\nchcp 65001 >nul\r\npowershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0${script}"\r\necho.\r\npause\r\n`;
writeFileSync(join(out, 'host', 'Cai dat.bat'), bat('install.ps1'));
writeFileSync(join(out, 'host', 'Go cai dat.bat'), bat('uninstall.ps1'));

const guide = `KSK SIGNER ${version} - HƯỚNG DẪN CÀI ĐẶT
==========================================

Yêu cầu: Windows 10 (1903 trở lên) hoặc Windows 11; đã cài driver USB Token
của nhà cung cấp (Viettel-CA, VNPT-CA, BKAV...) và thấy chứng thư trong
certmgr.msc > Personal > Certificates khi cắm token.

BƯỚC 1 - Cài phần mềm ký (KSK Signer Host)
  1. Giải nén gói này vào một thư mục bất kỳ.
  2. Mở thư mục "host", bấm đúp "Cai dat.bat".
     Dòng "Tự kiểm tra" phải có "ok":true.
     Host được chép vào %LOCALAPPDATA%\\KskSigner, không cần quyền admin.

BƯỚC 2 - Nạp tiện ích vào trình duyệt (Chrome / Edge / Cốc Cốc)
  1. Chép thư mục "extension" tới nơi cố định (ví dụ C:\\KskSigner\\extension).
     Không xoá thư mục này sau khi nạp.
  2. Mở chrome://extensions (Edge: edge://extensions), bật "Developer mode".
  3. Bấm "Load unpacked", chọn thư mục "extension".
  4. Kiểm tra ID của tiện ích là: ${id}

BƯỚC 3 - Đóng hẳn trình duyệt (mọi cửa sổ) rồi mở lại.
  Mở admin.csdlksk.vn, đăng nhập, bấm biểu tượng tiện ích để mở bảng ký số.
  Hai dòng "Trang CSDL KSK" và "Phần mềm ký (Host)" phải có chấm xanh.

GỠ CÀI ĐẶT: bấm đúp "host\\Go cai dat.bat", rồi gỡ tiện ích trong chrome://extensions.

XỬ LÝ LỖI
  - "Chưa cài KSK Signer Host": chưa chạy Bước 1, hoặc chưa đóng hẳn trình duyệt sau khi cài.
  - "không cho phép extension này": ID tiện ích khác ${id}; nạp đúng thư mục "extension" của gói này.
  - "Không chạy được KSK Signer Host": phần mềm diệt virus chặn ksk-signer-host.exe, hoặc máy thiếu .NET Framework 4.8.
`;
writeFileSync(join(out, 'HUONG-DAN.txt'), '\ufeff' + guide.replace(/\n/g, '\r\n'));

run('powershell', ['-NoProfile', '-Command', `Compress-Archive -Path '${out}' -DestinationPath '${out}.zip' -Force`]);
console.log(`\nĐã tạo ${out}\nvà ${out}.zip`);
