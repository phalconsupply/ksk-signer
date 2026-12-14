# KSK Signer

Tiện ích Chrome/Edge/Cốc Cốc ký số phiếu khám sức khỏe 2 bước trên CSDL KSK (`admin.csdlksk.vn`) bằng USB Token:

- **Lần 1 – Bác sĩ kết luận:** chứng thư cá nhân của bác sĩ; phiếu chuyển từ *Chưa ký* sang *Chờ ký cơ sở*.
- **Lần 2 – Cơ sở:** chứng thư tổ chức của cơ sở khám bệnh hoặc cơ sở giáo dục; phiếu chuyển sang *Đã hoàn tất*.

Dùng được với mọi nhà cung cấp chữ ký số (Viettel-CA, VNPT-CA, BKAV-CA…) có driver đưa chứng thư vào kho chứng thư Windows.

## Kiến trúc

```
Side panel (src/sidepanel, src/lib)          Native host (native/, C# .NET Framework 4.8)
  ├─ dựng CMS, chèn chữ ký PDF (PAdES)  ◄──►   ├─ đọc chứng thư: kho Windows CurrentUser\My
  ├─ tìm ô ký trên PDF (pdf.js)               └─ ký hash SHA-256 (driver token tự hỏi PIN)
  └─ điều phối ký hàng loạt
        │ chrome.tabs.sendMessage
        ▼
Content script (src/content)  ── REST API cổng, dùng cookie phiên đang đăng nhập
        │ MessageChannel
        ▼
Page bridge (src/page, MAIN world) ── dùng bộ dựng PDF và repository của chính trang để in và lưu phiếu
```

**Cách ký** (chọn trong bảng điều khiển, mặc định "qua máy chủ cổng"):

- **Qua máy chủ cổng** (khuyên dùng): giống nút ký USB Token của cổng. Cổng không có ký hàng loạt cho USB Token (ký hàng loạt của cổng chỉ dùng thẻ CCCD), nên extension ký lần lượt từng phiếu theo đúng chuỗi gọi này.
  1. `TokenSignRepository.prepare`: gửi PDF, ô ký, ảnh chữ ký PNG, chứng thư, CCCD, mã phiếu; máy chủ trả mã phiên và hash.
  2. Native host ký hash trên token, thay cho phần mềm TokenService (localhost:8888) mà cổng dùng.
  3. `finalize` và `download`: máy chủ ghép chữ ký vào PDF, extension tải PDF đã ký về.
  4. `updateHealthCheckup`: lưu `base64_ca`, `status`, `cks_signer`, `cks_issuer = "JTH-CA"`.
- **Tự ký tại máy** (thử nghiệm): tự dựng PAdES (`pades.js`, `cms.js`), token ký hash, **tự kiểm tra chữ ký** (`verifyCms`) rồi lưu bằng `updateHealthCheckup` với `cks_issuer` là nhà cung cấp chứng thư.
  Thực tế máy chủ không nhận (`CHECKUP_UPDATE_ERROR`, xem bên dưới). Bị từ chối 2 phiếu liên tiếp thì dừng ngay để khỏi tốn lượt ký của token.
  Từ 0.1.10 không còn tự chuyển từ máy chủ sang ký tại máy.

### Máy chủ chặn ký (`ERROR_99`)

Ký qua máy chủ cổng **tính lượt ký theo định mức** (bản dịch của cổng có "lượt ký", "Định mức đã sử dụng/còn lại", "File chưa ký không bị tính lượt ký").
Thực tế 14/12/2026: ký được 10 phiếu (22:22–22:23), 41 giây sau bước `prepare` trả `ERROR_99` cho mọi phiếu, cả phiếu mới lẫn cũ, kéo dài ít nhất tới 23:04.
Tự ký tại máy thì máy chủ trả `CHECKUP_UPDATE_ERROR` khi lưu, kể cả khi CMS đã có `issuerSerial`, chữ ký tự kiểm tra hợp lệ và `cks_issuer` đúng nhà cung cấp (0.1.2, 0.1.3, 0.1.8, 0.1.9).

Cách extension xử lý (từ 0.1.10):

- `prepare` bị từ chối (HTTP 4xx, lúc token **chưa ký gì**): thử phiếu khác trước. Một phiếu bị từ chối riêng 3 lần thì bỏ qua phiếu đó.
- 2 phiếu khác nhau liên tiếp bị từ chối: coi là **máy chủ chặn chung**. Nhật ký ghi số phiếu đã ký được trước khi bị chặn.
  Extension chờ, cứ 10 phút thử `prepare` lại 1 lần với phiếu kế tiếp: không tốn lượt ký, không hỏi PIN. Máy chủ nhận lại thì ký tiếp.
  Chặn quá 16 giờ thì dừng hẳn. Hết phiên đăng nhập trong lúc chờ thì dừng và báo đăng nhập lại.
