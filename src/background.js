// Service worker: chỉ cấu hình side panel. Việc ký (native host) và điều phối do side panel làm,
// để vòng đời kết nối tới USB Token gắn với lúc người dùng đang mở bảng điều khiển.
chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch((err) => console.error('Không cấu hình được side panel:', err));
