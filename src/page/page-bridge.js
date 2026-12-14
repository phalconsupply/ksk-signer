// Page bridge: chạy trong MAIN world của admin.csdlksk.vn.
//
// Cổng CSDL KSK tự dựng PDF phiếu khám ở trình duyệt (React-PDF) và lưu phiếu qua tầng repository
// của ứng dụng. Để PDF ký số giống hệt bản cổng tự in, bridge này nạp lại các module JS mà trang
// đang dùng (cùng URL nên trình duyệt trả về đúng instance đang chạy) và gọi các hàm đó.
//
// Phần này phụ thuộc vào cấu trúc bundle của cổng: khi cổng cập nhật, dùng nút "Chẩn đoán trang"
// trong side panel để xem thành phần nào không còn tìm thấy.
//
// Giao tiếp với content script qua MessageChannel (xem src/content/content.js).

(() => {
  const VERSION = '0.1.10';
  // Giá trị cổng dùng cho trường cks_issuer khi lưu PDF do máy chủ ký (hằng số trong bundle của cổng).
  // PDF tự ký tại máy thì gửi tên nhà cung cấp chứng thư thật (VNPT-CA, Viettel-CA, BKAV-CA...).
  const CKS_ISSUER = 'JTH-CA';
  if (window.__kskSignerBridge === VERSION) return;
  window.__kskSignerBridge = VERSION;

  const HANDSHAKE = 'ksk-signer:connect';
  const CACHE_MS = 30 * 60 * 1000;
  const FAILED_SCAN_RETRY_MS = 60 * 1000;

  // Lỗi cấu trúc trang (không tìm thấy thành phần cần dùng): ký tiếp các phiếu khác cũng sẽ lỗi y hệt.
  class IncompatibleError extends Error {
    constructor(message) {
      super(message);
      this.code = 'PAGE_INCOMPATIBLE';
    }
  }

  // ---------------------------------------------------------------- trace & timeout

  let activePort = null;
  function trace(message) {
    try {
      console.debug('[KSK Signer]', message);
      if (activePort) activePort.postMessage({ trace: message, at: Date.now() });
    } catch {
      /* không chặn luồng chính vì log */
    }
  }

  function withTimeout(promise, ms, what) {
    let timer;
    return Promise.race([
      Promise.resolve(promise).finally(() => clearTimeout(timer)),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Quá ${Math.round(ms / 1000)} giây chờ: ${what}`)), ms);
      }),
    ]);
  }

  async function timed(what, fn) {
    const t0 = performance.now();
    trace(`${what}...`);
    try {
      const r = await fn();
      trace(`${what}: xong (${Math.round(performance.now() - t0)} ms)`);
      return r;
    } catch (e) {
      trace(`${what}: lỗi sau ${Math.round(performance.now() - t0)} ms: ${e.message}`);
      throw e;
    }
  }

  // ---------------------------------------------------------------- tìm module của trang

  // Chunk có thể chứa logic phiếu khám; vendor/thư viện thì bỏ qua (pdf-vendor, react-vendor xử lý riêng).
  const APP_CHUNK = /health|checkup|examination|detail|form|pdf|sign|^use-|^get-|^index$|^main$|^app$/i;
  const isAppChunk = (url) => !/vendor/i.test(chunkName(url)) && APP_CHUNK.test(chunkName(url));

  const ASSET_PATH = /^\/assets\/[\w./-]+\.js$/;

  function sameOriginAsset(url, base = location.href) {
    try {
      const u = new URL(url, base);
      return u.origin === location.origin && ASSET_PATH.test(u.pathname) ? u.origin + u.pathname : null;
    } catch {
      return null;
    }
  }

  // "assets/get-health-checkup-list.use-case-AbC12345.js" -> "get-health-checkup-list.use-case"
  const chunkName = (url) => url.split('/').pop().replace(/-[\w-]{8}\.js$/, '').replace(/\.js$/, '');

  function loadedScriptUrls() {
    const urls = new Set();
    const add = (u) => {
      const a = sameOriginAsset(u);
      if (a) urls.add(a);
    };
    document.querySelectorAll('script[src], link[rel="modulepreload"][href]').forEach((el) => add(el.src || el.href));
    performance.getEntriesByType('resource').forEach((e) => add(e.name));
    return urls;
  }

  function mainEntryUrl() {
    const el = document.querySelector('script[type="module"][src*="/assets/"]');
    if (el) {
      const u = sameOriginAsset(el.src);
      if (u) return u;
    }
    for (const u of loadedScriptUrls()) if (/^(?:index|main|app)$/.test(chunkName(u))) return u;
    return null;
  }

  // Vite ghi tên các chunk lazy-load dưới dạng chuỗi trong bundle, ví dụ "assets/health-checkup-AbC1.js".
  function chunkRefsInSource(source, baseUrl) {
    const found = [];
    for (const m of source.matchAll(/["'`]((?:\.{1,2}\/|\/)?(?:assets\/)?(?:js\/)?[\w.-]+-[\w-]+\.js)["'`]/g)) {
      const ref = m[1];
      const candidates = ref.startsWith('assets/') ? ['/' + ref] : [ref, '/assets/' + ref.replace(/^\.\//, '')];
      for (const c of candidates) {
        const u = sameOriginAsset(c, baseUrl);
        if (u) {
          found.push(u);
          break;
        }
      }
    }
    return found;
  }

  async function refsOf(url) {
    try {
      const text = await withTimeout(fetch(url).then((r) => r.text()), 20000, `tải ${chunkName(url)}`);
      return chunkRefsInSource(text, url);
    } catch (e) {
      trace(`Không đọc được ${chunkName(url)}: ${e.message}`);
      return [];
    }
  }

  // Danh sách chunk: đang nạp + tham chiếu từ bundle chính + tham chiếu từ các chunk ứng dụng (thêm 1 cấp).
  // Cấp 2 cần thiết vì bộ dựng PDF (index-*.js) chỉ được tham chiếu từ modal PDF, không từ bundle chính.
  let chunkUrlsCache = null;
  async function allChunkUrls() {
    if (chunkUrlsCache) return chunkUrlsCache;
    const urls = loadedScriptUrls();
    const main = mainEntryUrl();
    if (main) for (const u of await refsOf(main)) urls.add(u);
    const level1 = [...urls].filter((u) => isAppChunk(u));
    for (const refs of await Promise.all(level1.map(refsOf))) for (const u of refs) urls.add(u);
    chunkUrlsCache = [...urls];
    return chunkUrlsCache;
  }

  const importCache = new Map();
  function importOnce(url) {
    if (!importCache.has(url)) importCache.set(url, withTimeout(import(url), 20000, `nạp ${chunkName(url)}`).catch(() => null));
    return importCache.get(url);
  }

  function exportedValues(mod) {
    const out = [];
    for (const v of Object.values(mod || {})) {
      out.push(v);
      if (v && typeof v === 'object' && !Array.isArray(v)) for (const inner of Object.values(v)) out.push(inner);
    }
    return out;
  }

  const fnSource = (fn) => {
    try {
      return Function.prototype.toString.call(fn);
    } catch {
      return '';
    }
  };

  // ---------------------------------------------------------------- DI container của ứng dụng

  let containerPromise = null;
  function getContainer() {
    if (!containerPromise) {
      containerPromise = timed('Tìm repository của trang', async () => {
        const main = mainEntryUrl();
        if (!main) throw new IncompatibleError('Không tìm thấy bundle chính của trang CSDL KSK.');
        const mod = await importOnce(main);
        for (const v of exportedValues(mod)) {
          if (!v || typeof v.getInstance !== 'function') continue;
          try {
            const c = v.getInstance();
            const repo = c && typeof c.resolve === 'function' ? c.resolve('HealthCheckupRepository') : null;
            if (repo && typeof repo.getHealthCheckupById === 'function' && typeof repo.updateHealthCheckup === 'function') {
              return { container: c, repo, mainModule: mod };
            }
          } catch {
            /* thử export khác */
          }
        }
        throw new IncompatibleError('Không tìm thấy HealthCheckupRepository trong trang CSDL KSK.');
      }).catch((e) => {
        containerPromise = null;
        throw e;
      });
    }
    return containerPromise;
  }

  function resolveService(container, name) {
    try {
      return container.resolve(name);
    } catch {
      return null;
    }
  }

  // ---------------------------------------------------------------- bộ dựng PDF của trang

  const isOptionList = (a) =>
    Array.isArray(a) && a.length > 1 && a.every((o) => o && typeof o === 'object' && 'value' in o && 'label' in o);

  function findOptionList(modules, predicate) {
    for (const mod of modules) for (const v of exportedValues(mod)) if (isOptionList(v) && predicate(v)) return v;
    return null;
  }


  const KEYED = (key) => new RegExp(`["']?\\b${key}["']?\\s*:`);

  let pdfKitPromise = null;
  let pdfKitFailedAt = 0;
  function getPdfKit() {
    if (!pdfKitPromise && Date.now() - pdfKitFailedAt < FAILED_SCAN_RETRY_MS) {
      return Promise.reject(new IncompatibleError('Lần dò bộ dựng PDF vừa thất bại; tải lại trang (F5) rồi thử lại.'));
    }
    if (!pdfKitPromise) {
      pdfKitPromise = timed('Dò bộ dựng PDF của trang', async () => {
        const urls = await allChunkUrls();
        const { mainModule } = await getContainer();
        const byName = (re) => urls.filter((u) => re.test(chunkName(u)));

        const appUrls = urls.filter(isAppChunk);
        trace(`Có ${urls.length} chunk, nạp ${appUrls.length} chunk ứng dụng`);
        const appModules = (await Promise.all(appUrls.map(async (url) => ({ url, mod: await importOnce(url) })))).filter((m) => m.mod);

        let renderBlob = null;
        let docComponent = null;
        const formCandidates = [];
        for (const { url, mod } of [{ url: 'main', mod: mainModule }, ...appModules]) {
          for (const [key, v] of Object.entries(mod)) {
            if (typeof v !== 'function') continue;
            if (key === 'renderHealthCheckupPdfBlob' || v.name === 'renderHealthCheckupPdfBlob') renderBlob = v;
            const src = fnSource(v);
            if (src.length > 200000) continue;
            if (!docComponent && (v.name === 'HealthCheckupPdfDocument' || (src.includes('medicalFacilityName') && src.includes('categoryMedicalOptions')))) {
              docComponent = v;
            }
            // Ứng viên hàm "bản ghi -> dữ liệu form". Hàm thật có thể chỉ gọi tiếp một hàm nội bộ
            // (ví dụ (r, c) => { const f = map(r, c); return {...f, examinationInfo: ...} }) nên chỉ cần
            // nhắc tới một trong hai khối. Chọn đúng hàm bằng cách chạy thử trên phiếu thật (pickForm).
            if (
              src.length < 60000 &&
              v.length >= 1 &&
              v.length <= 3 &&
              !/^async\b/.test(src) &&
              (src.includes('examinationInfo') || src.includes('administrativeInfo'))
            ) {
              formCandidates.push({
                fn: v,
                where: `${url === 'main' ? 'main' : chunkName(url)}.${key}`,
                length: src.length,
                keyed: KEYED('administrativeInfo').test(src) && KEYED('examinationInfo').test(src),
              });
            }
          }
        }
        // Hàm ngắn (chỉ ánh xạ/gọi tiếp) thử trước; hàm dài thường là component hoặc logic khác.
        formCandidates.sort((a, b) => a.length - b.length);

        let pdfFn = null;
        for (const url of byName(/^pdf-vendor$/)) {
          for (const v of exportedValues(await importOnce(url))) {
            if (typeof v === 'function' && v.name === 'pdf') pdfFn = v;
            else if (v && typeof v === 'object' && typeof v.pdf === 'function') pdfFn = v.pdf;
            if (pdfFn) break;
          }
        }

        let createElement = null;
        for (const url of byName(/^react-vendor$/)) {
          for (const v of exportedValues(await importOnce(url))) {
            if (v && typeof v === 'object' && typeof v.jsx === 'function') createElement = (c, p) => v.jsx(c, p);
            else if (v && typeof v === 'object' && typeof v.createElement === 'function') createElement = (c, p) => v.createElement(c, p);
            if (createElement) break;
          }
        }

        const modules = [mainModule, ...appModules.map((m) => m.mod)];
        const ethnicityOptions = findOptionList(modules, (a) => a.some((o) => /^kinh$/i.test(String(o.label).trim())));
        const paymentTypeOptions = findOptionList(modules, (a) => a.some((o) => /lao động/i.test(String(o.label))));

        trace(
          `toForm: ${formCandidates.length} ứng viên; renderHealthCheckupPdfBlob: ${!!renderBlob}; ` +
            `component: ${!!docComponent}; pdf(): ${!!pdfFn}; createElement: ${!!createElement}`,
        );
        return {
          renderBlob,
          docComponent,
          pdfFn,
          createElement,
          formCandidates,
          formFn: null,
          ethnicityOptions,
          paymentTypeOptions,
          chunkNames: urls.map(chunkName).sort(),
          loadedAppChunks: appModules.map((m) => chunkName(m.url)).sort(),
        };
      }).catch((e) => {
        pdfKitPromise = null;
        pdfKitFailedAt = Date.now();
        throw e;
      });
    }
    return pdfKitPromise;
  }

  function cloneRecord(record) {
    try {
      return structuredClone(record);
    } catch {
      return JSON.parse(JSON.stringify(record));
    }
  }

  // Chạy thử từng ứng viên trên bản ghi thật; hàm đúng trả object có administrativeInfo (họ tên, ngày sinh...).
  function pickForm(kit, record, categoryMedicalOptions) {
    const ordered = kit.formFn ? [kit.formFn, ...kit.formCandidates.filter((c) => c !== kit.formFn)] : kit.formCandidates;
    const tried = [];
    for (const c of ordered) {
      try {
        const form = c.fn(cloneRecord(record), categoryMedicalOptions);
        const info = form && typeof form === 'object' && typeof form.then !== 'function' ? form.administrativeInfo : null;
        const ok = info && typeof info === 'object' && typeof info.fullName === 'string' && info.fullName.trim() !== '';
        if (ok) {
          if (kit.formFn !== c) trace(`Dùng ${c.where} làm hàm toForm`);
          kit.formFn = c;
          return form;
        }
        tried.push(`${c.where}: không ra dữ liệu form`);
      } catch (e) {
        tried.push(`${c.where}: ${e.message}`);
      }
    }
    trace(`Đã thử toForm: ${tried.join(' | ') || 'không có ứng viên'}`);
    trace(`Bản ghi chi tiết có các khóa: ${Object.keys(record || {}).slice(0, 40).join(', ')}`);
    throw new IncompatibleError(`Không tìm thấy hàm chuyển dữ liệu phiếu của trang (toForm). Đã thử ${ordered.length} hàm; xem "Chẩn đoán trang".`);
  }

  // Hàm "form -> dữ liệu gửi lên" (toPayload): kết quả có khối patient và không còn administrativeInfo.
  // Cổng gọi đúng hàm này trước khi cập nhật phiếu (updateHealthCheckup đưa tiếp qua toCreateDTO).
  function pickPayload(kit, form, categoryMedicalOptions) {
    const ordered = kit.payloadFn ? [kit.payloadFn, ...kit.formCandidates.filter((c) => c !== kit.payloadFn)] : kit.formCandidates;
    const tried = [];
    for (const c of ordered) {
      if (c === kit.formFn) continue;
      try {
        const payload = c.fn(cloneRecord(form), categoryMedicalOptions);
        const ok = payload && typeof payload === 'object' && typeof payload.then !== 'function' && payload.patient && typeof payload.patient === 'object' && !payload.administrativeInfo;
        if (ok) {
          if (kit.payloadFn !== c) trace(`Dùng ${c.where} làm hàm toPayload`);
          kit.payloadFn = c;
          return payload;
        }
        tried.push(`${c.where}: không ra dữ liệu gửi lên`);
      } catch (e) {
        tried.push(`${c.where}: ${e.message}`);
      }
    }
    trace(`Đã thử toPayload: ${tried.join(' | ') || 'không có ứng viên'}`);
    throw new IncompatibleError('Không tìm thấy hàm chuẩn bị dữ liệu lưu phiếu của trang (toPayload).');
  }

  // Danh mục cần cho mẫu in: loại hình khám, đối tượng ưu tiên, tên cơ sở, tỉnh/xã.
  let catalogs = null;
  let provincesLoading = null;
  let provincesTriedAt = 0;

  // Tải danh sách tỉnh ở nền (một yêu cầu tại một thời điểm, cách nhau ít nhất 2 phút).
  function refreshProvinces(cat) {
    if (provincesLoading || Date.now() - provincesTriedAt < 120000 || !cat.commonRepo || !cat.commonRepo.getProvinces) return;
    provincesTriedAt = Date.now();
    provincesLoading = Promise.resolve()
      .then(() => cat.commonRepo.getProvinces())
      .then((list) => {
        if (Array.isArray(list) && list.length) {
          cat.provinces = list;
          trace(`Đã có danh sách tỉnh (${list.length}), các phiếu sau sẽ in tên tỉnh/xã`);
        }
      })
      .catch((e) => trace(`Tải danh sách tỉnh ở nền lỗi: ${e.message}`))
      .finally(() => (provincesLoading = null));
  }
  async function getCatalogs() {
    if (catalogs && Date.now() - catalogs.at < CACHE_MS) {
      if (!catalogs.provinces.length) refreshProvinces(catalogs);
      return catalogs;
    }
    return timed('Tải danh mục của trang', async () => {
      const { container, repo } = await getContainer();
      const facilityRepo = resolveService(container, 'FacilityRepository');
      const commonRepo = resolveService(container, 'CommonRepository');
      const safe = (what, call, ms = 15000) =>
        withTimeout(Promise.resolve().then(call), ms, what).catch((e) => {
          trace(`Bỏ qua ${what}: ${e.message}`);
          return null;
        });
      // API thông tin cơ sở có lúc rất chậm: không chặn lô vì nó, nhưng vẫn chờ ở nền
      // để các phiếu sau có tên cơ sở trên mẫu in.
      const facilityCall = Promise.resolve()
        .then(() => facilityRepo && facilityRepo.getFacilityProfile && facilityRepo.getFacilityProfile())
        .catch((e) => {
          trace(`Không lấy được thông tin cơ sở: ${e.message}`);
          return null;
        });
      const provincesCall = Promise.resolve().then(() => commonRepo && commonRepo.getProvinces && commonRepo.getProvinces());
      provincesTriedAt = Date.now();
      const [categories, patientTypes, facility, provinces] = await Promise.all([
        safe('danh mục loại hình khám', () => repo.getCategoryMedicalList && repo.getCategoryMedicalList()),
        safe('danh mục đối tượng', () => repo.getPatientTypeList && repo.getPatientTypeList()),
        safe('thông tin cơ sở', () => facilityCall, 30000),
        // API danh sách tỉnh của cổng có lúc rất chậm; thiếu nó thì PDF in mã tỉnh/xã thay cho tên.
        // Chờ tối đa 30 giây, sau đó tiếp tục tải ở nền (refreshProvinces) để không chặn từng phiếu.
        safe('danh sách tỉnh', () => provincesCall, 30000),
      ]);
      const byId = (a, b) => (a.id ?? 0) - (b.id ?? 0);
      catalogs = {
        at: Date.now(),
        commonRepo,
        categoryMedicalOptions: (Array.isArray(categories) ? [...categories] : []).sort(byId).map((c) => ({ label: `${c.code} - ${c.name}`, value: c.code })),
        priorityGroupOptions: (Array.isArray(patientTypes) ? [...patientTypes] : []).sort(byId).map((p, i) => ({ label: `${i + 1} - ${p.name}`, value: String(p.id) })),
        facilityName: (facility && facility.tenCskb) || '',
        provinces: Array.isArray(provinces) ? provinces : [],
        wards: new Map(),
      };
      if (!catalogs.provinces.length) {
        // Lời gọi vừa quá giờ vẫn đang chạy: chờ nó ở nền thay vì gửi yêu cầu mới.
        const current = catalogs;
        provincesLoading = provincesCall
          .then((list) => {
            if (Array.isArray(list) && list.length && !current.provinces.length) {
              current.provinces = list;
              trace(`Đã có danh sách tỉnh (${list.length}), các phiếu sau sẽ in tên tỉnh/xã`);
            }
          })
          .catch((e) => trace(`Tải danh sách tỉnh lỗi: ${e.message}`))
          .finally(() => (provincesLoading = null));
      }
      if (!catalogs.facilityName) {
        trace('Chưa có tên cơ sở, các phiếu ký trước khi có sẽ để trống tên cơ sở trên mẫu in');
        const current = catalogs;
        facilityCall.then((f) => {
          if (f && f.tenCskb && !current.facilityName) {
            current.facilityName = f.tenCskb;
            trace(`Đã có tên cơ sở: ${f.tenCskb}`);
          }
        });
      }
      return catalogs;
    });
  }

  const fold = (s) =>
    String(s ?? '')
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/[đĐ]/g, 'd')
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim();

  function matchArea(list, keys) {
    const ks = keys.map((k) => String(k ?? '').trim()).filter(Boolean);
    for (const k of ks) {
      const hit = list.find((a) => a.areaCode === k || String(a.id) === k);
      if (hit) return hit;
    }
    for (const k of ks) {
      const hit = list.find((a) => fold(a.displayName) === fold(k));
      if (hit) return hit;
    }
    return null;
  }

  // Form lưu mã tỉnh/xã; mẫu in cần tên. Đổi mã sang tên giống cách trang hiển thị.
  async function withAreaNames(info, cat) {
    if (!info || !cat.provinces.length) return info;
    const province = matchArea(cat.provinces, [info.provinceCode, info.province]);
    if (!province) return info;
    let wards = cat.wards.get(province.id);
    if (!wards && cat.commonRepo && cat.commonRepo.getWardsByProvinceId) {
      wards = await withTimeout(Promise.resolve(cat.commonRepo.getWardsByProvinceId(Number(province.id))), 15000, 'danh sách xã').catch(() => []);
      cat.wards.set(province.id, Array.isArray(wards) ? wards : []);
    }
    const ward = matchArea(wards || [], [info.wardCode, info.ward]);
    return {
      ...info,
      province: province.displayName,
      provinceCode: province.areaCode || info.provinceCode,
      ward: ward ? ward.displayName : info.ward,
      wardCode: (ward && ward.areaCode) || info.wardCode,
    };
  }

  // Liệt kê đường dẫn các trường giống CCCD trong bản ghi (giá trị che bớt) để chẩn đoán khi thiếu CCCD bác sĩ.
  function citizenFields(obj) {
    const found = [];
    const walk = (o, path, depth) => {
      if (!o || typeof o !== 'object' || depth > 4 || found.length > 20) return;
      for (const [k, v] of Object.entries(o)) {
        const p = path ? `${path}.${k}` : k;
        if (/citizen|cccd|id_?number|identity/i.test(k) && (typeof v === 'string' || typeof v === 'number')) {
          const s = String(v);
          found.push(`${p}=${s ? `${'*'.repeat(Math.max(0, s.length - 4))}${s.slice(-4)}` : '(trống)'}`);
        } else if (typeof v === 'object') walk(v, p, depth + 1);
      }
    };
    walk(obj, '', 0);
    return found.join(', ');
  }

  async function renderPdf({ recordId }) {
    const [{ repo }, kit, cat] = await Promise.all([getContainer(), getPdfKit(), getCatalogs()]);
    if (!kit.renderBlob && !(kit.docComponent && kit.pdfFn && kit.createElement)) {
      throw new IncompatibleError('Không tìm thấy bộ dựng PDF phiếu của trang.');
    }
    const record = await timed('Đọc chi tiết phiếu', () => withTimeout(repo.getHealthCheckupById(String(recordId), 'manual'), 30000, 'đọc chi tiết phiếu'));
    if (!record || !record.patient) throw new Error('Không đọc được chi tiết phiếu.');
    const form = pickForm(kit, record, cat.categoryMedicalOptions);
    const data = { ...form, administrativeInfo: await withAreaNames(form.administrativeInfo, cat) };
    if (!data.administrativeInfo.fullName || !data.administrativeInfo.dateOfBirth) {
      throw new Error('Phiếu thiếu họ tên hoặc ngày sinh, bỏ qua để tránh in sai.');
    }
    const props = {
      data,
      categoryMedicalOptions: cat.categoryMedicalOptions,
      priorityGroupOptions: cat.priorityGroupOptions,
      ethnicityOptions: kit.ethnicityOptions || [],
      paymentTypeOptions: kit.paymentTypeOptions || [],
      medicalFacilityName: cat.facilityName,
    };
    const blob = await timed('Dựng PDF bằng mẫu in của trang', () =>
      withTimeout(kit.renderBlob ? kit.renderBlob(props) : kit.pdfFn(kit.createElement(kit.docComponent, props)).toBlob(), 90000, 'dựng PDF'),
    );
    if (!blob || !blob.size) throw new Error('Tệp PDF tạo ra bị rỗng.');
    const conclusion = data.conclusion || {};
    const doctorCitizenId =
      conclusion.doctorCitizenId || (data.examinationInfo && data.examinationInfo.doctorCitizenId) || record.doctorCitizenId || '';
    if (!doctorCitizenId) trace(`Phiếu ${recordId} không ghi CCCD bác sĩ. Các trường dạng CCCD có trên phiếu: ${citizenFields(record) || '(không có)'}`);
    return {
      pdf: await blob.arrayBuffer(),
      summary: {
        fullName: data.administrativeInfo.fullName,
        conclusionDoctorName: conclusion.conclusionDoctorName || '',
        doctorCitizenId,
        healthClassification: conclusion.healthClassification || '',
        formType: data.administrativeInfo.typeForm || record.type || '',
        examinationDate: (data.examinationInfo && data.examinationInfo.examinationDate) || '',
      },
    };
  }

  // ---------------------------------------------------------------- lưu phiếu đã ký

  const isBlank = (v) => v === undefined || v === null || (typeof v === 'string' && (v.trim() === '' || /\bundefined\b/.test(v)));
  const isPlain = (v) => v === null || ['string', 'number', 'boolean'].includes(typeof v);

  // Hàm toPayload của cổng chỉ dựng lại các trường có trên form, nên có thể làm rơi
  // một số trường vốn có trên bản ghi gốc (mã bệnh nhân, mã tỉnh/xã cư trú, địa chỉ, mã GLN cơ sở...).
  // Điền lại từ bản ghi gốc những trường đơn trị đang trống. Trường thừa không sao vì
  // repository của cổng (toCreateDTO) chỉ chọn những trường nó cần.
  function fillFromRecord(target, source, label, filled) {
    if (!target || !source || typeof target !== 'object' || typeof source !== 'object') return;
    for (const [k, v] of Object.entries(source)) {
      if (!isPlain(v) || isBlank(v)) continue;
      if (isBlank(target[k])) {
        target[k] = v;
        filled.push(`${label}${k}`);
      }
    }
  }

  function payloadOverview(payload) {
    const p = payload.patient || {};
    const show = (v) => (isBlank(v) ? '(trống)' : String(v).length > 40 ? `${String(v).slice(0, 40)}…` : String(v));
    return [
      `type=${show(payload.type)}`,
      `facilityId=${show(payload.facilityId)}`,
      `facilityCodeGLN=${show(payload.facilityCodeGLN)}`,
      `examinationDate=${show(payload.examinationDate)}`,
      `patient.id=${show(p.id)}`,
      `dateOfBirth=${show(p.dateOfBirth)}`,
      `gender=${show(p.gender)}`,
      `province/ward=${show(p.residenceCityCode || p.provinceCode || p.city)}/${show(p.residenceWardCode || p.wardCode || p.ward)}`,
      `cks_issuer=${show(payload.cks_issuer)}`,
      `base64_ca=${payload.base64_ca ? payload.base64_ca.length : 0} ký tự`,
    ].join('; ');
  }

  // Phản hồi gốc của máy chủ (cổng thường thay thông báo bằng câu chung chung "Chưa thể xử lý...").
  function serverResponse(e) {
    if (!e) return '';
    // Lỗi của cổng là ApiException { code, statusCode, data }; lỗi axios thô có response.data.
    const body = e.response && e.response.data !== undefined ? e.response.data : e.name === 'ApiException' ? { code: e.code, statusCode: e.statusCode, data: e.data } : undefined;
    if (body === undefined) return '';
    let text;
    try {
      text = typeof body === 'string' ? body : JSON.stringify(body);
    } catch {
      text = String(body);
    }
    return text.replace(/\d{9,12}/g, (d) => `***${d.slice(-4)}`).slice(0, 1500);
  }

  // Làm giống thao tác ký hàng loạt của chính cổng:
  //   form = toForm(bản ghi) + tên/mã tỉnh xã đã chuẩn hóa theo danh mục
  //   payload = { ...toPayload(form), base64_ca, status, cks_signer, cks_issuer }
  // cks_issuer: "JTH-CA" cho PDF do máy chủ cổng ký; tên nhà cung cấp chứng thư cho PDF tự ký tại máy.
  async function saveSigned({ recordId, pdfBase64, status, issuer }) {
    if (!recordId || !pdfBase64) throw new Error('Thiếu mã phiếu hoặc tệp đã ký.');
    if (!['inprogress', 'completed'].includes(status)) throw new Error(`Trạng thái không hợp lệ: ${status}`);
    const [{ repo }, kit, cat] = await Promise.all([getContainer(), getPdfKit(), getCatalogs()]);
    const record = await withTimeout(repo.getHealthCheckupById(String(recordId), 'manual'), 30000, 'đọc chi tiết phiếu');
    if (!record || !record.patient) throw new Error('Không đọc được chi tiết phiếu.');
    const raw = pickForm(kit, record, cat.categoryMedicalOptions);
    const form = { ...raw, administrativeInfo: await withAreaNames(raw.administrativeInfo, cat) };
    if (!cat.provinces.length) trace('Chưa có danh mục tỉnh, mã tỉnh/xã gửi lên giữ nguyên như trên phiếu');
    const base = pickPayload(kit, form, cat.categoryMedicalOptions);
    const filled = [];
    const patient = { ...(base.patient || {}) };
    fillFromRecord(patient, record.patient, 'patient.', filled);
    const payload = { ...base, patient };
    fillFromRecord(payload, record, '', filled);
    const signer =
      (form.conclusion && form.conclusion.conclusionDoctorName) ||
      (form.examinationInfo && form.examinationInfo.doctorName) ||
      (record.patient && record.patient.fullName) ||
      '';
    Object.assign(payload, {
      base64_ca: String(pdfBase64).replace(/^data:[^,]*,/, ''),
      status,
      cks_signer: signer,
      cks_issuer: typeof issuer === 'string' && issuer.trim() ? issuer.trim().slice(0, 80) : CKS_ISSUER,
    });
    if (filled.length) trace(`Bổ sung từ bản ghi gốc: ${filled.join(', ')}`);
    trace(`Dữ liệu gửi lên: ${payloadOverview(payload)}`);
    await timed('Gửi phiếu đã ký lên cổng', () => withTimeout(repo.updateHealthCheckup(String(recordId), payload, 'manual'), 60000, 'lưu phiếu'));
    return { saved: true, signer };
  }

  // ---------------------------------------------------------------- ký USB Token qua máy chủ của cổng
  //
  // Cổng ký USB Token theo 3 bước, phần PDF do máy chủ làm:
  //   prepare  (PDF, ô ký, ảnh chữ ký, chứng thư, CCCD, mã phiếu) -> mã phiên + hash cần ký
  //   [token ký hash]
  //   finalize (mã phiên, chữ ký) -> mã tệp; tải tệp về là PDF đã ký.
  // Máy chủ chỉ nhận lưu PDF có phiên ký do nó tạo, nên extension đi đúng luồng này;
  // host của extension thay cho phần mềm TokenService của cổng ở bước ký hash.

  function tokenSignRepo(container) {
    const repo = resolveService(container, 'TokenSignRepository');
    if (!repo || typeof repo.prepare !== 'function' || typeof repo.finalize !== 'function' || typeof repo.download !== 'function') {
      throw new IncompatibleError('Không tìm thấy chức năng ký USB Token của trang (TokenSignRepository).');
    }
    return repo;
  }

  function accountCitizenId(container) {
    try {
      const tm = resolveService(container, 'TokenManagerService');
      const p = tm && typeof tm.getProfile === 'function' ? tm.getProfile() : null;
      return (p && p.citizenId) || '';
    } catch {
      return '';
    }
  }

  async function tokenSignPrepare({ documentId, pdfBase64, box, signatureImageBase64, certificateBase64, idNumber }) {
    if (!documentId || !pdfBase64 || !box || !certificateBase64) throw new Error('Thiếu dữ liệu chuẩn bị ký.');
    const { container } = await getContainer();
    const repo = tokenSignRepo(container);
    const cccd = idNumber || accountCitizenId(container);
    if (!cccd) throw new Error('Không có CCCD người ký (chứng thư không ghi CCCD và tài khoản cũng không có).');
    const bytes = Uint8Array.from(atob(pdfBase64), (c) => c.charCodeAt(0));
    const r = await timed('Máy chủ chuẩn bị chữ ký', () =>
      withTimeout(
        repo.prepare({
          pdfBlob: new Blob([bytes], { type: 'application/pdf' }),
          fileName: 'phieu-kham-suc-khoe.pdf',
          signatureImageBase64: signatureImageBase64 || undefined,
          box: {
            page: box.page,
            x: Math.round(box.x),
            yFromTop: Math.round(box.yFromTop),
            width: Math.round(box.width),
            height: Math.round(box.height),
          },
          certificateBase64,
          idNumber: cccd,
          documentId: String(documentId),
          sourceType: 'CHECKUP',
        }),
        60000,
        'chuẩn bị chữ ký',
      ),
    );
    if (!r || !r.sessionId || !r.hashBase64) throw new Error('Máy chủ không trả về dữ liệu cần ký.');
    if (r.signer) trace(`Máy chủ nhận người ký: ${r.signer.commonName || ''}${r.signer.warnings && r.signer.warnings.length ? ` (cảnh báo: ${r.signer.warnings.join('; ')})` : ''}`);
    return { sessionId: r.sessionId, hashBase64: r.hashBase64, hashAlgo: r.hashAlgo || 'SHA256' };
  }

  async function tokenSignFinalize({ sessionId, signatureBase64 }) {
    if (!sessionId || !signatureBase64) throw new Error('Thiếu mã phiên hoặc chữ ký.');
    const { container } = await getContainer();
    const repo = tokenSignRepo(container);
    const fin = await timed('Máy chủ hoàn tất chữ ký', () => withTimeout(repo.finalize({ sessionId, signatureBase64 }), 60000, 'hoàn tất chữ ký'));
    const fileId = fin && fin.fileId;
    if (!fileId) throw new Error('Máy chủ không trả về mã tệp đã ký.');
    const blob = await timed('Tải PDF đã ký từ máy chủ', () => withTimeout(repo.download(fileId), 120000, 'tải PDF đã ký'));
    if (!blob || !blob.size) throw new Error('Tệp đã ký tải về bị rỗng.');
    return { pdf: await blob.arrayBuffer() };
  }

  // ---------------------------------------------------------------- đăng nhập & chẩn đoán

  async function profile() {
    const { container } = await getContainer();
    const auth = resolveService(container, 'AuthService');
    if (!auth || typeof auth.getProfile !== 'function') throw new IncompatibleError('Không tìm thấy AuthService của trang.');
    try {
      const p = await withTimeout(auth.getProfile(), 15000, 'đọc thông tin đăng nhập');
      return { loggedIn: true, user: { fullName: p.fullName || '', username: p.username || '', role: p.role || '' } };
    } catch (e) {
      return { loggedIn: false, reason: describeError(e) };
    }
  }

  async function diagnose() {
    pdfKitFailedAt = 0; // chẩn đoán luôn dò lại
    const report = { version: VERSION, url: location.pathname, mainEntry: mainEntryUrl() };
    try {
      const { container } = await getContainer();
      report.repository = true;
      report.authService = !!resolveService(container, 'AuthService');
      report.facilityRepository = !!resolveService(container, 'FacilityRepository');
      report.tokenSignRepository = !!resolveService(container, 'TokenSignRepository');
      report.commonRepository = !!resolveService(container, 'CommonRepository');
    } catch (e) {
      report.repository = describeError(e);
    }
    try {
      const kit = await getPdfKit();
      Object.assign(report, {
        renderHealthCheckupPdfBlob: !!kit.renderBlob,
        pdfDocumentComponent: !!kit.docComponent,
        reactPdf: !!kit.pdfFn,
        reactCreateElement: !!kit.createElement,
        toFormCandidates: kit.formCandidates.map((c) => `${c.where} (${c.length} ký tự${c.keyed ? ', tạo object form' : ''})`),
        toFormInUse: kit.formFn ? kit.formFn.where : null,
        toPayloadInUse: kit.payloadFn ? kit.payloadFn.where : null,
        ethnicityOptions: kit.ethnicityOptions ? kit.ethnicityOptions.length : 0,
        paymentTypeOptions: kit.paymentTypeOptions ? kit.paymentTypeOptions.length : 0,
        loadedAppChunks: kit.loadedAppChunks,
        allChunks: kit.chunkNames,
      });
    } catch (e) {
      report.pdfKit = describeError(e);
    }
    try {
      const cat = await getCatalogs();
      Object.assign(report, {
        categoryMedicalOptions: cat.categoryMedicalOptions.length,
        priorityGroupOptions: cat.priorityGroupOptions.length,
        provinces: cat.provinces.length,
        facilityName: cat.facilityName,
      });
    } catch (e) {
      report.catalogs = describeError(e);
    }
    return report;
  }

  function describeError(e) {
    if (!e) return 'Lỗi không xác định';
    const status = (e.response && e.response.status) || e.statusCode || (typeof e.status === 'number' ? e.status : 0);
    const body = e.response && e.response.data;
    const msg = (body && body.header && body.header.res_msg) || (body && body.message) || e.message || String(e);
    return status ? `[HTTP ${status}] ${msg}` : msg;
  }

  // ---------------------------------------------------------------- kênh với content script

  const handlers = { ping: async () => ({ version: VERSION }), diagnose, profile, renderPdf, saveSigned, tokenSignPrepare, tokenSignFinalize };

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== location.origin) return;
    if (!event.data || event.data.type !== HANDSHAKE || !event.ports[0]) return;
    const port = event.ports[0];
    activePort = port;
    port.onmessage = async (msg) => {
      const { id, cmd, args } = msg.data || {};
      const handler = handlers[cmd];
      try {
        if (!handler) throw new Error(`Lệnh không hỗ trợ: ${cmd}`);
        const result = await handler(args || {});
        const transfer = result && result.pdf instanceof ArrayBuffer ? [result.pdf] : [];
        port.postMessage({ id, ok: true, result }, transfer);
      } catch (e) {
        const resp = serverResponse(e);
        if (resp) trace(`[${cmd}] Máy chủ trả về: ${resp}`);
        port.postMessage({ id, ok: false, error: describeError(e), code: e.code || '' });
      }
    };
    port.postMessage({ ready: true, version: VERSION });
  });
})();