- Khi máy chủ mở lại, nhật ký ghi thời gian chặn và gợi ý giá trị **"Tối đa phiếu/giờ"**.
  Đặt giá trị này thì extension tự giãn ra, không ký quá N phiếu trong 60 phút gần nhất, để không chạm giới hạn.

| Thư mục/tệp | Vai trò |
|---|---|
| `src/lib/pades.js` | Chèn trường chữ ký bằng *incremental update*: ký Lần 2 không làm hỏng chữ ký Lần 1 |
| `src/lib/cms.js` | CMS SignedData detached (signingCertificateV2, RSA và ECDSA) |
| `src/lib/anchors.js` | Dò chữ "NGƯỜI KẾT LUẬN", "CƠ SỞ KHÁM BỆNH, CHỮA BỆNH"… để đặt khung chữ ký |
| `src/lib/stamp.js` | Vẽ hình chữ ký (tên, thời gian) bằng canvas, nhúng vào PDF dạng JPEG |
| `src/lib/flow.js` | Quy trình ký một phiếu, kèm các bước kiểm tra an toàn |
| `src/page/page-bridge.js` | Tìm `HealthCheckupRepository`, `AuthService`, bộ dựng PDF trong bundle của cổng |
| `native/KskSignerHost.cs` | Native messaging host: `hello`, `listCerts`, `signHash`, `forgetKeys` |

## Cài đặt cho máy phát triển

Yêu cầu: Node.js 20 trở lên, .NET SDK 8 trở lên (chỉ để build host). Máy trạm dùng host chỉ cần Windows 10/11, vì .NET Framework 4.8 có sẵn.

```powershell
npm install
npm run keygen          # tạo keys/extension-key.pem (GIỮ BÍ MẬT) và extension ID cố định
npm run build           # build extension vào dist/
cd native
dotnet build -c Release -o build
powershell -ExecutionPolicy Bypass -File install.ps1    # đăng ký host cho người dùng hiện tại
```

Nạp extension: mở `chrome://extensions`, bật *Developer mode*, chọn *Load unpacked* rồi chọn thư mục `dist/`.
Extension ID phải là `janpfpdmkjjdmkinjmjdekglbfklhdaf` (lấy từ `keys/extension-id.json`), khớp với `allowed_origins` của host.

Gỡ host: `powershell -ExecutionPolicy Bypass -File native/uninstall.ps1`.

## Cài lên máy khác (máy trạm phòng khám)

```powershell
npm run package     # tạo release/KSK-Signer-<version>/ và file .zip
```

Mang file zip sang máy trạm, rồi làm theo `HUONG-DAN.txt` trong gói:

1. Bấm đúp `host\Cai dat.bat`: host được chép vào `%LOCALAPPDATA%\KskSigner` và đăng ký cho Chrome, Edge, Cốc Cốc. Không cần quyền admin.
2. Nạp thư mục `extension` bằng *Load unpacked*.
3. **Đóng hẳn trình duyệt rồi mở lại.** Trình duyệt chỉ đọc đăng ký host khi khởi động.

Mỗi máy và mỗi tài khoản Windows dùng trình duyệt đều phải chạy bước 1.

## Kiểm thử

```powershell
npm test                                    # ký 2 lần nối tiếp bằng khoá thử, xác minh cả 2 chữ ký
node scripts/host-smoke.mjs                 # thử giao thức native host
npm run sim                                 # mô phỏng chế độ ký tự động (cổng và host giả lập)
node scripts/browser-selftest.mjs --thumbprint <THUMBPRINT>
```

`browser-selftest` mở Chromium (bản của Playwright) có nạp extension. Nó dựng một PDF mẫu tiếng Việt, ký 2 lần qua native host bằng chứng thư `<THUMBPRINT>` trong kho Windows, xác minh lại, và lưu `signed.pdf` và `page1.png` vào `.selftest/result/`.
Có thể xác minh độc lập bằng OpenSSL: `openssl cms -verify -binary -inform DER -in sig.p7s -content content.bin -noverify`.

`npm run sim` mở side panel thật trong Chromium, giả lập cổng (25 phiếu, có ERROR_99, 429, phiếu lỗi cố định) và host.
Nó kiểm tra: mỗi lượt lấy 10 phiếu, tự lấy tiếp đến hết, nghỉ rồi thử lại khi máy chủ bận, không ký trùng, không lặp vô hạn, token không ký thừa lần nào.
Biến môi trường: `SIM_LIMIT=7` (dừng sau 7 phiếu), `SIM_STOP_MS=1500` (bấm Dừng giữa chừng), `SIM_MANUAL=1` (chế độ tay).
Các biến khác:
- `SIM_MODE=local`.
- `SIM_QUOTA=10`: máy chủ cho 10 lượt rồi chặn, sau 4 lần từ chối thì mở thêm 10 lượt. Phải nhận ra chặn chung, chờ, ký tiếp và gợi ý "Tối đa phiếu/giờ" = 10.
- `SIM_RATE=10`: giới hạn 10 phiếu/giờ.
- `SIM_MODE=local SIM_REJECT_LOCAL=1`: máy chủ không nhận PDF tự ký, phải dừng sau 2 phiếu.

## Chế độ ký tự động và điều tiết tốc độ

- Mỗi lượt lấy 10 phiếu (`AUTO_CHUNK`), ký xong tự lấy lượt tiếp. Phiếu đã xử lý trong phiên (ký, bỏ qua, lỗi) không bị lấy lại.
- Nhịp ký bắt đầu 3 giây/phiếu, nhanh dần tới 2 giây khi thuận lợi. Gặp 429, 5xx hoặc quá giờ thì giãn gấp đôi (tối đa 30 giây) và nghỉ 20–120 giây rồi ký lại; tối đa 3 lần cho mỗi phiếu.
- `ERROR_99` ở bước chuẩn bị: xem mục "Máy chủ chặn ký". "Tối đa phiếu/giờ" giới hạn số phiếu ký trong 60 phút gần nhất.
- 4 phiếu lỗi liên tiếp thì nghỉ 5 phút; sau 2 lần nghỉ dài vẫn lỗi thì dừng hẳn.
- Hết phiên đăng nhập, trang không tương thích, mất kết nối trang hoặc lỗi USB Token thì dừng ngay.
- Trước khi chạy: kiểm tra host, chứng thư, đăng nhập. Trong lúc chạy khoá mọi điều khiển trừ nút Dừng.
- Các thông số nằm trong `PACE` ở `src/sidepanel/sidepanel.js`.

## Cần xác minh trên cổng thật trước khi dùng rộng

Phần ký PDF, CMS và native host đã kiểm thử. Phần tích hợp với cổng được dựng theo hành vi đã quan sát, nhưng **chưa chạy trên tài khoản thật**:

1. **Chẩn đoán trang:** đăng nhập cổng, mở side panel và bấm *Chẩn đoán trang*. Các mục `repository`, `toForm`, `renderHealthCheckupPdfBlob` hoặc (`pdfDocumentComponent` + `reactPdf` + `reactCreateElement`), `categoryMedicalOptions`, `provinces` phải có giá trị.
2. **PDF Lần 1:** so sánh PDF dựng ra với bản cổng tự in (tên tỉnh/xã, dân tộc, nguồn chi trả hiển thị đúng chữ, không phải mã).
3. **Lưu phiếu:** ký thử **một** phiếu Lần 1. Kiểm tra phiếu chuyển sang *Chờ ký cơ sở* và PDF trên cổng có chữ ký hợp lệ khi mở bằng Adobe Reader hoặc Foxit.
4. **Giá trị `cks_signer` / `cks_issuer`:** đối chiếu với một phiếu ký bằng cách chính thức (DevTools → Network → request cập nhật phiếu).
5. **Lần 2:** tải PDF đã ký (`/ca/download?source=MANUAL`), ký nối tiếp, phiếu sang *Đã hoàn tất*, PDF có 2 chữ ký hợp lệ.
6. **Token từng nhà cung cấp:** hộp thoại PIN của Viettel-CA, VNPT-CA, BKAV; trường hợp nhập PIN sẵn trong side panel; trường hợp sai PIN (lô phải dừng ngay).

## Giới hạn hiện tại

- Chưa có dấu thời gian (TSA) và dữ liệu xác minh dài hạn (LTV).
- Chưa kiểm tra đầy đủ các mục theo QĐ 3670 trước khi ký. Hiện chỉ kiểm tra họ tên, ngày sinh, CCCD bác sĩ, phiếu trùng và trạng thái.
- Trang PDF bị xoay có thể làm lệch vị trí chữ ký (sẽ có cảnh báo).
- Token ECDSA đã có đường xử lý nhưng chưa thử với thiết bị thật.
