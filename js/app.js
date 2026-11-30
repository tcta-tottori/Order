/* Order View (発注ビューア) — app.js */
(function () {
  'use strict';

  const APP_VERSION = '1.15.0';
  const APP_DATE = '2026-11-30';
  const START_SHEET = '直近';
  const ALWAYS_RE = /在庫警告/;   // 位置にかかわらず表示対象にするシート
  const BOUNDARY_SHEET = '所要(調整)'; // sheets to the right of this are targets
  const LS_KEY = 'orderviewer:v2';
  const DB_NAME = 'orderviewer';
  const DB_STORE = 'files';

  // ---------------------------------------------------------------- Android アプリ版
  // APK に組み込んで動かしているときだけ window.AndroidApp が生える。
  // Web ブラウザで開いたときは null のままで、以降の分岐はすべて従来どおりになる。
  const NATIVE = (window.AndroidApp && typeof window.AndroidApp.appVersion === 'function')
    ? window.AndroidApp : null;
  const RELEASE_PAGE = 'https://github.com/tcta-tottori/Order/releases/latest';
  const RELEASE_API = 'https://api.github.com/repos/tcta-tottori/Order/releases/latest';

  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  };
  const svgUse = (id) => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); const u = document.createElementNS('http://www.w3.org/2000/svg', 'use'); u.setAttribute('href', '#' + id); s.appendChild(u); return s; };

  // ---------------------------------------------------------------- state
  const defaults = {
    hideEmptyRows: true, hideEmptyCols: true, showHeaders: false, showFills: true,
    allSheets: false, autoOpen: true, fontScale: 1, ltFilter: true, orient: 'auto', blink: true,
  };
  const state = {
    opts: Object.assign({}, defaults),
    book: null,
    fileMeta: null,
    sheetIdx: -1,
    view: 'grid',
    query: '',
    views: {},    // sheetName -> view
    colVis: {},   // sheetName -> [header texts shown] (attribute columns), null = default
    zooms: {},    // sheetName -> zoom
    daySel: {},   // sheetName -> selected date serial
    lastSheet: null,
    prepared: new Map(), // sheetIndex -> model
    panes: [{ idx: -1, view: 'grid' }, { idx: -1, view: 'grid' }],
    active: 0,
    split: false,
    splitRatio: 0.5,
    splitNames: [null, null],
    warnFilter: {},  // sheetName -> '' | 'any' | 'none' | '△' | '▲'
    colFilters: {}, // sheetName -> { col: { values: [..]|null, nonEmpty: bool, min: n|null, max: n|null, grp: 'order'|'demand'|null } }
    stockUi: {},    // sheetName -> { sort, f: { kubun: [..] }, unchecked, still, panel } (在庫ビュー)
    checks: {},     // fileName -> { sheetName -> { 品番: 確認した時刻 } }（v1.7 まで）
    counts: {},     // fileName -> { sheetName -> { 品番: { n 実棚, b 綴り, p 端数, u 1綴りの個数, at } } }
    editsByFile: {}, // fileName -> { sheetName -> { "r,c": { v, orig, at } } }
    edits: {},       // edits of the open file (alias into editsByFile)
    editVer: 0,
    drawerOpen: false,
  };
  const pane = () => state.panes[state.active];
  Object.defineProperty(state, 'sheetIdx', { get: () => pane().idx, set: (v) => { pane().idx = v; } });
  Object.defineProperty(state, 'view', { get: () => pane().view, set: (v) => { pane().view = v; } });

  function loadPrefs() {
    try {
      const raw = localStorage.getItem(LS_KEY);
      if (raw) {
        const p = JSON.parse(raw);
        Object.assign(state.opts, p.opts || {});
        state.views = p.views || {};
        state.colVis = p.colVis || {};
        state.lastSheet = p.lastSheet || null;
        state.split = !!p.split;
        state.splitRatio = p.splitRatio || 0.5;
        state.splitNames = p.splitNames || [null, null];
        state.colFilters = p.colFilters || {};
        state.warnFilter = p.warnFilter || {};
        state.stockUi = p.stockUi || {};
        state.checks = p.checks || {};
        state.counts = p.counts || {};
        state.lotSizes = p.lotSizes || {};
        state.editsByFile = p.editsByFile || {};
      }
    } catch (e) { /* ignore */ }
  }
  function savePrefs() {
    try {
      const names = state.panes.map((pn) => { const m = state.prepared.get(pn.idx); return m ? m.sheet.name : null; });
      localStorage.setItem(LS_KEY, JSON.stringify({ opts: state.opts, views: state.views, colVis: state.colVis, lastSheet: state.lastSheet, split: state.split, splitRatio: state.splitRatio, splitNames: names, colFilters: state.colFilters, warnFilter: state.warnFilter, stockUi: state.stockUi, checks: state.checks, counts: state.counts, lotSizes: state.lotSizes || {}, editsByFile: state.editsByFile }));
    } catch (e) { /* ignore */ }
  }

  // ---------------------------------------------------------------- IndexedDB
  function openDb() {
    return new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) return reject(new Error('no idb'));
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(DB_STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  async function idbPut(key, value) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(DB_STORE, 'readwrite');
      tx.objectStore(DB_STORE).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
  async function idbGet(key) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(DB_STORE, 'readonly');
      const rq = tx.objectStore(DB_STORE).get(key);
      rq.onsuccess = () => resolve(rq.result || null);
      rq.onerror = () => reject(rq.error);
    });
  }
  async function idbDel(key) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(DB_STORE, 'readwrite');
      tx.objectStore(DB_STORE).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  // ---------------------------------------------------------------- UI helpers
  let toastTimer = null;
  function toast(msg, isErr) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.toggle('err', !!isErr);
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), isErr ? 4200 : 2200);
  }
  function overlay(show, msg, pct, sub) {
    const o = $('overlay');
    o.hidden = !show;
    if (msg !== undefined) $('overlayMsg').textContent = msg;
    if (pct !== undefined) {
      $('overlayBar').style.width = pct + '%';
      $('overlayPct').textContent = Math.round(pct) + '%';
    }
    const sb = $('overlaySub');
    if (sb) { sb.hidden = !sub; sb.textContent = sub || ''; }
  }
  const tick = () => new Promise((r) => setTimeout(r, 0));
  function fmtDateTime(ts) {
    const d = new Date(ts);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }
  function fmtBytes(n) {
    if (n < 1024 * 1024) return Math.round(n / 1024) + ' KB';
    return (n / 1024 / 1024).toFixed(1) + ' MB';
  }
  function luminance(hex) {
    const h = hex.replace('#', '');
    const r = parseInt(h.slice(0, 2), 16) / 255, g = parseInt(h.slice(2, 4), 16) / 255, b = parseInt(h.slice(4, 6), 16) / 255;
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  function isWhiteish(hex) { return !hex || /^#F{6}$/i.test(hex) || luminance(hex) > 0.985; }
  function todaySerial() {
    const d = new Date();
    return Math.round(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000) + 25569;
  }

  // ---------------------------------------------------------------- target sheets
  function isTarget(idx, names) {
    if (ALWAYS_RE.test(names[idx] || '')) return true;
    const iStart = names.indexOf(START_SHEET);
    const iEnd = names.indexOf(BOUNDARY_SHEET);
    if (idx === iStart) return true;
    if (iEnd >= 0) return idx > iEnd;
    if (iStart >= 0) return idx >= iStart;
    return true;
  }
  function targetSheets() {
    const names = state.book.allSheetNames;
    return state.book.sheets.filter((s) => s.state === 'visible' && isTarget(s.index, names));
  }
  function otherSheets() {
    const names = state.book.allSheetNames;
    return state.book.sheets.filter((s) => s.state === 'visible' && !isTarget(s.index, names));
  }

  // ---------------------------------------------------------------- cell model
  function makeModel(sheet, styles) {
    const m = {
      sheet, styles,
      styleCache: new Map(),
      hiddenCol: (c) => !!(sheet.cols[c] && sheet.cols[c].hidden),
      hiddenRow: (r) => !!(sheet.rows[r] && sheet.rows[r].hidden),
    };
    m.styleOf = (cell) => {
      const sid = cell ? cell.s : 0;
      let st = m.styleCache.get(sid);
      if (st) return st;
      const xf = styles.xfs[sid] || styles.xfs[0] || { numFmtId: 0, fontId: 0, fillId: 0 };
      const font = styles.fonts[xf.fontId] || { size: 11 };
      st = {
        code: styles.numFmts[xf.numFmtId] || 'General',
        font,
        fill: styles.fills[xf.fillId] || null,
        h: xf.h || null, v: xf.v || null, wrap: !!xf.wrap, rot: xf.rot || 0,
      };
      if (st.fill && isWhiteish(st.fill)) st.fill = null;
      m.styleCache.set(sid, st);
      return st;
    };
    m.cell = (r, c) => { const row = sheet.cells[r]; return row ? row[c] : undefined; };
    m.info = (cell) => {
      if (!cell) return { text: '', isDate: false, isNumber: false };
      if (cell._f === undefined) cell._f = NumFmt.formatCell(cell, m.styleOf(cell).code);
      return cell._f;
    };
    m.text = (cell) => m.info(cell).text;
    m.has = (r, c) => { const cl = m.cell(r, c); return !!(cl && cl.v !== null && cl.v !== undefined); };
    m.isDateCell = (cell) => !!cell && ((cell.t === 'n' && m.info(cell).isDate) || cell.t === 'd');
    m.serialOf = (cell) => {
      if (!cell) return null;
      if (cell.t === 'n' && m.info(cell).isDate) return cell.v;
      if (cell.t === 'd') { const d = new Date(cell.v); return Number.isNaN(d.getTime()) ? null : d.getTime() / 86400000 + 25569; }
      return null;
    };
    m.mergeAnchor = new Map();
    m.covered = new Set();
    for (const mg of sheet.merges) {
      m.mergeAnchor.set(mg.r1 + ',' + mg.c1, mg);
      for (let r = mg.r1; r <= mg.r2; r++) for (let c = mg.c1; c <= mg.c2; c++) if (r !== mg.r1 || c !== mg.c1) m.covered.add(r + ',' + c);
    }
    m.rowHasValue = [];
    m.colHasValue = [];
    for (let r = 1; r <= sheet.maxRow; r++) {
      const row = sheet.cells[r];
      let any = false;
      if (row) for (let c = 1; c < row.length; c++) { const cl = row[c]; if (cl && cl.v !== null && cl.v !== undefined) { any = true; m.colHasValue[c] = true; } }
      m.rowHasValue[r] = any;
    }
    return m;
  }

  function visibleRows(m, hideEmpty) {
    const rows = [];
    for (let r = 1; r <= m.sheet.maxRow; r++) {
      if (m.hiddenRow(r)) continue;
      if (hideEmpty && !m.rowHasValue[r]) continue;
      rows.push(r);
    }
    return rows;
  }

  // ---------------------------------------------------------------- detection
  function detectHeader(m) {
    const s = m.sheet;
    const scoreRow = (r) => {
      let n = 0, str = 0;
      const row = s.cells[r];
      if (!row) return { n, str };
      for (let c = 1; c < row.length; c++) {
        const cl = row[c];
        if (!cl || cl.v === null || cl.v === undefined) continue;
        n++;
        if (cl.t === 's') str++;
      }
      return { n, str };
    };
    // a row containing 品番 + 当日 is the header of the requirement sheets
    for (let r = 1; r <= Math.min(12, s.maxRow); r++) {
      const row = s.cells[r];
      if (!row) continue;
      let hinban = false, tojitsu = false;
      for (let c = 1; c < row.length; c++) { const cl = row[c]; if (cl && cl.t === 's') { if (cl.v === '品番') hinban = true; if (cl.v === '当日') tojitsu = true; } }
      if (hinban && tojitsu) return r;
    }
    if (s.freeze.y > 0 && s.freeze.y <= 30) {
      const sc = scoreRow(s.freeze.y);
      if (sc.n >= 2 && sc.str >= 2) return s.freeze.y;
    }
    for (let r = 1; r <= Math.min(15, s.maxRow); r++) {
      const sc = scoreRow(r);
      if (sc.n >= 2 && sc.str / sc.n >= 0.6 && r < s.maxRow) return r;
    }
    return 0;
  }

  function detectSchedule(m) {
    const s = m.sheet;
    const blocks = [];
    let headerRow = 0;
    for (let r = 1; r <= Math.min(8, s.maxRow) && !blocks.length; r++) {
      const row = s.cells[r];
      if (!row) continue;
      for (let c = 1; c < row.length; c++) {
        const cl = row[c];
        if (!cl || cl.t !== 's' || String(cl.v).indexOf('出荷日') < 0) continue;
        for (let k = c - 1; k >= 1; k--) {
          const dc = row[k];
          if (dc && dc.t === 's' && String(dc.v).indexOf('出荷日') >= 0) break;
          const serial = m.serialOf(dc);
          if (serial !== null) {
            let hiddenAll = true;
            for (let x = k; x <= c; x++) if (!m.hiddenCol(x)) { hiddenAll = false; break; }
            blocks.push({ c1: k, c2: c, serial, hidden: hiddenAll, row: r });
            break;
          }
        }
      }
      if (blocks.length) headerRow = r;
    }
    if (blocks.length < 2) return null;
    let gc = 1;
    while (gc <= s.maxCol && m.hiddenCol(gc)) gc++;
    const groups = [];
    for (let r = headerRow + 1; r <= s.maxRow; r++) {
      const cl = m.cell(r, gc);
      if (cl && cl.t === 's' && !m.hiddenRow(r)) groups.push({ name: String(cl.v), r1: r, r2: s.maxRow });
    }
    for (let i = 0; i < groups.length - 1; i++) groups[i].r2 = groups[i + 1].r1 - 1;
    if (!groups.length) groups.push({ name: s.name, r1: headerRow + 1, r2: s.maxRow });
    return { blocks: blocks.filter((b) => !b.hidden), allBlocks: blocks, groups, headerRow, groupCol: gc };
  }

  /** Column configuration for the table view of requirement-style sheets (品番 … 当日 … dates). */
  function detectGridConfig(m) {
    const hr = m.headerRow;
    if (!hr) return null;
    const s = m.sheet;
    let dayCol = 0;
    const heads = [];
    for (let c = 1; c <= s.maxCol; c++) {
      const cl = m.cell(hr, c);
      const text = m.text(cl);
      if (cl && cl.t === 's' && cl.v === '当日' && !dayCol) dayCol = c;
      heads.push({ c, text, isDate: m.isDateCell(cl), serial: m.serialOf(cl) });
    }
    if (!dayCol) {
      const firstDate = heads.find((h) => h.isDate);
      if (!firstDate) return null;
      dayCol = firstDate.c;
    }
    const attr = heads.filter((h) => h.c < dayCol && h.text && !m.hiddenCol(h.c));
    if (!attr.length) return null;
    const keyCols = attr.filter((h) => /品番/.test(h.text)).slice(0, 1).concat(attr.filter((h) => /品名/.test(h.text)).slice(0, 1)).map((h) => h.c);
    if (!keyCols.length) keyCols.push(attr[0].c);
    const kubun = attr.find((h) => h.text === '区分');
    const defaultShown = new Set(keyCols);
    if (kubun) defaultShown.add(kubun.c);
    const ltHead = heads.find((h) => /発注\s*L\s*\/?\s*T/i.test(h.text)) || heads.find((h) => /L\s*\/?\s*T/i.test(h.text));
    // 警告列: 見出しに「警告」があるか、値が △ ▲ などの記号だけの列
    let warnCol = (attr.find((h) => /警告/.test(h.text)) || {}).c || 0;
    if (!warnCol) {
      for (const h of attr) {
        let n = 0, mark = 0, bad = 0;
        for (let r = hr + 1; r <= Math.min(hr + 300, s.maxRow); r++) {
          const t = m.text(m.cell(r, h.c));
          if (!t) continue;
          n++;
          if (/^[△▲]$/.test(t)) mark++;
          else if (!/^[○●◎×✕－—\-]$/.test(t)) bad++;
        }
        if (n && mark > 0 && bad === 0) { warnCol = h.c; break; }
      }
    }
    return { dayCol, attr, keyCols, kubunCol: kubun ? kubun.c : 0, defaultShown, heads, ltCol: ltHead ? ltHead.c : 0, warnCol };
  }

  async function getModel(sheetIndex, onProgress) {
    let m = state.prepared.get(sheetIndex);
    if (m) return m;
    const sheet = await state.book.loadSheet(sheetIndex, onProgress);
    if (!sheet) return null;
    if (onProgress) { onProgress('表示の準備をしています', 88); await tick(); }
    m = makeModel(sheet, state.book.styles);
    m.headerRow = detectHeader(m);
    m.tana = detectTana(m);
    m.schedule = m.tana ? null : detectSchedule(m);
    m.stock = m.schedule || m.tana ? null : detectStock(m);
    m.gridConfig = m.schedule || m.stock || m.tana ? null : detectGridConfig(m);
    state.prepared.set(sheetIndex, m);
    return m;
  }

  // ---------------------------------------------------------------- file loading
  async function openBuffer(buffer, meta, fromCache) {
    overlay(true, 'ファイルを展開中…', 3);
    try {
      const book = await XlsxLite.openWorkbook(buffer, (msg, pct) => overlay(true, msg, Math.min(pct, 40)));
      state.book = book;
      state.prepared.clear();
      state.fileMeta = meta;
      state.edits = state.editsByFile[meta.name] || {};
      state.editsByFile[meta.name] = state.edits;
      state.editVer++;
      const targets = targetSheets();
      if (!targets.length) throw new Error('表示対象のシート（直近・所要(調整)より右）が見つかりませんでした。');
      if (!fromCache) {
        // 保存は表示と並行して進める（大きいファイルで最初の表示を待たせない）
        idbPut('last', Object.assign({ buffer }, meta)).catch((e) => console.warn('cache failed', e));
      }
      const first = (state.lastSheet && book.sheets.find((t) => t.name === state.lastSheet && t.state === 'visible' && (isTarget(t.index, book.allSheetNames) || state.opts.allSheets))) || targets[0];
      showViewer();
      state.active = 0;
      state.panes[1].idx = -1;
      await selectSheet(first.index, true);
      if (state.split) {
        const other = state.splitNames[1] && book.sheets.find((t) => t.name === state.splitNames[1] && t.state === 'visible');
        const idx1 = other ? other.index : (targets.find((t) => t.index !== first.index) || {}).index;
        if (idx1 !== undefined) { overlay(true, 'もう一方のシートを読み込み中…', 85); await tick(); await selectSheet(idx1, true, 1); }
        else state.split = false;
        render();
      }
    } catch (err) {
      console.error(err);
      toast('読み込みに失敗しました: ' + (err && err.message ? err.message : err), true);
      if (!state.book) showHome();
    } finally {
      overlay(false);
    }
  }

  async function openFile(file) {
    if (!file) return;
    if (/\.xls$/i.test(file.name)) { toast('旧形式 (.xls) は対応していません。.xlsx / .xlsm で保存してください。', true); return; }
    // 選ぶ側では種類を絞らないので、開けない拡張子はここで理由を出して止める
    const ext = (file.name.match(/\.([a-z0-9]+)$/i) || ['', ''])[1].toLowerCase();
    if (ext && !['xlsx', 'xlsm', 'xltx', 'xltm'].includes(ext)) {
      toast(`「${file.name}」は開けません。.xlsx / .xlsm のファイルを選んでください`, true);
      return;
    }
    overlay(true, 'ファイルを読み込み中…', 1);
    let buffer;
    try {
      buffer = await readFileBytes(file);
    } catch (err) {
      console.error(err);
      overlay(false);
      toast('ファイルを読めませんでした。Google ドライブのファイルは、端末にダウンロードしてから選ぶと確実です', true);
      return;
    }
    await openBuffer(buffer, { name: file.name, size: file.size, lastModified: file.lastModified, savedAt: Date.now() }, false);
  }

  /**
   * 選んだファイルを最後まで読み切る。クラウド上のファイルは途中で途切れることがあるので、
   * 読み方を変えて最大 3 回まで試し、大きさが合っているかも確かめる。
   */
  async function readFileBytes(file) {
    // FileReader で読み、進み具合を出す。受信が STALL_MS 止まったら打ち切って読み直す
    // （クラウド上のファイルはエラーにならず待ち続けることがあるため）。
    const STALL_MS = 15000;
    const viaReader = () => new Promise((resolve, reject) => {
      const fr = new FileReader();
      let last = Date.now();
      const dog = setInterval(() => {
        if (Date.now() - last > STALL_MS) { clearInterval(dog); try { fr.abort(); } catch (e) { /* ignore */ } reject(new Error('受信が止まりました')); }
      }, 1000);
      fr.onprogress = (e) => {
        last = Date.now();
        const total = e.lengthComputable ? e.total : file.size;
        if (total) overlay(true, 'ファイルを読み込み中…', Math.min(3, 1 + (2 * e.loaded) / total), `${fmtBytes(e.loaded)} / ${fmtBytes(total)}`);
      };
      fr.onload = () => { clearInterval(dog); resolve(fr.result); };
      fr.onerror = () => { clearInterval(dog); reject(fr.error || new Error('read error')); };
      fr.onabort = () => { clearInterval(dog); reject(new Error('受信が止まりました')); };
      fr.readAsArrayBuffer(file);
    });
    // 1 回目は速い arrayBuffer。時間内に終わらなければ、進み具合を見張れる FileReader に切り替える。
    const viaBuffer = () => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('受信が止まりました')), STALL_MS);
      file.arrayBuffer().then((b) => { clearTimeout(timer); resolve(b); }, (e) => { clearTimeout(timer); reject(e); });
    });
    const ways = [viaBuffer, viaReader, viaReader];
    let lastErr = null;
    let best = null; // 大きさが申告と違っても、いちばん多く読めたものは最後の手段として残す
    for (let i = 0; i < ways.length; i++) {
      try {
        const buf = await ways[i]();
        if (!buf || !buf.byteLength) throw new Error('空のファイルです');
        if (!best || buf.byteLength > best.byteLength) best = buf;
        if (file.size && buf.byteLength !== file.size) throw new Error(`途中までしか読めませんでした (${buf.byteLength}/${file.size})`);
        return buf;
      } catch (e) {
        lastErr = e;
        console.warn('read attempt failed', i + 1, e);
        if (i < ways.length - 1) { overlay(true, `ファイルを読み直しています（${i + 2}回目）…`, 1); await new Promise((r) => setTimeout(r, 500 * (i + 1))); }
      }
    }
    if (best) return best; // 中身が壊れていれば展開時に分かりやすく知らせる
    throw lastErr;
  }

  async function openRecent() {
    try {
      const rec = await idbGet('last');
      if (!rec) { toast('保存されたファイルがありません'); return false; }
      await openBuffer(rec.buffer, { name: rec.name, size: rec.size, lastModified: rec.lastModified, savedAt: rec.savedAt }, true);
      return true;
    } catch (e) {
      toast('保存ファイルを開けませんでした', true);
      return false;
    }
  }

  async function refreshRecentButton() {
    const btn = $('recentBtn');
    try {
      const rec = await idbGet('last');
      if (!rec) { btn.hidden = true; return null; }
      $('recentName').textContent = rec.name;
      $('recentInfo').textContent = `前回開いたファイル · ${fmtBytes(rec.size)} · ${fmtDateTime(rec.savedAt)} 保存`;
      btn.hidden = false;
      return rec;
    } catch (e) { btn.hidden = true; return null; }
  }

  // ---------------------------------------------------------------- screens
  function showHome() {
    $('home').hidden = false;
    $('viewer').hidden = true;
    $('fab').hidden = true;
    $('ttlSheet').textContent = 'Order View';
    $('hdrStatus').innerHTML = '';
    $('count').textContent = '';
    hideCellInfo();
    refreshRecentButton();
  }
  function showViewer() {
    $('home').hidden = true;
    $('viewer').hidden = false;
    $('fab').hidden = false;
  }

  // ---------------------------------------------------------------- drawer
  function openDrawer() {
    renderDrawer();
    document.documentElement.style.setProperty('--bar-h', document.querySelector('.appbar').offsetHeight + 'px');
    state.drawerOpen = true;
    $('btnMenu').classList.add('open');
    $('fab').classList.add('hide');
    $('drawerBg').hidden = false; $('drawer').hidden = false;
    requestAnimationFrame(() => { $('drawerBg').classList.add('show'); $('drawer').classList.add('show'); });
  }
  function closeDrawer() {
    state.drawerOpen = false;
    $('btnMenu').classList.remove('open');
    $('fab').classList.remove('hide');
    $('drawerBg').classList.remove('show'); $('drawer').classList.remove('show');
    setTimeout(() => { $('drawerBg').hidden = true; $('drawer').hidden = true; }, 240);
  }
  function renderDrawer() {
    $('drawerFile').textContent = state.fileMeta ? state.fileMeta.name : '';
    $('drawerVer').textContent = 'Ver ' + APP_VERSION + (NATIVE ? '（アプリ版）' : '');
    const nEd = editCount();
    const cn = $('drawerChangesN');
    cn.textContent = `${nEd}件`;
    cn.className = nEd ? 'chg' : 'n0';
    $('drawerChanges').classList.toggle('on', $('home').hidden && pane().idx === CHANGES_IDX);
    const list = $('drawerSheets');
    list.innerHTML = '';
    if (!state.book) { list.appendChild(el('div', 'drawer-empty', 'ファイルを読み込むとシートが表示されます')); return; }
    if (state.split && $('home').hidden) list.appendChild(el('div', 'drawer-empty', `タップしたシートを「${state.active === 0 ? '上' : '下'}」のペインに表示します`));
    const addItem = (s, other) => {
      const b = el('button', 'drawer-item' + (other ? ' other' : '') + (s.index === state.sheetIdx && $('home').hidden ? ' on' : ''));
      const dot = el('i', 'sdot');
      const model = state.prepared.get(s.index);
      if (model && model.sheet.tabColor) dot.style.background = model.sheet.tabColor;
      b.appendChild(dot);
      b.appendChild(el('span', null, s.name));
      if (state.split) {
        const where = state.panes.map((pn, i) => (pn.idx === s.index ? (i === 0 ? '上' : '下') : '')).filter(Boolean).join('・');
        if (where) b.appendChild(el('small', null, where));
      } else if (model) b.appendChild(el('small', null, model.schedule ? '日別' : `${model.sheet.maxRow}行`));
      b.addEventListener('click', async () => { closeDrawer(); showViewer(); await selectSheet(s.index); });
      list.appendChild(b);
    };
    for (const s of targetSheets()) addItem(s, false);
    if (state.opts.allSheets) {
      const others = otherSheets();
      if (others.length) {
        list.appendChild(el('div', 'drawer-sec', 'その他のシート'));
        for (const s of others) addItem(s, true);
      }
    }
  }

  // ---------------------------------------------------------------- sheet selection
  async function selectSheet(idx, initial, paneNo) {
    if (paneNo === undefined) paneNo = state.active;
    let m = state.prepared.get(idx);
    let loading = false;
    if (!m) {
      const name = (state.book.sheets[idx] || {}).name || '';
      loading = true;
      overlay(true, `シート「${name}」を読み込み中`, 5, '準備しています');
      await tick();
      try {
        m = await getModel(idx, (msg, pct) => overlay(true, `シート「${name}」を読み込み中`, pct, msg));
      } catch (err) {
        overlay(false);
        console.error(err);
        toast('シートを読み込めませんでした: ' + (err && err.message ? err.message : err), true);
        return;
      }
      if (!m) { overlay(false); toast('シートを読み込めませんでした', true); return; }
    }
    const pn = state.panes[paneNo];
    pn.idx = idx;
    if (paneNo === 0) state.lastSheet = m.sheet.name;
    const available = availableViews(m);
    let v = state.views[m.sheet.name];
    if (!available.includes(v)) v = defaultView(m, available);
    pn.view = v;
    savePrefs();
    state.query = '';
    $('searchInput').value = '';
    $('searchBox').classList.remove('has');
    $('fabDot').hidden = true;
    if (loading) { overlay(true, `シート「${m.sheet.name}」を読み込み中`, 96, '画面に表示しています'); await tick(); }
    render();
    if (loading) { overlay(true, undefined, 100); if (!initial) overlay(false); }
  }

  function availableViews(m) {
    const v = [];
    if (m.schedule) { v.push('daily', 'grid', 'raw'); return v; }
    if (m.tana) v.push('tana');
    if (m.stock) v.push('stock');
    if (m.headerRow > 0 && m.sheet.maxRow > m.headerRow) v.push('cards');
    v.push('grid');
    return v;
  }
  function defaultView(m, available) {
    if (available.includes('daily')) return 'daily';
    if (available.includes('tana')) return 'tana';
    if (available.includes('stock')) return 'stock';
    if (m.gridConfig) return 'grid';
    if (available.includes('cards')) return 'cards';
    return 'grid';
  }

  function render() {
    const viewer = $('viewer');
    viewer.innerHTML = '';
    document.documentElement.style.setProperty('--scale', state.opts.fontScale);
    hideCellInfo();
    const m0 = state.prepared.get(state.panes[0].idx);
    if (!state.split) {
      if (!m0 && state.panes[0].idx !== CHANGES_IDX) return;
      $('ttlSheet').textContent = state.panes[0].idx === CHANGES_IDX ? '変更内容' : m0.sheet.name;
      setHeaderStatus(m0);
      renderPane(0, viewer, false);
      return;
    }
    const m1 = state.prepared.get(state.panes[1].idx);
    $('ttlSheet').textContent = [0, 1].map((i) => (state.panes[i].idx === CHANGES_IDX ? '変更内容' : [m0, m1][i] ? [m0, m1][i].sheet.name : '—')).join(' / ');
    setHeaderStatus(state.prepared.get(pane().idx));
    $('count').textContent = '';
    const split = el('div', 'split');
    split.style.setProperty('--ratio', state.splitRatio);
    const top = el('div', 'pane top' + (state.active === 0 ? ' active' : ''));
    const handle = el('div', 'split-handle');
    const bottom = el('div', 'pane bottom' + (state.active === 1 ? ' active' : ''));
    split.appendChild(top); split.appendChild(handle); split.appendChild(bottom);
    viewer.appendChild(split);
    renderPane(0, top, true);
    renderPane(1, bottom, true);
    for (const [i, pn] of [[0, top], [1, bottom]]) {
      pn.addEventListener('pointerdown', () => { if (state.active !== i) { state.active = i; top.classList.toggle('active', i === 0); bottom.classList.toggle('active', i === 1); } }, { capture: true });
    }
    attachSplitDrag(split, handle);
  }

  function renderPane(i, container, withBar) {
    const pn = state.panes[i];
    const m = state.prepared.get(pn.idx);
    const isChanges = pn.idx === CHANGES_IDX;
    if (withBar) {
      const bar = el('div', 'pane-bar');
      const nameBtn = el('button', 'pname');
      nameBtn.appendChild(el('span', 'tag', i === 0 ? '上' : '下'));
      nameBtn.appendChild(el('span', null, isChanges ? '変更内容' : m ? m.sheet.name : 'シートを選択'));
      nameBtn.appendChild(svgUse('i-chev'));
      nameBtn.addEventListener('click', () => { state.active = i; openDrawer(); });
      bar.appendChild(nameBtn);
      if (m) {
        const pv = el('div', 'pviews');
        for (const v of availableViews(m)) {
          const b = el('button');
          b.title = VIEW_LABELS[v][0];
          b.appendChild(svgUse(VIEW_LABELS[v][1]));
          b.classList.toggle('on', v === pn.view);
          b.addEventListener('click', () => { state.active = i; pn.view = v; state.views[m.sheet.name] = v; savePrefs(); render(); });
          pv.appendChild(b);
        }
        bar.appendChild(pv);
      }
      const cnt = el('span', 'pcount');
      bar.appendChild(cnt);
      container.appendChild(bar);
      container._countEl = cnt;
    }
    const body = el('div', 'pane-body');
    body._countEl = container._countEl || null;
    container.appendChild(body);
    if (isChanges) { renderChanges(body); return; }
    if (!m) {
      const em = el('div', 'pane-empty');
      em.appendChild(el('div', null, 'このペインに表示するシートを選んでください'));
      const b = el('button', null, 'シートを選択');
      b.addEventListener('click', () => { state.active = i; openDrawer(); });
      em.appendChild(b);
      body.appendChild(em);
      return;
    }
    if (pn.view === 'daily') renderDaily(m, body);
    else if (pn.view === 'stock' && m.stock) renderStock(m, body);
    else if (pn.view === 'tana' && m.tana) renderTana(m, body);
    else if (pn.view === 'cards') renderCards(m, body);
    else if (pn.view === 'grid' && m.schedule) renderScheduleGrid(m, body);
    else renderGrid(m, body);
  }

  function setCount(container, text) {
    const target = container && container._countEl ? container._countEl : $('count');
    target.textContent = text;
  }

  /** screen → app coordinates (the app may be CSS-rotated for the landscape/portrait modes) */
  function toApp(x, y) {
    if (document.body.classList.contains('rot90')) return [y, window.innerWidth - x];
    if (document.body.classList.contains('rotm90')) return [window.innerHeight - y, x];
    return [x, y];
  }
  function attachSplitDrag(split, handle) {
    let dragging = false;
    const move = (cx, cy) => {
      const land = document.body.classList.contains('land');
      const r = split.getBoundingClientRect();
      const a = toApp(r.left, r.top), b = toApp(r.right, r.bottom);
      const minX = Math.min(a[0], b[0]), maxX = Math.max(a[0], b[0]), minY = Math.min(a[1], b[1]), maxY = Math.max(a[1], b[1]);
      const [px, py] = toApp(cx, cy);
      const hs = land ? handle.offsetWidth : handle.offsetHeight;
      const raw = land ? (px - minX - hs / 2) / (maxX - minX - hs) : (py - minY - hs / 2) / (maxY - minY - hs);
      const ratio = Math.max(0.18, Math.min(0.82, raw));
      state.splitRatio = Math.round(ratio * 1000) / 1000;
      split.style.setProperty('--ratio', state.splitRatio);
    };
    handle.addEventListener('pointerdown', (e) => { dragging = true; handle.classList.add('drag'); handle.setPointerCapture(e.pointerId); e.preventDefault(); });
    handle.addEventListener('pointermove', (e) => { if (dragging) move(e.clientX, e.clientY); });
    const end = () => { if (!dragging) return; dragging = false; handle.classList.remove('drag'); savePrefs(); for (const t of split.querySelectorAll('table.grid')) stickyOffsets(t); };
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
  }

  async function setSplit(on) {
    if (on === state.split) return;
    state.split = on;
    if (on) {
      state.active = 0;
      if (state.panes[1].idx < 0 || state.panes[1].idx === state.panes[0].idx) {
        const targets = targetSheets();
        const m0 = state.prepared.get(state.panes[0].idx);
        let cand = null;
        if (m0 && !m0.schedule) cand = targets.find((t) => { const mm = state.prepared.get(t.index); return t.name === START_SHEET || (mm && mm.schedule); }) || null;
        if (!cand) cand = targets.find((t) => t.index !== state.panes[0].idx) || null;
        if (cand) await selectSheet(cand.index, false, 1);
      }
    } else {
      state.active = 0;
    }
    savePrefs();
    render();
  }

  // ---------------------------------------------------------------- search helpers
  function matches(text) {
    if (!state.query) return true;
    return text.toLowerCase().indexOf(state.query) >= 0;
  }
  function rowMatches(m, r) {
    if (!state.query) return true;
    const row = m.sheet.cells[r];
    if (!row) return false;
    for (let c = 1; c < row.length; c++) {
      const cl = row[c];
      if (!cl || cl.v === null || cl.v === undefined) continue;
      if (matches(m.text(cl))) return true;
    }
    return false;
  }

  // ---------------------------------------------------------------- column visibility
  function shownAttrCols(m) {
    const cfg = m.gridConfig;
    if (!cfg) return null;
    const saved = state.colVis[m.sheet.name];
    const shown = new Set(cfg.keyCols);
    if (Array.isArray(saved)) {
      for (const h of cfg.attr) if (saved.includes(h.text)) shown.add(h.c);
    } else {
      for (const c of cfg.defaultShown) shown.add(c);
    }
    return shown;
  }
  function setAttrColShown(m, c, on) {
    const cfg = m.gridConfig;
    const shown = shownAttrCols(m);
    if (on) shown.add(c); else shown.delete(c);
    state.colVis[m.sheet.name] = cfg.attr.filter((h) => shown.has(h.c) && !cfg.keyCols.includes(h.c)).map((h) => h.text);
    savePrefs();
  }

  // ---------------------------------------------------------------- row filters (L/T window, 区分)
  function addBusinessDays(serial, n) {
    let d = serial;
    let wd = (Math.floor(serial) + 6) % 7; // 0 = Sunday for Excel serials (1900-01-01 = Monday)
    let left = Math.max(0, Math.round(n));
    while (left > 0) {
      d++; wd = (wd + 1) % 7;
      if (wd !== 0 && wd !== 6) left--;
    }
    return d;
  }
  /** 品番 groups (所要/発注/在庫 rows) of a requirement sheet, with an effective 発注L/T. */
  function sheetGroups(m) {
    if (m._groups) return m._groups;
    const cfg = m.gridConfig;
    m._groupByRow = new Map();
    if (!cfg || !cfg.keyCols.length) return (m._groups = []);
    const keyCol = cfg.keyCols[0];
    const nameCol = cfg.keyCols[1] || 0;
    const modelCol = (cfg.heads.find((h) => /代表機種/.test(h.text)) || {}).c || 0;
    const lotCol = (cfg.heads.find((h) => /最小生産|ﾛｯﾄ|ロット/.test(h.text)) || {}).c || 0;
    const num = (cl) => (cl && cl.t === 'n' && cl.v != null ? cl.v : parseFloat(m.text(cl)) || 0);
    const vis = [];
    for (let r = m.headerRow + 1; r <= m.sheet.maxRow; r++) if (!m.hiddenRow(r) && m.rowHasValue[r]) vis.push(r);
    const groups = [];
    let i = 0;
    while (i < vis.length) {
      const k = m.text(m.cell(vis[i], keyCol));
      const rows = [];
      while (i < vis.length && m.text(m.cell(vis[i], keyCol)) === k) rows.push(vis[i++]);
      const kb = (r) => (cfg.kubunCol ? m.text(m.cell(r, cfg.kubunCol)) : '');
      const g = {
        key: k, rows,
        name: nameCol ? m.text(m.cell(rows[0], nameCol)) : '',
        model: modelCol ? m.text(m.cell(rows[0], modelCol)) : '',
        lot: lotCol ? num(m.cell(rows[0], lotCol)) : 0,
        stockRow: rows.find((r) => /在庫/.test(kb(r))) || null,
        demandRow: rows.find((r) => /所要/.test(kb(r))) || null,
        orderRow: rows.find((r) => /発注/.test(kb(r))) || null,
        ltRaw: cfg.ltCol ? num(m.cell(rows[0], cfg.ltCol)) : 0,
        lt: 0, ltSource: 'raw',
        warn: cfg.warnCol ? (rows.map((r) => m.text(m.cell(r, cfg.warnCol))).find((t) => /^[△▲]$/.test(t)) || '') : '',
      };
      g.lt = g.ltRaw;
      groups.push(g);
      for (const r of rows) m._groupByRow.set(r, g);
    }
    // effective L/T for groups whose 発注L/T is 0 or blank:
    // 1) same 代表機種, 2) closest 品名 (longest common prefix ≥ 3), 3) the longest L/T on the sheet
    const known = groups.filter((g) => g.ltRaw > 0);
    const maxLt = known.reduce((a, g) => Math.max(a, g.ltRaw), 0);
    const norm = (t) => String(t || '').replace(/[\s　]/g, '').toLowerCase();
    for (const g of groups) {
      if (g.ltRaw > 0) continue;
      let pick = null;
      if (g.model) pick = known.find((o) => o.model && o.model === g.model) || null;
      if (pick) { g.lt = pick.ltRaw; g.ltSource = `代表機種 ${g.model} と同じ`; continue; }
      const gn = norm(g.name);
      let best = null, bestLen = 2;
      if (gn.length >= 3) {
        for (const o of known) {
          const on = norm(o.name);
          let l = 0;
          while (l < gn.length && l < on.length && gn[l] === on[l]) l++;
          if (l > bestLen) { bestLen = l; best = o; }
        }
      }
      if (best) { g.lt = best.ltRaw; g.ltSource = `類似品名「${best.name}」と同じ`; continue; }
      g.lt = maxLt; g.ltSource = maxLt ? 'シート内の最長L/T' : 'L/Tなし';
    }
    m._groups = groups;
    return groups;
  }
  function groupOfRow(m, r) { sheetGroups(m); return m._groupByRow.get(r) || null; }

  /** Rows (品番 groups) that have no 所要/発注 within 発注L/T×2 business days from today. */
  function ltHiddenRows(m) {
    const cfg = m.gridConfig;
    if (!cfg || !cfg.ltCol || !cfg.keyCols.length) return null;
    const today = todaySerial();
    const key = today + ':' + m.sheet.maxRow;
    if (m._ltCache && m._ltCache.key === key) return m._ltCache;
    const hidden = new Set();
    const dateCols = cfg.heads.filter((h) => h.serial !== null && h.serial !== undefined && h.c >= cfg.dayCol);
    const groups = sheetGroups(m);
    let hiddenGroups = 0, estimated = 0;
    for (const g of groups) {
      if (g.ltRaw <= 0 && g.lt > 0) estimated++;
      const end = addBusinessDays(today, g.lt * 2);
      let has = false;
      const rows = cfg.kubunCol ? [g.demandRow, g.orderRow].filter(Boolean) : g.rows;
      for (const row of rows) {
        const dayCell = m.cell(row, cfg.dayCol);
        if (dayCell && dayCell.t === 'n' && dayCell.v !== null && dayCell.v !== undefined && dayCell.v !== 0) { has = true; break; }
        for (const h of dateCols) {
          if (h.serial < today || h.serial > end) continue;
          const cl = m.cell(row, h.c);
          if (!cl || cl.v === null || cl.v === undefined) continue;
          if (cl.t === 'n' ? cl.v !== 0 : !/^[-－ー—\s]*$/.test(String(cl.v))) { has = true; break; }
        }
        if (has) break;
      }
      if (!has) { hiddenGroups++; for (const row of g.rows) hidden.add(row); }
    }
    m._ltCache = { key, hidden, groups: groups.length, hiddenGroups, estimated };
    return m._ltCache;
  }

  // ---------------------------------------------------------------- quantity edits (所要 / 発注) with derived 在庫
  const CHANGES_IDX = -2;
  function sheetEdits(m) { return state.edits[m.sheet.name] || {}; }
  function editCount() { return Object.values(state.edits).reduce((a, o) => a + Object.keys(o).length, 0); }
  function rawNum(m, r, c) { const cl = m.cell(r, c); return cl && cl.t === 'n' && cl.v != null ? cl.v : (parseFloat(m.text(cl)) || 0); }
  function setEdit(m, r, c, v) {
    const ed = Object.assign({}, sheetEdits(m));
    const key = r + ',' + c;
    const orig = rawNum(m, r, c);
    if (v === null || v === undefined || Number.isNaN(v) || v === orig) delete ed[key];
    else ed[key] = { v, orig, at: Date.now() };
    if (Object.keys(ed).length) state.edits[m.sheet.name] = ed; else delete state.edits[m.sheet.name];
    if (state.fileMeta) state.editsByFile[state.fileMeta.name] = state.edits;
    state.editVer++;
    savePrefs();
  }
  function derivedMap(m) {
    if (m._derived && m._derived.ver === state.editVer) return m._derived.map;
    const map = new Map();
    const cfg = m.gridConfig;
    const ed = sheetEdits(m);
    if (cfg) {
      for (const [key, e] of Object.entries(ed)) {
        const [r, c] = key.split(',').map(Number);
        const g = groupOfRow(m, r);
        if (!g || !g.stockRow) continue;
        const kb = cfg.kubunCol ? m.text(m.cell(r, cfg.kubunCol)) : '';
        const sign = /発注/.test(kb) ? 1 : -1;
        const delta = (e.v - e.orig) * sign;
        for (const h of cfg.heads) {
          if (h.c < c || h.serial === null || h.serial === undefined) continue;
          const k2 = g.stockRow + ',' + h.c;
          map.set(k2, (map.get(k2) || 0) + delta);
        }
      }
    }
    m._derived = { ver: state.editVer, map };
    return map;
  }
  function effVal(m, r, c) {
    const key = r + ',' + c;
    const e = sheetEdits(m)[key];
    if (e) return { v: e.v, orig: e.orig, kind: 'edit' };
    const d = derivedMap(m).get(key);
    if (d) { const orig = rawNum(m, r, c); return { v: orig + d, orig, kind: 'stock' }; }
    return null;
  }
  function fmtQty(v) { return Number.isInteger(v) ? String(v) : String(Math.round(v * 10) / 10); }
  function isEditable(m, r, c) {
    const cfg = m.gridConfig;
    if (!cfg || r <= m.headerRow || c < cfg.dayCol) return false;
    const hh = cfg.heads[c - 1];
    if (!hh || hh.serial === null || hh.serial === undefined) return false;
    if (!cfg.kubunCol) return false;
    return /所要|発注/.test(m.text(m.cell(r, cfg.kubunCol)));
  }
  let edCtx = null;
  function openEditor(m, r, c) {
    const cfg = m.gridConfig;
    const g = groupOfRow(m, r);
    const cur = effVal(m, r, c);
    const orig = cur ? cur.orig : rawNum(m, r, c);
    const val = cur ? cur.v : orig;
    const hh = cfg.heads[c - 1];
    const pd = NumFmt.serialToDate(hh.serial);
    const kb = m.text(m.cell(r, cfg.kubunCol));
    edCtx = { m, r, c, orig, lot: g ? g.lot : 0, kb, date: `${pd.M}/${pd.d}（${['日', '月', '火', '水', '木', '金', '土'][pd.wd]}）` };
    $('edName').textContent = `${g ? g.key : ''} ${g ? g.name : ''}`.trim() || `${XlsxLite.indexToCol(c)}${r}`;
    $('edSub').textContent = `${m.sheet.name} · ${kb} · ${edCtx.date}`;
    $('edOrig').textContent = fmtQty(orig);
    $('edLot').textContent = edCtx.lot ? `最小ロット ${fmtQty(edCtx.lot)}` : '';
    $('edVal').value = fmtQty(val);
    const q = $('edQuick');
    q.innerHTML = '';
    const quick = [['0 にする', () => 0]];
    if (edCtx.lot) { quick.push([`+ロット (${fmtQty(edCtx.lot)})`, (x) => x + edCtx.lot]); quick.push([`−ロット`, (x) => Math.max(0, x - edCtx.lot)]); }
    quick.push(['+10', (x) => x + 10], ['+100', (x) => x + 100]);
    for (const [label, fn] of quick) {
      const b = el('button', 'fchip', label);
      b.addEventListener('click', () => { const x = parseFloat($('edVal').value) || 0; $('edVal').value = fmtQty(fn(x)); updateEdNote(); });
      q.appendChild(b);
    }
    updateEdNote();
    openPanel('ed', 'edBg');
    setTimeout(() => { $('edVal').focus(); $('edVal').select(); }, 260);
  }
  function updateEdNote() {
    if (!edCtx) return;
    const v = parseFloat($('edVal').value);
    const note = $('edNote');
    if (Number.isNaN(v)) { note.textContent = '数値を入力してください'; return; }
    const d = v - edCtx.orig;
    if (d === 0) { note.textContent = '変更なし（元の値と同じ）'; return; }
    const sign = /発注/.test(edCtx.kb) ? 1 : -1;
    const sd = d * sign;
    note.textContent = `${edCtx.kb} ${fmtQty(edCtx.orig)} → ${fmtQty(v)}（${d > 0 ? '+' : ''}${fmtQty(d)}）。在庫は ${edCtx.date} 以降 ${sd > 0 ? '+' : ''}${fmtQty(sd)} で再計算されます`;
  }
  function saveEditor() {
    if (!edCtx) return;
    const v = parseFloat($('edVal').value);
    if (Number.isNaN(v)) { toast('数値を入力してください', true); return; }
    setEdit(edCtx.m, edCtx.r, edCtx.c, v);
    closePanel('ed', 'edBg');
    edCtx = null;
    render();
  }

  // ---------------------------------------------------------------- changes page (変更内容)
  function showChanges(paneNo) {
    if (paneNo === undefined) paneNo = state.active;
    state.panes[paneNo].idx = CHANGES_IDX;
    showViewer();
    render();
  }
  function collectChanges() {
    const out = [];
    for (const [sheetName, ed] of Object.entries(state.edits)) {
      const meta = state.book ? state.book.sheets.find((t) => t.name === sheetName) : null;
      const m = meta ? state.prepared.get(meta.index) : null;
      for (const [key, e] of Object.entries(ed)) {
        const [r, c] = key.split(',').map(Number);
        const it = { sheet: sheetName, r, c, orig: e.orig, v: e.v, at: e.at, key: '', name: '', kb: '', serial: null, ref: `${XlsxLite.indexToCol(c)}${r}`, loaded: !!m };
        if (m && m.gridConfig) {
          const g = groupOfRow(m, r);
          if (g) { it.key = g.key; it.name = g.name; }
          it.kb = m.gridConfig.kubunCol ? m.text(m.cell(r, m.gridConfig.kubunCol)) : '';
          const hh = m.gridConfig.heads[c - 1];
          if (hh && hh.serial != null) it.serial = hh.serial;
        }
        out.push(it);
      }
    }
    out.sort((a, b) => a.sheet.localeCompare(b.sheet, 'ja') || a.r - b.r || a.c - b.c);
    return out;
  }
  function dateLabel(serial) { if (serial == null) return ''; const p = NumFmt.serialToDate(serial); return `${p.M}/${p.d}`; }
  function dateISO(serial) { if (serial == null) return ''; const p = NumFmt.serialToDate(serial); return `${p.y}/${String(p.M).padStart(2, '0')}/${String(p.d).padStart(2, '0')}`; }
  async function ensureChangeModels() {
    if (!state.book) return;
    for (const sheetName of Object.keys(state.edits)) {
      const meta = state.book.sheets.find((t) => t.name === sheetName);
      if (meta && !state.prepared.get(meta.index)) { overlay(true, `シート「${sheetName}」を読み込み中…`, 50); await tick(); await getModel(meta.index); }
    }
    overlay(false);
  }
  function renderChanges(container) {
    const items = collectChanges();
    if (items.some((it) => !it.loaded) && state.book) {
      container.appendChild(el('div', 'chg-empty', '読み込み中…'));
      ensureChangeModels().then(() => render());
      return;
    }
    const scroller = el('div', 'scroller');
    const box = el('div', 'changes');
    const sum = el('div', 'chg-sum');
    sum.appendChild(el('h2', null, items.length ? `変更 ${items.length} 件` : '変更はありません'));
    const sheets = [...new Set(items.map((it) => it.sheet))];
    sum.appendChild(el('p', null, items.length ? `${sheets.map((n) => `${n} ${items.filter((it) => it.sheet === n).length}件`).join(' / ')}${state.fileMeta ? ' · ' + state.fileMeta.name : ''}` : '業者シートの表で「所要」「発注」の数量セルをタップすると変更できます。変更した数量に合わせて在庫も再計算されます。'));
    box.appendChild(sum);
    if (items.length) {
      const act = el('div', 'chg-actions');
      const bShare = el('button', 'primary'); bShare.appendChild(svgUse('i-mail')); bShare.appendChild(document.createTextNode('Excel を添付してメール（共有）'));
      bShare.addEventListener('click', () => shareChanges(items, 'share'));
      const bDl = el('button'); bDl.appendChild(svgUse('i-download')); bDl.appendChild(document.createTextNode('Excel を保存'));
      bDl.addEventListener('click', () => shareChanges(items, 'download'));
      const bMail = el('button'); bMail.appendChild(svgUse('i-mail')); bMail.appendChild(document.createTextNode('メール文を作成'));
      bMail.addEventListener('click', () => shareChanges(items, 'mail'));
      const bClr = el('button', 'danger'); bClr.appendChild(svgUse('i-trash')); bClr.appendChild(document.createTextNode('すべて破棄'));
      bClr.addEventListener('click', () => { if (confirm(`${items.length} 件の変更をすべて破棄しますか？`)) { state.edits = {}; if (state.fileMeta) state.editsByFile[state.fileMeta.name] = {}; state.editVer++; savePrefs(); render(); } });
      act.appendChild(bShare); act.appendChild(bDl); act.appendChild(bMail); act.appendChild(bClr);
      box.appendChild(act);
      box.appendChild(el('div', 'chg-help', '元の Excel ファイルは変更されません。添付ファイルの「取込用」シートはマクロで元ファイルへ反映するための一覧です。'));
      for (const sn of sheets) {
        const sec = el('div', 'chg-sheet');
        const h3 = el('h3'); h3.appendChild(document.createTextNode(sn)); h3.appendChild(el('span', null, `${items.filter((it) => it.sheet === sn).length}件`));
        sec.appendChild(h3);
        for (const it of items.filter((x) => x.sheet === sn)) {
          const row = el('div', 'chg-item');
          const tx = el('div', 'tx');
          tx.appendChild(el('b', null, `${it.key} ${it.name}`.trim() || it.ref));
          tx.appendChild(el('span', null, `${it.kb || '—'} · ${dateLabel(it.serial) || it.ref} · ${fmtDateTime(it.at)}`));
          row.appendChild(tx);
          const vals = el('div', 'vals');
          vals.appendChild(el('s', null, fmtQty(it.orig)));
          vals.appendChild(el('b', null, fmtQty(it.v)));
          const d = it.v - it.orig;
          vals.appendChild(el('i', d > 0 ? 'pos' : 'neg', (d > 0 ? '+' : '') + fmtQty(d)));
          row.appendChild(vals);
          const del = el('button', 'del'); del.appendChild(svgUse('i-x'));
          del.title = 'この変更を取り消す';
          del.addEventListener('click', () => { const meta = state.book.sheets.find((t) => t.name === it.sheet); const m = meta ? state.prepared.get(meta.index) : null; if (m) setEdit(m, it.r, it.c, null); render(); });
          row.appendChild(del);
          sec.appendChild(row);
        }
        box.appendChild(sec);
      }
    } else {
      const em = el('div', 'chg-empty');
      em.appendChild(el('b', null, 'まだ変更はありません'));
      em.appendChild(document.createTextNode('表の「所要」「発注」の数量をタップして変更すると、ここに一覧表示されます。'));
      box.appendChild(em);
    }
    scroller.appendChild(box);
    container.appendChild(scroller);
    setCount(container, items.length ? `${items.length}件` : '');
  }
  function changesMailText(items) {
    const file = state.fileMeta ? state.fileMeta.name : '発注ブック';
    const lines = [];
    lines.push(`発注ブック「${file}」の数量変更をお送りします。`);
    lines.push(`変更件数: ${items.length}件`);
    lines.push('添付の Excel「変更一覧」をご確認ください（「取込用」シートはマクロ反映用です）。');
    lines.push('');
    lines.push('■ 変更内容');
    for (const it of items) {
      const d = it.v - it.orig;
      lines.push(`・${it.sheet} / ${it.key} ${it.name} / ${it.kb} / ${dateLabel(it.serial) || it.ref}: ${fmtQty(it.orig)} → ${fmtQty(it.v)}（${d > 0 ? '+' : ''}${fmtQty(d)}）`);
    }
    lines.push('');
    lines.push('※ 元のファイルは変更していません。Order View から送信。');
    return lines.join('\n');
  }
  async function buildChangesXlsx(items) {
    const H = (v) => ({ v, s: 1 });
    const stamp = fmtDateTime(Date.now());
    const file = state.fileMeta ? state.fileMeta.name : '';
    const s1 = [
      [{ v: `数量変更一覧（${items.length}件）`, s: 6 }],
      [{ v: `元ファイル: ${file}   作成: ${stamp}   ※元ファイルは変更していません`, s: 3 }],
      [],
      ['No', 'シート', '品番', '品名', '区分', '日付', '変更前', '変更後', '差分', '変更日時', 'セル'].map(H),
    ];
    items.forEach((it, i) => {
      const d = it.v - it.orig;
      s1.push([i + 1, it.sheet, it.key, it.name, it.kb, it.serial != null ? { v: it.serial, s: 5 } : it.ref, { v: it.orig, s: 3 }, { v: it.v, s: 2 }, { v: d, s: 4 }, fmtDateTime(it.at), it.ref]);
    });
    const s2 = [['シート名', 'セル参照', '行', '列', '品番', '区分', '日付', '変更前', '変更後'].map(H)];
    for (const it of items) s2.push([it.sheet, it.ref, it.r, XlsxLite.indexToCol(it.c), it.key, it.kb, dateISO(it.serial), it.orig, it.v]);
    return XlsxWrite.build([
      { name: '変更一覧', cols: [5, 16, 16, 28, 7, 11, 9, 9, 8, 17, 8], rows: s1, freeze: 4, filter: true, filterRange: `A4:K${s1.length}` },
      { name: '取込用', cols: [16, 9, 6, 5, 16, 7, 12, 9, 9], rows: s2, freeze: 1, filter: true, filterRange: `A1:I${s2.length}` },
    ]);
  }
  async function shareChanges(items, mode) {
    try {
      const d = new Date();
      const p = (n) => String(n).padStart(2, '0');
      const fname = `OrderView_変更_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}.xlsx`;
      const subject = `【Order View】発注数量の変更 ${items.length}件（${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}）`;
      const body = changesMailText(items);
      if (mode === 'mail') {
        try { await navigator.clipboard.writeText(body); toast('メール文をコピーしました'); } catch (e) { /* ignore */ }
        location.href = `mailto:?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
        return;
      }
      overlay(true, 'Excel を作成中…', 60);
      const blob = await buildChangesXlsx(items);
      overlay(false);
      const file = new File([blob], fname, { type: blob.type });
      if (NATIVE) {
        await nativeDeliver(blob, fname, mode, subject, body);
        return;
      }
      if (mode === 'share' && navigator.share && navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: subject, text: body });
        return;
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = fname; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
      if (mode === 'share') {
        toast('この端末では共有できないため Excel を保存しました。メールに添付してください');
        location.href = `mailto:?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
      } else toast('Excel を保存しました');
    } catch (err) {
      overlay(false);
      if (err && err.name === 'AbortError') return;
      console.error(err);
      toast('作成に失敗しました: ' + (err && err.message ? err.message : err), true);
    }
  }

  // ---------------------------------------------------------------- header status
  function setHeaderStatus(m) {
    const box = $('hdrStatus');
    if (!box) return;
    box.innerHTML = '';
    const add = (text, cls, icon, title) => { const sp = el('span', 'fs' + (cls ? ' ' + cls : '')); if (icon) sp.appendChild(svgUse(icon)); sp.appendChild(document.createTextNode(text)); if (title) sp.title = title; box.appendChild(sp); };
    if (state.query) add(state.query, '', 'i-search', '検索');
    if (m && m.stock) {
      const rows = stockRowSet(m).map((r) => stockRec(m, r));
      const n = rows.reduce((a, r) => a + (countOf(m, r) ? 1 : 0), 0);
      const nd = rows.reduce((a, r) => { const d = countDiff(m, r); return a + (d !== null && d !== 0 ? 1 : 0); }, 0);
      const nf = stockFilterCount(m);
      if (nf) add(String(nf), '', 'i-filter', `${nf}項目で絞り込み`);
      if (n) add(`${n}`, 'chg', 'i-check', `実棚入力 ${n}件`);
      if (nd) add(`±${nd}`, 'chg', 'i-edit', `帳簿と差異 ${nd}件`);
    }
    if (m && m.tana) {
      const rows = m.tana.allRows.map((r) => tanaRec(m, r));
      const n = rows.reduce((a, r) => a + (countOf(m, r) ? 1 : 0), 0);
      const nd = rows.reduce((a, r) => { const d = tanaDiff(m, r); return a + (d !== null && d !== 0 ? 1 : 0); }, 0);
      const nf = tanaFilterCount(m);
      if (nf) add(String(nf), '', 'i-filter', `${nf}項目で絞り込み`);
      if (n) add(`${n}`, 'chg', 'i-check', `実棚入力 ${n}件`);
      if (nd) add(`±${nd}`, 'chg', 'i-edit', `帳簿と差異 ${nd}件`);
    }
    if (m && m.gridConfig) {
      const cf = colFilters(m);
      const n = Object.keys(cf).length;
      if (n) add(`${n}列`, '', 'i-filter', `${n}列で絞り込み`);
      const wf = m.gridConfig.warnCol ? (state.warnFilter[m.sheet.name] || '') : '';
      if (wf) add(wf === 'any' ? '▲△' : wf === 'none' ? '警告なし' : wf, '', 'i-filter', '警告で絞り込み中');
      if (state.opts.ltFilter && m.gridConfig.ltCol) { const lt = ltHiddenRows(m); if (lt && lt.hiddenGroups) add(`L/T ${lt.hiddenGroups}`, '', 'i-filter', `発注L/T×2 で ${lt.hiddenGroups}品番を非表示`); }
      const ne = Object.keys(sheetEdits(m)).length;
      if (ne) add(`${ne}`, 'chg', 'i-edit', `変更 ${ne}件`);
    }
  }

  // ------------------------------------------------------- アプリ版のファイル受け渡し
  // WebView には blob: を保存する仕組みがないので、作ったファイルは Android 側へ渡す。
  // 発注ブックは数 MB になることがあるため、まとめてではなく小分けにして送る。
  const NATIVE_CHUNK = 192 * 1024;

  function base64Of(part) {
    return new Promise((res, rej) => {
      const fr = new FileReader();
      fr.onload = () => res(String(fr.result).split(',')[1] || '');
      fr.onerror = () => rej(fr.error || new Error('読み取りに失敗しました'));
      fr.readAsDataURL(part);
    });
  }

  /** ブラウザでいう「保存」「共有」をアプリ版で行う。mode は 'share' かそれ以外。 */
  async function nativeDeliver(blob, fname, mode, subject, text) {
    const token = NATIVE.beginFile(fname);
    if (!token) throw new Error('保存先を用意できませんでした');
    for (let off = 0; off < blob.size; off += NATIVE_CHUNK) {
      const b64 = await base64Of(blob.slice(off, Math.min(off + NATIVE_CHUNK, blob.size)));
      if (NATIVE.writeChunk(token, b64) === false) throw new Error('書き出しに失敗しました');
    }
    NATIVE.finishFile(token, blob.type || 'application/octet-stream',
      mode === 'share', subject || '', text || '');
  }

  // ---------------------------------------------------------------- 更新チェック
  let latestVer = null;      // 公開されている版（index.html の data-ver）
  let lastCheck = 0;
  let updateDismissed = false;

  /** 読み込まれている app.css の版。HTML/JS と食い違えば古い CSS が残っている。 */
  function loadedCssVersion() {
    const v = getComputedStyle(document.documentElement).getPropertyValue('--app-css-ver');
    return (v || '').trim().replace(/^["']|["']$/g, '');
  }

  /** 公開中の index.html から版を読む。キャッシュを一切通さない。 */
  async function fetchLatestVersion() {
    if (NATIVE) {
      // アプリ版は GitHub の最新リリース (タグ v1.2.3) を版とみなす
      const res = await fetch(RELEASE_API + '?ts=' + Date.now(), {
        cache: 'no-store', headers: { Accept: 'application/vnd.github+json' },
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const j = await res.json();
      const tag = String(j && j.tag_name || '').replace(/^v/i, '').trim();
      if (!tag) throw new Error('版を判定できません');
      return tag;
    }
    const url = location.pathname.replace(/[^/]*$/, '') + 'index.html?ts=' + Date.now();
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const m = (await res.text()).match(/<html[^>]*data-ver="([^"]+)"/);
    if (!m) throw new Error('版を判定できません');
    return m[1];
  }

  /** 新しい版が出ていないか調べ、あれば更新バーを出す。 */
  async function checkForUpdate(manual) {
    const now = Date.now();
    if (!manual && now - lastCheck < 60000) return latestVer;
    lastCheck = now;
    if (!NATIVE && 'serviceWorker' in navigator) {
      try { for (const r of await navigator.serviceWorker.getRegistrations()) r.update(); } catch (e) { /* ignore */ }
    }
    try {
      latestVer = await fetchLatestVersion();
    } catch (e) {
      latestVer = null;
      if (manual) toast('更新を確認できませんでした（通信を確認してください）', true);
      renderAboutUpdate();
      return null;
    }
    const cssVer = loadedCssVersion();
    const cssStale = !NATIVE && !!cssVer && cssVer !== APP_VERSION;
    const stale = latestVer !== APP_VERSION || cssStale;
    if (stale && !updateDismissed) showUpdateBar(cssStale ? APP_VERSION : latestVer, cssStale);
    else if (!stale) { $('updbar').hidden = true; if (manual) toast('最新版です（v' + APP_VERSION + '）'); }
    renderAboutUpdate();
    return latestVer;
  }

  function showUpdateBar(v, cssStale) {
    $('updText').textContent = cssStale
      ? '表示用のファイルが古いままです。更新してください'
      : NATIVE ? `新しいバージョン v${v} が出ています` : `新しいバージョン v${v} があります`;
    $('updNow').textContent = NATIVE ? '入手' : '更新';
    $('updbar').hidden = false;
  }
  function renderAboutUpdate() {
    const box = $('aboutLatest');
    if (!box) return;
    if (!latestVer) { box.textContent = '確認できません'; $('aboutUpdate').hidden = true; return; }
    const cssVer = loadedCssVersion();
    const cssStale = !NATIVE && !!cssVer && cssVer !== APP_VERSION;
    const stale = latestVer !== APP_VERSION || cssStale;
    box.textContent = cssStale ? `v${latestVer}（表示用ファイルが v${cssVer} のまま）`
      : latestVer !== APP_VERSION ? `v${latestVer}（更新あり）` : `v${latestVer}（最新）`;
    $('aboutUpdate').hidden = !stale;
  }

  /** 配布ページ (GitHub のリリース) を開く。アプリ版は端末のブラウザへ渡す。 */
  function openReleasePage() {
    if (NATIVE) { NATIVE.openUrl(RELEASE_PAGE); return; }
    window.open(RELEASE_PAGE, '_blank', 'noopener');
  }

  /** キャッシュと Service Worker を作り直して読み込み直す。保存したファイル・設定は消さない。 */
  async function applyUpdate() {
    if (NATIVE) {
      // アプリ版は中身を入れ替えられない。配布ページを開いて新しい APK を入れてもらう。
      toast('配布ページを開きます。新しい APK を入れると上書き更新されます');
      NATIVE.openUrl(RELEASE_PAGE);
      return;
    }
    overlay(true, '最新版に更新しています…', 20);
    try {
      if ('serviceWorker' in navigator) {
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map((r) => r.unregister().catch(() => null)));
      }
      overlay(true, '最新版に更新しています…', 60);
      if (window.caches) {
        const keys = await caches.keys();
        await Promise.all(keys.map((k) => caches.delete(k).catch(() => null)));
      }
    } catch (e) { /* 消せなくても読み込み直す */ }
    overlay(true, '最新版に更新しています…', 90);
    sessionStorage.removeItem('ov-reloaded');
    location.replace(location.pathname + '?u=' + Date.now());
  }

  // ---------------------------------------------------------------- orientation
  function applyOrientation() {
    const mode = state.opts.orient || 'auto';
    const devLand = window.innerWidth > window.innerHeight;
    let rot = 0;
    if (mode === 'landscape' && !devLand) rot = 90;
    if (mode === 'portrait' && devLand) rot = -90;
    document.body.classList.toggle('rot90', rot === 90);
    document.body.classList.toggle('rotm90', rot === -90);
    const land = mode === 'landscape' || (mode === 'auto' && devLand);
    const changed = document.body.classList.contains('land') !== land;
    document.body.classList.toggle('land', land);
    if (screen.orientation && screen.orientation.lock) {
      try {
        if (mode === 'auto') { if (screen.orientation.unlock) screen.orientation.unlock(); }
        else screen.orientation.lock(mode === 'landscape' ? 'landscape' : 'portrait').catch(() => {});
      } catch (e) { /* not supported */ }
    }
    return changed;
  }

  // ---------------------------------------------------------------- 在庫シート（在庫チェック）
  const YM_RE = /^(20\d{2})(0[1-9]|1[0-2])$/;
  const STOCK_SORTS = [['model', '機種順'], ['sheet', 'Excel順'], ['amount', '金額順'], ['qty', '在庫数順'], ['diff', '差異順'], ['still', '動きなし順'], ['code', '品番順']];
  const STOCK_GROUPS = [['model', '機種'], ['kubun', '区分'], ['staff', '担当'], ['supplier', '手配先'], ['dept', '管理部署'], ['note', '備考'], ['item', '項目']];
  const STOCK_STILL = 6; // 「動きなし」とみなす月数

  /** 品番列と 6 つ以上の YYYYMM 列を持つ在庫一覧シートを判定する。 */
  function detectStock(m) {
    const hr = m.headerRow;
    if (!hr) return null;
    const s = m.sheet;
    const heads = [];
    for (let c = 1; c <= s.maxCol; c++) {
      const cl = m.cell(hr, c);
      let t = m.text(cl);
      if (cl && cl.t === 'n' && !m.isDateCell(cl)) t = String(cl.v); // 202407 が数値保存の場合
      heads.push({ c, text: (t || '').replace(/\s+/g, ' ').trim() });
    }
    const months = heads.filter((h) => YM_RE.test(h.text)).map((h) => ({ c: h.c, ym: h.text }));
    if (months.length < 6) return null;
    const pick = (...res) => { for (const re of res) { const h = heads.find((x) => x.text && re.test(x.text)); if (h) return h.c; } return 0; };
    const st = {
      heads, months,
      code: pick(/^ZaiHinCD$/i, /品番/),
      name: pick(/^HinNam$/i, /^品名$/, /品名/),
      model: pick(/^HinNam2$/i, /代表機種/, /機種/),
      price: pick(/^TnkTnk$/i, /単価/),
      avg: pick(/平均確認/, /^在庫数$/),
      amount: pick(/^金額$/, /金額/),
      total: pick(/^TOTAL$/i, /^合計$/),
      kubun: pick(/^区分$/),
      dept: pick(/^KanBuNam$/i, /管理部/, /部署/),
      staff: pick(/^NamNam$/i, /担当/),
      supplier: pick(/^TehTehaiNam$/i, /手配先/),
      inDay: pick(/^HinNyuDay$/i, /入庫日/),
      outDay: pick(/^HinSyuDay$/i, /出庫日/),
      caseQty: pick(/^HinCsSuL$/i, /入数/),
      customer: pick(/^客先$/),
      item: pick(/^項目$/),
      note: pick(/^備考$/),
      cache: new Map(),
    };
    if (!st.code) return null;
    const used = new Set(months.map((x) => x.c));
    for (const k of ['code', 'name', 'model', 'price', 'avg', 'amount', 'total', 'kubun', 'dept', 'staff', 'supplier', 'inDay', 'outDay', 'caseQty', 'customer', 'item', 'note']) if (st[k]) used.add(st[k]);
    // 残りの列は「関連品番（品番が並ぶ備考列）」と「その他の項目」に振り分ける
    st.rel = [];
    st.extra = [];
    for (const h of heads) {
      if (!h.text || used.has(h.c) || m.hiddenCol(h.c)) continue;
      let n = 0, codeish = 0;
      for (let r = hr + 1; r <= s.maxRow; r++) {
        const cl = m.cell(r, h.c);
        if (!cl || cl.v === null || cl.v === undefined) continue;
        n++;
        if (/^[0-9A-Z][0-9A-Z-]{5,}$/.test(m.text(cl))) codeish++;
      }
      if (!n) continue; // 空の列は出さない
      if (/備考|関連|使用先/.test(h.text) && codeish / n >= 0.8) st.rel.push(h.c);
      else st.extra.push({ c: h.c, text: h.text });
    }
    st.rows = [];      // Excel で表示されている行
    st.allRows = [];   // Excel のオートフィルターで隠れている行も含む
    for (let r = hr + 1; r <= s.maxRow; r++) {
      if (!m.rowHasValue[r]) continue;
      st.allRows.push(r);
      if (!m.hiddenRow(r)) st.rows.push(r);
    }
    if (!st.allRows.length) return null;
    st.hiddenCount = st.allRows.length - st.rows.length;
    st.title = '';
    for (let r = 1; r < hr && !st.title; r++) {
      for (let c = 1; c <= s.maxCol; c++) { const cl = m.cell(r, c); if (cl && cl.t === 's' && m.text(cl)) { st.title = m.text(cl); break; } }
    }
    return st;
  }

  function stockNum(m, r, c) {
    if (!c) return null;
    const cl = m.cell(r, c);
    if (!cl || cl.v === null || cl.v === undefined) return null;
    if (cl.t === 'n') return cl.v;
    const v = parseFloat(String(cl.v).replace(/,/g, ''));
    return Number.isFinite(v) ? v : null;
  }

  /** 1 行 = 1 品番のレコード（在庫推移・動きなし月数などの派生値つき）。 */
  function stockRec(m, r) {
    const st = m.stock;
    let rec = st.cache.get(r);
    if (rec) return rec;
    const txt = (c) => (c ? m.text(m.cell(r, c)) : '');
    const trend = st.months.map((mo) => ({ ym: mo.ym, v: stockNum(m, r, mo.c) }));
    const vals = trend.map((t) => (t.v === null ? 0 : t.v));
    const last = vals.length ? vals[vals.length - 1] : null;
    const prev = vals.length > 1 ? vals[vals.length - 2] : null;
    const avg = stockNum(m, r, st.avg);
    const qty = last !== null ? last : avg;
    let same = 1;
    for (let i = vals.length - 2; i >= 0 && vals[i] === vals[vals.length - 1]; i--) same++;
    rec = {
      r, trend, vals,
      code: txt(st.code), name: txt(st.name), model: txt(st.model),
      kubun: txt(st.kubun), dept: txt(st.dept), staff: txt(st.staff), supplier: txt(st.supplier),
      note: txt(st.note), item: txt(st.item), customer: txt(st.customer),
      inDay: txt(st.inDay), outDay: txt(st.outDay), caseQty: txt(st.caseQty),
      price: stockNum(m, r, st.price),
      amount: stockNum(m, r, st.amount),
      total: stockNum(m, r, st.total),
      avg, qty, prev,
      delta: qty !== null && prev !== null ? qty - prev : null,
      peak: vals.length ? Math.max.apply(null, vals) : 0,
      still: last > 0 ? same - 1 : 0, // 在庫が動いていない月数
      rel: st.rel.map((c) => txt(c)).filter(Boolean),
    };
    st.cache.set(r, rec);
    return rec;
  }

  function stockUi(m) {
    const k = m.sheet.name;
    let u = state.stockUi[k];
    if (!u) u = state.stockUi[k] = {};
    if (!u.sort) u.sort = 'sheet';
    if (!u.f) u.f = {};
    return u;
  }
  function stockChecks(m) {
    const f = state.fileMeta ? state.fileMeta.name : '-';
    const byFile = state.checks[f] || (state.checks[f] = {});
    return byFile[m.sheet.name] || (byFile[m.sheet.name] = {});
  }
  const checkKey = (rec) => rec.key || rec.code || 'r' + rec.r;
  /** 表示対象の行。Excel のオートフィルターで隠れた行は「すべて表示」時のみ含める。 */
  function stockRowSet(m) {
    const st = m.stock;
    return stockUi(m).showHidden ? st.allRows : st.rows;
  }

  function stockFiltered(m) {
    const st = m.stock, ui = stockUi(m), cm = stockChecks(m);
    const rf = rowFilter(m);
    let list = stockRowSet(m).filter((r) => rf.pass(r)).map((r) => stockRec(m, r));
    if (state.query) list = list.filter((rec) => rowMatches(m, rec.r));
    for (const [key] of STOCK_GROUPS) {
      const sel = ui.f[key];
      if (sel && sel.length) list = list.filter((rec) => sel.indexOf(rec[key] || '') >= 0);
    }
    if (ui.unchecked) list = list.filter((rec) => !countOf(m, rec));
    if (ui.diffOnly) list = list.filter((rec) => { const d = countDiff(m, rec); return d !== null && d !== 0; });
    if (ui.still) list = list.filter((rec) => rec.still >= STOCK_STILL);
    const n = (v) => (v === null || v === undefined ? -Infinity : v);
    if (ui.sort === 'amount') list.sort((a, b) => n(b.amount) - n(a.amount));
    else if (ui.sort === 'qty') list.sort((a, b) => n(b.qty) - n(a.qty));
    else if (ui.sort === 'still') list.sort((a, b) => b.still - a.still || n(b.amount) - n(a.amount));
    else if (ui.sort === 'diff') list.sort((a, c) => Math.abs(countDiff(m, c) || 0) - Math.abs(countDiff(m, a) || 0));
    else if (ui.sort === 'code') list.sort((a, b) => String(a.code).localeCompare(String(b.code), 'ja'));
    else if (ui.sort === 'model') list.sort((a, b) => String(a.model || '\uffff').localeCompare(String(b.model || '\uffff'), 'ja') || String(a.code).localeCompare(String(b.code), 'ja'));
    return list;
  }
  function stockFilterCount(m) {
    const ui = stockUi(m);
    let n = 0;
    for (const [key] of STOCK_GROUPS) if (ui.f[key] && ui.f[key].length) n++;
    if (ui.unchecked) n++;
    if (ui.diffOnly) n++;
    if (ui.still) n++;
    return n;
  }

  const sNum = (v) => (v === null || v === undefined ? '—' : v.toLocaleString('ja-JP', { maximumFractionDigits: 2 }));
  const fmtYen = (v) => (v === null || v === undefined ? '—' : '¥' + Math.round(v).toLocaleString('ja-JP'));
  const fmtYm = (ym) => ym.slice(2, 4) + '/' + String(+ym.slice(4, 6));
  const fmtYmd = (s) => (/^\d{8}$/.test(s) ? `${s.slice(0, 4)}/${+s.slice(4, 6)}/${+s.slice(6, 8)}` : s);
  function noteTone(text) {
    if (!text) return '';
    if (/廃棄|処分|スクラップ/.test(text)) return 'bad';
    if (/確認|判断|交渉|検討/.test(text)) return 'warn';
    if (/使用|消化|売上|買取/.test(text)) return 'ok';
    return '';
  }

  /** 在庫推移のスパークライン（縦は 0〜最大値）。 */
  function stockSpark(rec) {
    const wrap = el('div', 'spark-wrap');
    const vals = rec.vals;
    if (!vals.length) return wrap;
    const NS = 'http://www.w3.org/2000/svg';
    const W = 100, H = 30, max = Math.max(rec.peak, 1);
    const px = (i) => (vals.length > 1 ? (i * W) / (vals.length - 1) : W / 2);
    const py = (v) => H - 3 - (v / max) * (H - 6);
    const pts = vals.map((v, i) => px(i).toFixed(2) + ',' + py(v).toFixed(2)).join(' ');
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('class', 'spark');
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.setAttribute('preserveAspectRatio', 'none');
    const area = document.createElementNS(NS, 'polygon');
    area.setAttribute('class', 'area');
    area.setAttribute('points', `0,${H} ${pts} ${W},${H}`);
    const line = document.createElementNS(NS, 'polyline');
    line.setAttribute('class', 'ln');
    line.setAttribute('points', pts);
    line.setAttribute('vector-effect', 'non-scaling-stroke');
    svg.appendChild(area);
    svg.appendChild(line);
    wrap.appendChild(svg);
    const dot = el('i', 'dot');
    dot.style.top = ((py(vals[vals.length - 1]) / H) * 100).toFixed(2) + '%';
    wrap.appendChild(dot);
    const ax = el('div', 'spark-ax');
    ax.appendChild(el('span', null, fmtYm(rec.trend[0].ym)));
    ax.appendChild(el('span', 'mx', '最大 ' + sNum(rec.peak)));
    ax.appendChild(el('span', null, fmtYm(rec.trend[rec.trend.length - 1].ym)));
    const box = el('div');
    box.appendChild(wrap);
    box.appendChild(ax);
    return box;
  }

  function renderStock(m, container) {
    const st = m.stock, ui = stockUi(m);
    migrateChecks(m);
    const list = stockFiltered(m);
    const nf = stockFilterCount(m);

    // ---- 上部バー（集計・並び替え・絞り込み）
    const bar = el('div', 'stock-bar');
    const stats = el('div', 'stock-stats');
    const tile = (k, v, cls) => { const d = el('div', 'stile' + (cls ? ' ' + cls : '')); d.appendChild(el('i', null, k)); d.appendChild(el('b', null, v)); return d; };
    const nRows = stockRowSet(m).length;
    stats.appendChild(tile('品番', list.length + (list.length !== nRows ? ' / ' + nRows : '')));
    stats.appendChild(tile('在庫金額', fmtYen(list.reduce((a, x) => a + (x.amount || 0), 0))));
    const done = list.filter((x) => countOf(m, x)).length;
    const prog = tile('実棚入力', done + ' / ' + list.length, 'prog');
    const pbar = el('span', 'pbar'), pfill = el('i');
    pfill.style.width = (list.length ? (done / list.length) * 100 : 0) + '%';
    pbar.appendChild(pfill);
    prog.appendChild(pbar);
    stats.appendChild(prog);
    bar.appendChild(stats);

    const tools = el('div', 'stock-tools');
    const toolBtn = (label, on, fn, extra) => {
      const b = el('button', 'schip' + (on ? ' on' : ''));
      b.appendChild(document.createTextNode(label));
      if (extra) b.appendChild(el('em', null, extra));
      b.appendChild(svgUse('i-chev'));
      b.addEventListener('click', fn);
      return b;
    };
    const sortLabel = (STOCK_SORTS.find((x) => x[0] === ui.sort) || STOCK_SORTS[0])[1];
    tools.appendChild(toolBtn('並び替え', ui.panel === 'sort', () => { ui.panel = ui.panel === 'sort' ? '' : 'sort'; savePrefs(); render(); }, sortLabel));
    tools.appendChild(toolBtn('絞り込み', ui.panel === 'filter', () => { ui.panel = ui.panel === 'filter' ? '' : 'filter'; savePrefs(); render(); }, nf ? String(nf) : ''));
    const quick = (label, key, extra) => {
      const b = el('button', 'schip q' + (ui[key] ? ' on' : ''));
      b.appendChild(document.createTextNode(label));
      if (extra) b.appendChild(el('em', null, extra));
      b.addEventListener('click', () => { ui[key] = !ui[key]; savePrefs(); render(); });
      return b;
    };
    const rptBtn = el('button', 'schip rpt');
    rptBtn.appendChild(svgUse('i-download'));
    rptBtn.appendChild(document.createTextNode('報告資料'));
    rptBtn.addEventListener('click', () => openReport(m));
    tools.appendChild(rptBtn);
    tools.appendChild(quick('未入力のみ', 'unchecked'));
    tools.appendChild(quick('差異あり', 'diffOnly'));
    tools.appendChild(quick('動きなし', 'still', `${STOCK_STILL}か月`));
    if (st.hiddenCount) tools.appendChild(quick('Excel非表示', 'showHidden', ui.showHidden ? '表示中' : '+' + st.hiddenCount));
    bar.appendChild(tools);

    if (ui.panel === 'sort') {
      const row = el('div', 'stock-panel');
      for (const [key, label] of STOCK_SORTS) {
        const b = el('button', 'fchip' + (ui.sort === key ? ' on' : ''));
        b.textContent = label;
        b.addEventListener('click', () => { ui.sort = key; savePrefs(); render(); });
        row.appendChild(b);
      }
      bar.appendChild(row);
    }
    if (ui.panel === 'filter') {
      const box = el('div', 'stock-panel col');
      let any = false;
      for (const [key, label] of STOCK_GROUPS) {
        const seen = new Map();
        for (const r of stockRowSet(m)) { const v = stockRec(m, r)[key] || ''; if (v) seen.set(v, (seen.get(v) || 0) + 1); }
        if (seen.size < 2 || seen.size > 40) continue;
        any = true;
        const grp = el('div', 'sgroup');
        grp.appendChild(el('div', 'sglabel', label));
        const row = el('div', 'srow');
        const sel = ui.f[key] || [];
        for (const [v, n] of Array.from(seen.entries()).sort((a, b) => b[1] - a[1])) {
          const b = el('button', 'fchip' + (sel.indexOf(v) >= 0 ? ' on' : ''));
          b.appendChild(document.createTextNode(v));
          b.appendChild(el('em', null, String(n)));
          b.addEventListener('click', () => {
            const cur = (ui.f[key] || []).slice();
            const i = cur.indexOf(v);
            if (i >= 0) cur.splice(i, 1); else cur.push(v);
            if (cur.length) ui.f[key] = cur; else delete ui.f[key];
            savePrefs(); render();
          });
          row.appendChild(b);
        }
        grp.appendChild(row);
        box.appendChild(grp);
      }
      if (!any) box.appendChild(el('div', 'psub', '絞り込みに使える項目がありません'));
      const foot = el('div', 'srow foot');
      const clr = el('button', 'linkbtn', '絞り込みを解除');
      clr.addEventListener('click', () => { ui.f = {}; ui.unchecked = false; ui.still = false; savePrefs(); render(); });
      foot.appendChild(clr);
      const unc = el('button', 'linkbtn', '実棚の入力をすべて消す');
      unc.addEventListener('click', () => {
        const ct = stockCounts(m), cm2 = stockChecks(m);
        const n = Object.keys(ct).length;
        if (!n) { toast('入力済みの品番はありません'); return; }
        if (!confirm(`実棚の入力 ${n} 件をすべて消します。よろしいですか？`)) return;
        for (const k of Object.keys(ct)) delete ct[k];
        for (const k of Object.keys(cm2)) delete cm2[k];
        savePrefs(); render();
      });
      foot.appendChild(unc);
      box.appendChild(foot);
      bar.appendChild(box);
    }
    container.appendChild(bar);

    // 確認済みチェックの増減を、再描画せずに集計へ反映する
    const sync = () => {
      const cur = list.filter((x) => countOf(m, x)).length;
      const dif = list.filter((x) => { const d = countDiff(m, x); return d !== null && d !== 0; }).length;
      prog.querySelector('b').textContent = cur + ' / ' + list.length;
      pfill.style.width = (list.length ? (cur / list.length) * 100 : 0) + '%';
      setCount(container, (state.query || nf ? `${list.length}件が該当` : `${list.length}件`)
        + (cur ? ` · 入力 ${cur}` : '') + (dif ? ` · 差異 ${dif}` : ''));
    };
    sync();

    // ---- カード一覧（スクロールに合わせて追加描画）
    const scroller = el('div', 'scroller');
    const wrap = el('div', 'stocklist');
    if (st.title) wrap.appendChild(el('div', 'stock-title', st.title));
    if (!list.length) wrap.appendChild(el('div', 'emptystate', state.query || nf ? '該当する品番がありません' : 'データがありません'));
    let pos = 0;
    const CHUNK = 30;
    const sentinel = el('div');
    sentinel.style.height = '1px';
    const io = new IntersectionObserver((en) => { if (en.some((e) => e.isIntersecting)) more(); }, { root: scroller, rootMargin: '800px' });
    let lastModel = null;
    function more() {
      const end = Math.min(list.length, pos + CHUNK);
      const frag = document.createDocumentFragment();
      for (; pos < end; pos++) {
        const rec = list[pos];
        if (ui.sort === 'model') {
          const mo = rec.model || '（機種なし）';
          if (mo !== lastModel) {
            lastModel = mo;
            const n = list.filter((x) => (x.model || '（機種なし）') === mo).length;
            const h = el('div', 'smhead');
            h.appendChild(el('b', null, mo));
            h.appendChild(el('span', null, `${n}品番`));
            frag.appendChild(h);
          }
        }
        frag.appendChild(buildStockCard(m, rec, sync));
      }
      wrap.appendChild(frag);
      if (pos >= list.length) { io.disconnect(); sentinel.remove(); }
    }
    more();
    wrap.appendChild(sentinel);
    scroller.appendChild(wrap);
    container.appendChild(scroller);
    if (pos < list.length) io.observe(sentinel);
  }

  function buildStockCard(m, rec, sync) {
    const st = m.stock;
    const card = el('div', 'scard');

    const head = el('div', 'scard-head');
    const chk = el('button', 'schk');
    chk.setAttribute('aria-label', '帳簿どおりとして確認する');
    chk.title = '帳簿どおり（差異なし）として記録';
    chk.appendChild(svgUse('i-check'));
    chk.addEventListener('click', (e) => {
      e.stopPropagation();
      // ワンタップで「帳簿どおり数えた」。もう一度押すと取り消し
      if (countOf(m, rec)) putCount(m, rec, null);
      else if (rec.qty !== null) putCount(m, rec, { n: rec.qty, b: null, p: null, u: 0, at: Date.now() });
      else { openCount(m, rec, refresh); return; }
      refresh();
    });
    head.appendChild(chk);
    const ttl = el('div', 'ttl');
    // 機種名をいちばん大きく、その下に品番・品名
    ttl.appendChild(el('b', null, rec.model || rec.code || `${rec.r} 行目`));
    const sub = el('span');
    if (rec.model && rec.code) sub.appendChild(el('i', 'cd', rec.code));
    if (rec.name) sub.appendChild(document.createTextNode(rec.name));
    if (sub.childNodes.length) ttl.appendChild(sub);
    head.appendChild(ttl);
    if (rec.kubun) { const bg = el('span', 'kbadge'); bg.dataset.k = rec.kubun; bg.textContent = rec.kubun; head.appendChild(bg); }
    card.appendChild(head);

    const nums = el('div', 'snums');
    const numBox = (k, v, cls) => { const d = el('div', 'snum' + (cls ? ' ' + cls : '')); d.appendChild(el('i', null, k)); d.appendChild(el('b', null, v)); return d; };
    const lastYm = st.months.length ? fmtYm(st.months[st.months.length - 1].ym) : '';
    const qtyBox = numBox(lastYm ? `帳簿在庫（${lastYm}）` : '帳簿在庫', sNum(rec.qty), 'big');
    if (rec.delta) {
      const d = el('span', 'delta' + (rec.delta > 0 ? ' up' : ' down'));
      d.textContent = (rec.delta > 0 ? '+' : '') + sNum(rec.delta);
      qtyBox.appendChild(d);
    }
    nums.appendChild(qtyBox);
    nums.appendChild(numBox('在庫金額', fmtYen(rec.amount), 'big'));
    if (rec.price !== null) nums.appendChild(numBox('単価', fmtYen(rec.price)));
    card.appendChild(nums);

    // 実棚（棚卸）入力の行
    const cnt = el('button', 'scount');
    cnt.addEventListener('click', () => openCount(m, rec, refresh));
    card.appendChild(cnt);

    if (rec.vals.length) {
      const sp = el('div', 'sspark');
      sp.appendChild(stockSpark(rec));
      card.appendChild(sp);
    }

    const tags = el('div', 'stags');
    if (rec.still >= STOCK_STILL) tags.appendChild(el('span', 'tag warn', `${rec.still}か月 動きなし`));
    if (rec.note) tags.appendChild(el('span', 'tag ' + noteTone(rec.note), rec.note));
    if (rec.item) tags.appendChild(el('span', 'tag', rec.item));
    if (tags.childNodes.length) card.appendChild(tags);

    const chips = el('div', 'schips');
    const chip = (k, v) => { if (!v) return; const c = el('span', 'schip-i'); c.appendChild(el('i', null, k)); c.appendChild(document.createTextNode(v)); chips.appendChild(c); };
    chip('担当', rec.staff);
    chip('手配先', rec.supplier);
    chip('管理部署', rec.dept);
    chip('入庫', fmtYmd(rec.inDay));
    chip('出庫', fmtYmd(rec.outDay));
    chip('入数', rec.caseQty ? sNum(parseFloat(rec.caseQty)) : '');
    if (chips.childNodes.length) card.appendChild(chips);

    if (rec.rel.length) {
      const rel = el('div', 'srel');
      rel.appendChild(el('i', null, '関連品番'));
      for (const v of rec.rel) rel.appendChild(el('span', null, v));
      card.appendChild(rel);
    }

    function refresh() {
      const c = countOf(m, rec);
      const d = countDiff(m, rec);
      card.classList.toggle('counted', !!c);
      card.classList.toggle('done', !!c);
      card.classList.toggle('diff', d !== null && d !== 0);
      cnt.innerHTML = '';
      cnt.appendChild(el('i', null, '実棚'));
      if (!c) {
        cnt.appendChild(el('span', 'none', '未入力'));
        cnt.appendChild(el('span', 'go', '数を入力'));
      } else {
        const v = el('div', 'val');
        v.appendChild(el('b', null, sNum(c.n)));
        v.appendChild(el('span', 'u', '個'));
        const lab = countLabel(c);
        if (lab) v.appendChild(el('em', null, `（${lab}）`));
        cnt.appendChild(v);
        if (d !== null) {
          const dv = el('span', 'dv ' + (d > 0 ? 'plus' : d < 0 ? 'minus' : 'zero'));
          dv.textContent = d === 0 ? '一致' : (d > 0 ? '+' : '') + sNum(d);
          cnt.appendChild(dv);
        }
      }
      if (sync) sync();
    }
    refresh();

    const more = el('button', 'smore', '明細を表示');
    const detail = el('div', 'sdetail');
    detail.hidden = true;
    let built = false;
    more.addEventListener('click', () => {
      if (!built) { buildStockDetail(m, rec, detail); built = true; }
      detail.hidden = !detail.hidden;
      more.textContent = detail.hidden ? '明細を表示' : '明細を隠す';
    });
    card.appendChild(more);
    card.appendChild(detail);
    return card;
  }

  function buildStockDetail(m, rec, box) {
    const st = m.stock;
    const kv = el('div', 'sfields');
    const field = (k, v) => { if (v === '' || v === null || v === undefined) return; const f = el('div', 'sfield'); f.appendChild(el('div', 'k', k)); f.appendChild(el('div', 'v', v)); kv.appendChild(f); };
    if (rec.code) field('品番', rec.code);
    if (rec.name) field('品名', rec.name);
    if (rec.model) field('代表機種', rec.model);
    if (rec.customer) field('客先', rec.customer);
    if (rec.avg !== null && rec.avg !== rec.qty) field('平均確認', sNum(rec.avg));
    if (rec.total !== null) field('推移の合計', sNum(rec.total));
    { const bd = bundleOf(rec); if (bd.unit > 0) field(`1${bd.word}の個数`, sNum(bd.unit) + ' 個'); }
    { const c = countOf(m, rec); if (c) field('実棚を入力した日時', fmtDateTime(c.at)); }
    for (const h of st.extra) { const v = m.text(m.cell(rec.r, h.c)); if (v) field(h.text, v); }
    field('Excel の行', String(rec.r) + ' 行目');
    if (kv.childNodes.length) box.appendChild(kv);

    const tbl = el('div', 'strend');
    tbl.appendChild(el('div', 'k', '在庫推移'));
    const grid = el('div', 'sgrid');
    for (const t of rec.trend) {
      const cell = el('div', 'sg' + (t.v ? '' : ' zero'));
      cell.appendChild(el('i', null, fmtYm(t.ym)));
      cell.appendChild(el('b', null, t.v === null ? '—' : sNum(t.v)));
      grid.appendChild(cell);
    }
    tbl.appendChild(grid);
    box.appendChild(tbl);
  }


  // ---------------------------------------------------------------- 実棚（棚卸）入力
  // 箱（パッキンケース等）は 1 綴り = 10 個 が既定。ほかは入数をまとめ単位に使う。
  const BOX_RE = /PACKING[\s-]*CASE|CARTON|カートン|ｶｰﾄﾝ|ダンボール|ﾀﾞﾝﾎﾞｰﾙ|段ボール|外箱|化粧箱|\bBOX\b|ケース|ｹｰｽ/i;
  const BOX_UNIT = 10;

  function isBoxItem(rec) { return BOX_RE.test(rec.name || '') || BOX_RE.test(rec.model || ''); }
  /** まとめ単位（0 なら個数のみ）と、その呼び名。 */
  function bundleOf(rec) {
    if (isBoxItem(rec)) return { unit: BOX_UNIT, word: '綴り' };
    const cs = parseFloat(rec.caseQty);
    if (Number.isFinite(cs) && cs > 1) return { unit: Math.round(cs), word: 'ケース' };
    return { unit: 0, word: 'まとめ' };
  }

  function stockCounts(m) {
    const f = state.fileMeta ? state.fileMeta.name : '-';
    const byFile = state.counts[f] || (state.counts[f] = {});
    return byFile[m.sheet.name] || (byFile[m.sheet.name] = {});
  }
  /** v1.7 までの「確認済み」を「帳簿どおり数えた」として引き継ぐ。 */
  function migrateChecks(m) {
    const cm = stockChecks(m), ct = stockCounts(m);
    let n = 0;
    for (const k of Object.keys(cm)) {
      if (ct[k]) continue;
      const r = m.stock.allRows.map((x) => stockRec(m, x)).find((x) => checkKey(x) === k);
      if (!r || r.qty === null) continue;
      ct[k] = { n: r.qty, b: null, p: null, u: 0, at: cm[k] };
      n++;
    }
    if (n) savePrefs();
  }
  const countOf = (m, rec) => stockCounts(m)[checkKey(rec)] || null;
  function putCount(m, rec, val) {
    const ct = stockCounts(m), k = checkKey(rec);
    if (val === null) delete ct[k]; else ct[k] = val;
    savePrefs();
  }
  const countDiff = (m, rec) => { const c = countOf(m, rec); return c && rec.qty !== null ? c.n - rec.qty : null; };

  /** 表示用に「53 個（5綴り+3）」の形をつくる。 */
  function countLabel(c) {
    if (!c) return '';
    if (c.u > 0 && (c.b || c.p)) return `${c.b || 0}${c.uw || '綴り'}` + (c.p ? ` + ${c.p}` : '');
    return '';
  }

  // ---------------------------------------------------------------- 入力パネル
  let cntCtx = null;
  /** 小数で数える単位（Kg・m など）。 */
  const DEC_UNIT_RE = /^(kg|g|m|cm|mm|l|ml|cc|リットル|kl)$/i;
  const unitNorm = (u) => String(u || '').normalize('NFKC').trim();
  function openCount(m, rec, onSaved, next) {
    const tana = !!rec.tana;
    const c = tana ? tanaCount(m, rec) : countOf(m, rec);
    const dec = tana && DEC_UNIT_RE.test(unitNorm(rec.unit));
    const bd = dec ? { unit: 0, word: 'まとめ' } : bundleOf(rec);
    const unit = c && c.u ? c.u : bd.unit;
    const uw = tana ? (rec.unit && !/^[-－ー]$/.test(rec.unit) ? rec.unit : '') : '個';
    cntCtx = { m, rec, onSaved, next: next || null, word: bd.word, unit, b: c && c.b != null ? c.b : 0, p: 0, prev: c ? c.n : null, dec, uw, tana };
    if (c) {
      if (c.u > 0 && c.b != null) { cntCtx.b = c.b; cntCtx.p = c.p || 0; }
      else { cntCtx.b = unit > 0 ? Math.floor(c.n / unit) : 0; cntCtx.p = unit > 0 ? c.n - cntCtx.b * unit : c.n; }
    }
    $('cntName').textContent = rec.model || rec.code || `${rec.r} 行目`;
    $('cntSub').textContent = (tana ? [rec.code, rec.name, [rec.dept, rec.shelf ? '棚 ' + rec.shelf : ''].filter(Boolean).join(' ')] : [rec.code, rec.name]).filter(Boolean).join(' · ');
    $('cntBook').textContent = rec.qty === null ? '—' : sNum(rec.qty) + ' ' + uw;
    $('cntPrev').hidden = cntCtx.prev === null;
    $('cntPrev').textContent = cntCtx.prev === null ? '' : `前の値 ${sNum(cntCtx.prev)}`;
    for (const id of ['cntPieceU', 'cntTotalU']) $(id).textContent = uw;
    const pc = $('cntPiece');
    pc.setAttribute('inputmode', dec ? 'decimal' : 'numeric');
    pc.step = dec ? 'any' : '1';
    $('cntWhyBox').hidden = !tana;
    $('cntWhy').value = tana ? ((c && c.why) || rec.xlReason || '') : '';
    $('cntNext').hidden = !cntCtx.next;
    renderCount();
    openPanel('cnt', 'cntBg');
  }
  function cntTotal() { const x = cntCtx; const t = x.unit > 0 ? x.b * x.unit + x.p : x.p; return x.dec ? Math.round(t * 1000) / 1000 : t; }
  function renderCount() {
    const x = cntCtx;
    if (!x) return;
    const on = x.unit > 0;
    $('cntBundleRow').hidden = !on;
    $('cntUnitBox').hidden = !on;
    $('cntBundleLbl').textContent = x.word;
    $('cntBundleUnit').textContent = on ? `× ${x.unit}${x.uw || '個'}` : '';
    $('cntUnitWord').textContent = x.word;
    $('cntPieceLbl').textContent = on ? '端数' : '数量';
    if (document.activeElement !== $('cntBundle')) $('cntBundle').value = x.b;
    if (document.activeElement !== $('cntPiece')) $('cntPiece').value = x.p;
    $('cntUnit').value = x.unit || '';
    const t = cntTotal();
    $('cntTotal').textContent = sNum(t);
    const d = x.rec.qty === null ? null : Math.round((t - x.rec.qty) * 1000) / 1000;
    const em = $('cntDiff');
    em.className = d === null ? '' : d > 0 ? 'plus' : d < 0 ? 'minus' : 'zero';
    em.textContent = d === null ? '' : d === 0 ? '帳簿と一致' : `差異 ${d > 0 ? '+' : ''}${sNum(d)}`;
    if (x.tana) {
      $('cntWhyBox').classList.toggle('need', d !== null && d !== 0);
      const amt = d && x.rec.price ? d * x.rec.price : 0;
      $('cntWhyAmt').textContent = amt ? `差異金額 ${yenSigned(amt)}` : '';
    }
    $('cntClear').hidden = !countOf(x.m, x.rec);
  }
  /** 合計個数から綴り数と端数を割り出して入れ直す。 */
  function setCntTotal(n) {
    const x = cntCtx;
    if (!x) return;
    n = Math.max(0, x.dec ? Math.round(n * 1000) / 1000 : Math.round(n));
    if (x.unit > 0) { x.b = Math.floor(n / x.unit); x.p = n - x.b * x.unit; }
    else { x.b = 0; x.p = n; }
    $('cntBundle').blur(); $('cntPiece').blur();
    renderCount();
  }
  function cntStep(which, d) {
    const x = cntCtx;
    if (which === 'bundle') x.b = Math.max(0, (x.b || 0) + d);
    else x.p = Math.max(0, Math.round(((x.p || 0) + d) * 1000) / 1000);
    $('cntBundle').blur(); $('cntPiece').blur();
    renderCount();
  }
  function saveCount(goNext) {
    const x = cntCtx;
    if (!x) return;
    const t = cntTotal();
    const val = { n: t, b: x.unit > 0 ? x.b : null, p: x.unit > 0 ? x.p : null, u: x.unit || 0, uw: x.word, at: Date.now() };
    if (x.tana) { const w = $('cntWhy').value.trim(); if (w) val.why = w; }
    putCount(x.m, x.rec, val);
    if (x.onSaved) x.onSaved();
    cntCtx = null;
    // 「保存して次へ」はパネルを閉じずに、次の品目の内容へ入れ替える
    if (goNext === true && x.next) { $('cntBundle').blur(); $('cntPiece').blur(); x.next(); return; }
    closePanel('cnt', 'cntBg');
  }

  // ---------------------------------------------------------------- 報告資料
  function stocktakeStats(m, list) {
    const s = { n: list.length, done: 0, todo: 0, diff: 0, book: 0, real: 0, bookAmt: 0, realAmt: 0, boxes: 0, boxBundles: 0, boxPieces: 0 };
    for (const rec of list) {
      const c = countOf(m, rec);
      const price = rec.price || 0;
      s.book += rec.qty || 0;
      s.bookAmt += rec.amount !== null && rec.amount !== undefined ? rec.amount : (rec.qty || 0) * price;
      if (!c) { s.todo++; continue; }
      s.done++;
      s.real += c.n;
      s.realAmt += c.n * price;
      if (rec.qty !== null && c.n !== rec.qty) s.diff++;
      if (isBoxItem(rec)) {
        s.boxes++;
        const u = c.u || BOX_UNIT;
        s.boxBundles += Math.floor(c.n / u);
        s.boxPieces += c.n;
      }
    }
    s.diffAmt = s.realAmt - list.reduce((a, r) => a + (countOf(m, r) ? (r.qty || 0) * (r.price || 0) : 0), 0);
    return s;
  }

  function openReport(m) {
    const list = stockFiltered(m);
    const s = stocktakeStats(m, list);
    const box = $('rptSum');
    box.innerHTML = '';
    const row = (k, v, cls) => { const d = el('div', 'r' + (cls ? ' ' + cls : '')); d.appendChild(el('span', null, k)); d.appendChild(el('b', null, v)); box.appendChild(d); };
    const head = (t) => { const d = el('div', 'r head'); d.appendChild(el('span', null, t)); box.appendChild(d); };
    head('棚卸の進捗');
    row('対象の品番', `${s.n} 件`);
    row('入力済み', `${s.done} 件`);
    row('未入力', `${s.todo} 件`, s.todo ? 'warn' : '');
    row('帳簿と差異あり', `${s.diff} 件`, s.diff ? 'warn' : '');
    head('数量');
    row('帳簿在庫の合計', `${sNum(s.book)} 個`);
    row('実棚の合計（入力分）', `${sNum(s.real)} 個`);
    if (s.boxes) {
      head(`箱（${s.boxes} 品番）`);
      row('綴り数の合計', `${sNum(s.boxBundles)} 綴り`);
      row('個数の合計', `${sNum(s.boxPieces)} 個`);
    }
    head('金額');
    row('帳簿金額の合計', fmtYen(s.bookAmt));
    row('実棚金額（入力分）', fmtYen(s.realAmt));
    row('差異金額', (s.diffAmt > 0 ? '+' : '') + fmtYen(s.diffAmt), s.diffAmt ? 'warn' : '');
    $('rptNote').textContent = (stockFilterCount(m) || state.query)
      ? '※ いま絞り込んでいる品番だけが対象です。すべて出すには絞り込みを解除してください。'
      : '※ 元の Excel ファイルは変更していません。';
    rptCtx = { m, list, s };
    $('rptTitle').textContent = '棚卸の報告資料';
    $('rptSheet').hidden = true;
    openPanel('rpt', 'rptBg');
  }
  let rptCtx = null;

  async function buildStocktakeXlsx(m, list, s) {
    const H = (v) => ({ v, s: 1 });
    const stamp = fmtDateTime(Date.now());
    const file = state.fileMeta ? state.fileMeta.name : '';
    const title = m.stock.title || m.sheet.name;
    const rows = [
      [{ v: `棚卸結果 ${title}（${s.done}/${s.n} 件入力）`, s: 6 }],
      [{ v: `元ファイル: ${file}   作成: ${stamp}   ※元ファイルは変更していません`, s: 3 }],
      [],
      ['No', '代表機種', '品番', '品名', '区分', '担当', '手配先', '単位', '1単位の個数',
       '綴り/ケース数', '端数', '実棚(個)', '帳簿(個)', '差異(個)', '単価', '帳簿金額', '実棚金額', '差異金額', '状態', '備考'].map(H),
    ];
    list.forEach((rec, i) => {
      const c = countOf(m, rec);
      const bd = bundleOf(rec);
      const unit = c && c.u ? c.u : bd.unit;
      const price = rec.price || 0;
      const book = rec.qty === null ? null : rec.qty;
      const real = c ? c.n : null;
      const d = c && book !== null ? c.n - book : null;
      const bookAmt = rec.amount !== null && rec.amount !== undefined ? rec.amount : (book || 0) * price;
      rows.push([
        i + 1, rec.model, rec.code, rec.name, rec.kubun, rec.staff, rec.supplier,
        unit > 0 ? (isBoxItem(rec) ? '綴り' : 'ケース') : '個', unit > 0 ? unit : null,
        c && c.b != null ? c.b : (c && unit > 0 ? Math.floor(c.n / unit) : null),
        c && c.p != null ? c.p : (c && unit > 0 ? c.n - Math.floor(c.n / unit) * unit : null),
        real === null ? null : { v: real, s: 2 }, book, d === null ? null : { v: d, s: 4 },
        price, Math.round(bookAmt), real === null ? null : Math.round(real * price),
        d === null ? null : Math.round(d * price),
        c ? (d === 0 ? '一致' : '差異') : '未入力', rec.note,
      ]);
    });
    const sum = [
      [{ v: '棚卸サマリー', s: 6 }],
      [{ v: `${title}   元ファイル: ${file}   作成: ${stamp}`, s: 3 }],
      [],
      ['項目', '値'].map(H),
      ['対象の品番', s.n], ['入力済み', s.done], ['未入力', s.todo], ['帳簿と差異あり', s.diff],
      [], ['帳簿在庫の合計(個)', s.book], ['実棚の合計(個)', s.real],
      [], ['箱の品番数', s.boxes], ['箱の綴り合計', s.boxBundles], ['箱の個数合計', s.boxPieces],
      [], ['帳簿金額の合計', Math.round(s.bookAmt)], ['実棚金額(入力分)', Math.round(s.realAmt)], ['差異金額', Math.round(s.diffAmt)],
    ];
    return XlsxWrite.build([
      { name: '棚卸結果', cols: [5, 13, 16, 26, 6, 10, 14, 7, 11, 13, 7, 10, 10, 9, 9, 11, 11, 10, 8, 18], rows, freeze: 4, filter: true, filterRange: `A4:T${rows.length}` },
      { name: 'サマリー', cols: [24, 16], rows: sum, freeze: 4 },
    ]);
  }

  function stocktakeMailText(m, s) {
    const file = state.fileMeta ? state.fileMeta.name : '在庫一覧';
    const L = [];
    L.push(`「${file}」の棚卸結果をお送りします。`);
    L.push('');
    L.push(`対象の品番: ${s.n} 件（入力済み ${s.done} / 未入力 ${s.todo}）`);
    L.push(`帳簿と差異あり: ${s.diff} 件`);
    L.push(`帳簿在庫の合計: ${sNum(s.book)} 個 / 実棚の合計: ${sNum(s.real)} 個`);
    if (s.boxes) L.push(`箱: ${s.boxes} 品番 / ${sNum(s.boxBundles)} 綴り（${sNum(s.boxPieces)} 個）`);
    L.push(`帳簿金額: ${fmtYen(s.bookAmt)} / 実棚金額: ${fmtYen(s.realAmt)} / 差異 ${s.diffAmt > 0 ? '+' : ''}${fmtYen(s.diffAmt)}`);
    L.push('');
    L.push('詳細は添付の Excel「棚卸結果」をご確認ください。');
    L.push('※ 元のファイルは変更していません。Order View から送信。');
    return L.join('\n');
  }

  async function shareStocktake(mode) {
    if (!rptCtx) return;
    const { m, list, s } = rptCtx;
    try {
      const d = new Date();
      const p2 = (n) => String(n).padStart(2, '0');
      const fname = `棚卸結果_${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}_${p2(d.getHours())}${p2(d.getMinutes())}.xlsx`;
      const subject = `【棚卸】${m.stock.title || m.sheet.name} ${s.done}/${s.n}件（${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}）`;
      const body = stocktakeMailText(m, s);
      overlay(true, 'Excel を作成中…', 60);
      const blob = await buildStocktakeXlsx(m, list, s);
      overlay(false);
      const f = new File([blob], fname, { type: blob.type });
      if (NATIVE) {
        await nativeDeliver(blob, fname, mode, subject, body);
        return;
      }
      if (mode === 'share' && navigator.share && navigator.canShare && navigator.canShare({ files: [f] })) {
        await navigator.share({ files: [f], title: subject, text: body });
        return;
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = fname; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
      if (mode === 'share') {
        toast('この端末では共有できないため Excel を保存しました。メールに添付してください');
        location.href = `mailto:?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
      } else toast('Excel を保存しました');
    } catch (err) {
      overlay(false);
      if (err && err.name === 'AbortError') return;
      console.error(err);
      toast('作成に失敗しました: ' + (err && err.message ? err.message : err), true);
    }
  }


  // ---------------------------------------------------------------- 棚卸表（品目 × 部門 × 棚番）
  // 基幹システムから出した棚卸表（※ / 部門コード / 部門名称 / 棚番 / 品番 / 在庫数量（当月） /
  // 実棚値(合計) / 差異 / 対象 / 差異理由 …）を、倉庫・棚番ごとに数えやすく並べる。
  const TANA_SORTS = [['loc', '棚番順'], ['code', '品番順'], ['model', '機種順'], ['amount', '金額順'], ['qty', '在庫数順'], ['diff', '差異金額順'], ['sheet', 'Excel順']];
  const TANA_GROUPS = [['cat', '品目'], ['staff', '担当者'], ['supplier', '手配先'], ['unit', '単位']];
  const TANA_ALL = '*all*';
  const NO_SHELF = '（棚番なし）';
  const tNorm = (t) => String(t == null ? '' : t).normalize('NFKC').replace(/\s+/g, '');

  function detectTana(m) {
    const s = m.sheet;
    let hr = 0;
    for (let r = 1; r <= Math.min(10, s.maxRow) && !hr; r++) {
      const row = s.cells[r];
      if (!row) continue;
      let book = false, real = false, code = false;
      for (let c = 1; c < row.length; c++) {
        const cl = row[c];
        if (!cl || cl.t !== 's') continue;
        const t = tNorm(cl.v);
        if (/在庫数量\(当月\)|^当月在庫|^帳簿在庫/.test(t)) book = true;
        if (/^実棚/.test(t)) real = true;
        if (t === '品番') code = true;
      }
      if (book && real && code) hr = r;
    }
    if (!hr) return null;
    const heads = [];
    for (let c = 1; c <= s.maxCol; c++) heads.push({ c, text: tNorm(m.text(m.cell(hr, c))) });
    const pick = (...res) => { for (const re of res) { const h = heads.find((x) => x.text && re.test(x.text)); if (h) return h.c; } return 0; };
    const t = {
      hr, heads,
      key: pick(/^※$/, /^キー$/),
      cat: pick(/^品目名称$/, /品目名/),
      catCode: pick(/^品目1$/, /^品目コード$/, /^品目CD$/i, /^品目$/),
      deptCode: pick(/^部門コード$/, /部門CD/i),
      dept: pick(/^部門名称$/, /^部門名/, /倉庫/),
      shelf: pick(/^棚番$/, /棚番|ロケーション/),
      code: pick(/^品番$/),
      ext: pick(/^外部コード$/),
      model: pick(/^代表機種$/, /機種/),
      name: pick(/^正規品名$/, /^品名$/, /品名/),
      unit: pick(/^単位$/),
      price: pick(/^評価単価$/, /単価/),
      staff: pick(/^担当者名$/, /担当者/),
      supplier: pick(/^手配先名$/, /手配先名/),
      prev: pick(/在庫数量\(前月\)/),
      inQ: pick(/^入庫数量/),
      outQ: pick(/^出庫数量/),
      book: pick(/在庫数量\(当月\)/, /^当月在庫/, /^帳簿在庫/),
      real: pick(/^実棚値/, /^実棚/),
      target: pick(/^対象$/),
      reason: pick(/差異理由/),
      cache: new Map(),
    };
    // 実棚値・対象・差異理由より右にある見出しつきの列は、数えた人・場所ごとの記入欄（生産管理1 など）
    const base = Math.max(t.real, t.target, t.reason, pick(/^差異\(金額\)/), pick(/^差異\(数量\)/));
    t.countCols = heads.filter((h) => h.c > base && h.text && !m.hiddenCol(h.c)).map((h) => ({ c: h.c, text: h.text }));
    t.rows = [];
    t.allRows = [];
    for (let r = hr + 1; r <= s.maxRow; r++) {
      if (!m.rowHasValue[r] || !m.has(r, t.code)) continue;
      t.allRows.push(r);
      if (!m.hiddenRow(r)) t.rows.push(r);
    }
    if (!t.allRows.length) return null;
    t.hiddenCount = t.allRows.length - t.rows.length;
    // 部門（倉庫）の一覧
    const depts = new Map();
    let nTarget = 0;
    for (const r of t.allRows) {
      const rec = tanaRec(m, r, t);
      if (rec.target) nTarget++;
      let d = depts.get(rec.dept);
      if (!d) depts.set(rec.dept, (d = { name: rec.dept, code: rec.deptCode, n: 0, nt: 0 }));
      d.n++;
      if (rec.target) d.nt++;
    }
    t.depts = Array.from(depts.values()).sort((a, b) => String(a.code).localeCompare(String(b.code), 'ja'));
    t.nTarget = nTarget;
    return t;
  }

  function tanaRec(m, r, tt) {
    const t = tt || m.tana;
    let rec = t.cache.get(r);
    if (rec) return rec;
    const txt = (c) => (c ? m.text(m.cell(r, c)).trim() : '');
    const num = (c) => stockNum(m, r, c);
    let xl = null;
    const xlPlaces = [];
    for (const h of t.countCols) { const v = num(h.c); if (v !== null) { xl = (xl || 0) + v; xlPlaces.push({ name: h.text, v }); } }
    rec = {
      r, tana: true,
      key: txt(t.key) || 'r' + r,
      cat: txt(t.cat), catCode: txt(t.catCode), deptCode: txt(t.deptCode), dept: txt(t.dept) || '（部門なし）', shelf: txt(t.shelf),
      code: txt(t.code), ext: txt(t.ext), model: txt(t.model), name: txt(t.name), unit: txt(t.unit),
      price: num(t.price), staff: txt(t.staff), supplier: txt(t.supplier),
      prev: num(t.prev), inQ: num(t.inQ), outQ: num(t.outQ), qty: num(t.book),
      xlReal: xl, xlPlaces, target: !!txt(t.target), xlReason: txt(t.reason), caseQty: '',
    };
    rec.amount = rec.qty !== null && rec.price !== null ? rec.qty * rec.price : null;
    t.cache.set(r, rec);
    return rec;
  }

  /** アプリで入力した実棚。無ければ Excel の記入欄（生産管理1 など）に入っている値。 */
  function tanaCount(m, rec) {
    const c = countOf(m, rec);
    if (c) return c;
    if (rec.xlReal !== null) return { n: rec.xlReal, xl: true, why: rec.xlReason, u: 0, places: rec.xlPlaces.map((x) => ({ name: x.name, mode: 'pc', lots: 0, lot: 0, pcs: x.v })) };
    return null;
  }
  function tanaDiff(m, rec) {
    const c = tanaCount(m, rec);
    return c && rec.qty !== null ? Math.round((c.n - rec.qty) * 1000) / 1000 : null;
  }

  function tanaUi(m) {
    const k = 'tana:' + m.sheet.name;
    let u = state.stockUi[k];
    if (!u) {
      // 「対象」に印がある棚卸表は、最初は対象の品目だけを出す
      u = state.stockUi[k] = { sort: 'loc', f: {}, targetOnly: m.tana.nTarget > 0, dept: TANA_ALL, shelf: TANA_ALL };
    }
    if (!u.f) u.f = {};
    return u;
  }
  function tanaBase(m) {
    const t = m.tana, ui = tanaUi(m);
    let list = (ui.excelOnly ? t.rows : t.allRows).map((r) => tanaRec(m, r));
    if (ui.targetOnly && t.nTarget) list = list.filter((x) => x.target);
    if (ui.dept !== TANA_ALL) list = list.filter((x) => x.dept === ui.dept);
    return list;
  }
  function tanaFiltered(m) {
    const ui = tanaUi(m);
    let list = tanaBase(m);
    if (ui.shelf !== TANA_ALL) list = list.filter((x) => (x.shelf || NO_SHELF) === ui.shelf);
    if (ui.inStock) list = list.filter((x) => (x.qty || 0) !== 0 || (x.prev || 0) !== 0 || (x.inQ || 0) !== 0 || (x.outQ || 0) !== 0);
    for (const [key] of TANA_GROUPS) {
      const sel = ui.f[key];
      if (sel && sel.length) list = list.filter((x) => sel.indexOf(x[key] || '') >= 0);
    }
    if (state.query) list = list.filter((x) => rowMatches(m, x.r));
    if (ui.unchecked) list = list.filter((x) => !tanaCount(m, x));
    if (ui.diffOnly) list = list.filter((x) => { const d = tanaDiff(m, x); return d !== null && d !== 0; });
    const n = (v) => (v === null || v === undefined ? -Infinity : v);
    const byCode = (a, b) => a.code.localeCompare(b.code, 'ja');
    if (ui.sort === 'loc') {
      list.sort((a, b) => a.deptCode.localeCompare(b.deptCode, 'ja') || a.dept.localeCompare(b.dept, 'ja')
        || (!a.shelf - !b.shelf) || a.shelf.localeCompare(b.shelf, 'ja', { numeric: true }) || byCode(a, b));
    } else if (ui.sort === 'code') list.sort((a, b) => byCode(a, b) || a.deptCode.localeCompare(b.deptCode, 'ja'));
    else if (ui.sort === 'model') list.sort((a, b) => (a.model || '￿').localeCompare(b.model || '￿', 'ja') || byCode(a, b));
    else if (ui.sort === 'amount') list.sort((a, b) => n(b.amount) - n(a.amount));
    else if (ui.sort === 'qty') list.sort((a, b) => n(b.qty) - n(a.qty));
    else if (ui.sort === 'diff') {
      const dv = (x) => { const d = tanaDiff(m, x); return d === null ? -1 : Math.abs(d * (x.price || 0)) + (d ? 1e-6 : 0); };
      list.sort((a, b) => dv(b) - dv(a));
    }
    return list;
  }
  function tanaFilterCount(m) {
    const ui = tanaUi(m);
    let n = 0;
    for (const [key] of TANA_GROUPS) if (ui.f[key] && ui.f[key].length) n++;
    for (const k of ['unchecked', 'diffOnly', 'inStock', 'excelOnly']) if (ui[k]) n++;
    if (ui.dept !== TANA_ALL) n++;
    if (ui.shelf !== TANA_ALL) n++;
    return n;
  }
  const qtyU = (v, u) => (v === null || v === undefined ? '—' : sNum(v) + (u && !/^[-－ー]$/.test(u) ? ' ' + u : ''));

  function renderTana(m, container) {
    const t = m.tana, ui = tanaUi(m);
    if (ui.dept !== TANA_ALL && !t.depts.some((d) => d.name === ui.dept)) ui.dept = TANA_ALL;
    const list = tanaFiltered(m);
    const nf = tanaFilterCount(m);

    // ---- 上部バー
    const bar = el('div', 'stock-bar');
    const stats = el('div', 'stock-stats');
    const tile = (k, v, cls) => { const d = el('div', 'stile' + (cls ? ' ' + cls : '')); d.appendChild(el('i', null, k)); d.appendChild(el('b', null, v)); return d; };
    const base = tanaBase(m);
    stats.appendChild(tile('品目', list.length + (list.length !== base.length ? ' / ' + base.length : '')));
    const amtTile = tile('帳簿金額', '');
    stats.appendChild(amtTile);
    const prog = tile('実棚入力', '', 'prog');
    const pbar = el('span', 'pbar'), pfill = el('i');
    pbar.appendChild(pfill);
    prog.appendChild(pbar);
    stats.appendChild(prog);
    bar.appendChild(stats);

    // 倉庫（部門）と棚番の選択
    const loc = el('div', 'tana-loc');
    const mkSel = (label, opts, cur, onChange) => {
      const w = el('label', 'tsel' + (cur !== TANA_ALL ? ' on' : ''));
      w.appendChild(el('i', null, label));
      const sel = el('select');
      for (const [v, text] of opts) { const o = el('option', null, text); o.value = v; if (v === cur) o.selected = true; sel.appendChild(o); }
      sel.addEventListener('change', () => onChange(sel.value));
      w.appendChild(sel);
      w.appendChild(svgUse('i-chev'));
      return w;
    };
    const tgt = ui.targetOnly && t.nTarget;
    const deptOpts = [[TANA_ALL, `すべての部門（${tgt ? t.nTarget : t.allRows.length}）`]];
    for (const d of t.depts) { const n = tgt ? d.nt : d.n; if (n) deptOpts.push([d.name, `${d.code ? d.code + ' ' : ''}${d.name}（${n}）`]); }
    loc.appendChild(mkSel('部門・倉庫', deptOpts, ui.dept, (v) => { ui.dept = v; ui.shelf = TANA_ALL; savePrefs(); render(); }));
    const shelves = new Map();
    for (const x of base) { const k = x.shelf || NO_SHELF; shelves.set(k, (shelves.get(k) || 0) + 1); }
    if (ui.shelf !== TANA_ALL && !shelves.has(ui.shelf)) ui.shelf = TANA_ALL;
    const shelfOpts = [[TANA_ALL, `すべての棚（${shelves.size}）`]].concat(
      Array.from(shelves.entries()).sort((a, b) => (a[0] === NO_SHELF) - (b[0] === NO_SHELF) || a[0].localeCompare(b[0], 'ja', { numeric: true }))
        .map(([k, n]) => [k, `${k}（${n}）`]));
    loc.appendChild(mkSel('棚番', shelfOpts, ui.shelf, (v) => { ui.shelf = v; savePrefs(); render(); }));
    bar.appendChild(loc);

    const tools = el('div', 'stock-tools');
    const toolBtn = (label, on, fn, extra) => {
      const b = el('button', 'schip' + (on ? ' on' : ''));
      b.appendChild(document.createTextNode(label));
      if (extra) b.appendChild(el('em', null, extra));
      b.appendChild(svgUse('i-chev'));
      b.addEventListener('click', fn);
      return b;
    };
    const quick = (label, key, extra) => {
      const b = el('button', 'schip q' + (ui[key] ? ' on' : ''));
      b.appendChild(document.createTextNode(label));
      if (extra) b.appendChild(el('em', null, extra));
      b.addEventListener('click', () => { ui[key] = !ui[key]; savePrefs(); render(); });
      return b;
    };
    const rptBtn = el('button', 'schip rpt');
    rptBtn.appendChild(svgUse('i-download'));
    rptBtn.appendChild(document.createTextNode('資料'));
    rptBtn.addEventListener('click', () => openTanaReport(m));
    tools.appendChild(rptBtn);
    const sortLabel = (TANA_SORTS.find((x) => x[0] === ui.sort) || TANA_SORTS[0])[1];
    tools.appendChild(toolBtn('並び替え', ui.panel === 'sort', () => { ui.panel = ui.panel === 'sort' ? '' : 'sort'; savePrefs(); render(); }, sortLabel));
    const nGroup = TANA_GROUPS.filter(([k]) => ui.f[k] && ui.f[k].length).length;
    tools.appendChild(toolBtn('絞り込み', ui.panel === 'filter', () => { ui.panel = ui.panel === 'filter' ? '' : 'filter'; savePrefs(); render(); }, nGroup ? String(nGroup) : ''));
    if (t.nTarget) tools.appendChild(quick('対象のみ', 'targetOnly', String(t.nTarget)));
    tools.appendChild(quick('未入力のみ', 'unchecked'));
    tools.appendChild(quick('差異あり', 'diffOnly'));
    tools.appendChild(quick('在庫・動きあり', 'inStock'));
    // Excel でオートフィルターを掛けたまま保存されていても、棚卸では全行を出す（押すと Excel の表示どおり）
    if (t.hiddenCount) tools.appendChild(quick('Excelの絞り込みどおり', 'excelOnly', String(t.rows.length)));
    bar.appendChild(tools);

    if (ui.panel === 'sort') {
      const row = el('div', 'stock-panel');
      for (const [key, label] of TANA_SORTS) {
        const b = el('button', 'fchip' + (ui.sort === key ? ' on' : ''));
        b.textContent = label;
        b.addEventListener('click', () => { ui.sort = key; savePrefs(); render(); });
        row.appendChild(b);
      }
      bar.appendChild(row);
    }
    if (ui.panel === 'filter') {
      const box = el('div', 'stock-panel col');
      let any = false;
      for (const [key, label] of TANA_GROUPS) {
        const seen = new Map();
        for (const x of base) { const v = x[key] || ''; if (v) seen.set(v, (seen.get(v) || 0) + 1); }
        if (seen.size < 2) continue;
        any = true;
        const grp = el('div', 'sgroup');
        grp.appendChild(el('div', 'sglabel', label + (seen.size > 40 ? `（多い順 40 / ${seen.size}）` : '')));
        const row = el('div', 'srow');
        const sel = ui.f[key] || [];
        const entries = Array.from(seen.entries()).sort((a, b) => b[1] - a[1]);
        const shown = entries.slice(0, 40);
        for (const v of sel) if (!shown.some((e) => e[0] === v)) shown.push([v, seen.get(v) || 0]);
        for (const [v, n] of shown) {
          const b = el('button', 'fchip' + (sel.indexOf(v) >= 0 ? ' on' : ''));
          b.appendChild(document.createTextNode(v));
          b.appendChild(el('em', null, String(n)));
          b.addEventListener('click', () => {
            const cur = (ui.f[key] || []).slice();
            const i = cur.indexOf(v);
            if (i >= 0) cur.splice(i, 1); else cur.push(v);
            if (cur.length) ui.f[key] = cur; else delete ui.f[key];
            savePrefs(); render();
          });
          row.appendChild(b);
        }
        grp.appendChild(row);
        box.appendChild(grp);
      }
      if (!any) box.appendChild(el('div', 'psub', '絞り込みに使える項目がありません'));
      const foot = el('div', 'srow foot');
      const clr = el('button', 'linkbtn', '絞り込みを解除');
      clr.addEventListener('click', () => { ui.f = {}; ui.unchecked = false; ui.diffOnly = false; ui.inStock = false; ui.dept = TANA_ALL; ui.shelf = TANA_ALL; savePrefs(); render(); });
      foot.appendChild(clr);
      const unc = el('button', 'linkbtn', '実棚の入力をすべて消す');
      unc.addEventListener('click', () => {
        const ct = stockCounts(m);
        const n = Object.keys(ct).length;
        if (!n) { toast('アプリで入力した実棚はありません'); return; }
        if (!confirm(`アプリで入力した実棚 ${n} 件をすべて消します（元の Excel の値は残ります）。よろしいですか？`)) return;
        for (const k of Object.keys(ct)) delete ct[k];
        savePrefs(); render();
      });
      foot.appendChild(unc);
      box.appendChild(foot);
      bar.appendChild(box);
    }
    container.appendChild(bar);

    // 入力の増減を、再描画せずに集計へ反映する
    const sync = () => {
      let cur = 0, dif = 0, amt = 0;
      for (const x of list) {
        amt += x.amount || 0;
        if (tanaCount(m, x)) cur++;
        const d = tanaDiff(m, x);
        if (d !== null && d !== 0) dif++;
      }
      amtTile.querySelector('b').textContent = fmtYen(amt);
      prog.querySelector('b').textContent = cur + ' / ' + list.length;
      pfill.style.width = (list.length ? (cur / list.length) * 100 : 0) + '%';
      setCount(container, (state.query || nf ? `${list.length}件が該当` : `${list.length}件`)
        + (cur ? ` · 入力 ${cur}` : '') + (dif ? ` · 差異 ${dif}` : ''));
      setHeaderStatus(m);
    };
    sync();

    // ---- カード一覧（スクロールに合わせて追加描画）
    const scroller = el('div', 'scroller');
    const wrap = el('div', 'stocklist');
    if (!list.length) wrap.appendChild(el('div', 'emptystate', state.query || nf || ui.targetOnly ? '該当する品目がありません' : 'データがありません'));
    // 見出し（部門 › 棚番）ごとの件数
    const grpKey = (x) => (ui.sort === 'loc' ? x.dept + '\u0001' + (x.shelf || NO_SHELF) : ui.sort === 'model' ? x.model || '（機種なし）' : null);
    const grpCount = new Map();
    if (ui.sort === 'loc' || ui.sort === 'model') for (const x of list) { const k = grpKey(x); grpCount.set(k, (grpCount.get(k) || 0) + 1); }
    const built = new Map(); // index -> { card, refresh }
    let pos = 0, lastGrp = null;
    const CHUNK = 30;
    const sentinel = el('div');
    sentinel.style.height = '1px';
    const io = new IntersectionObserver((en) => { if (en.some((e) => e.isIntersecting)) more(); }, { root: scroller, rootMargin: '800px' });
    const openAt = (i) => {
      while (pos <= i && pos < list.length) more();
      const b = built.get(i);
      if (!b) return;
      b.card.scrollIntoView({ block: 'center', behavior: 'smooth' });
      openTanaCount(m, list[i], b.refresh, i + 1 < list.length ? () => openAt(i + 1) : null);
    };
    function more() {
      const end = Math.min(list.length, pos + CHUNK);
      const frag = document.createDocumentFragment();
      for (; pos < end; pos++) {
        const rec = list[pos];
        const g = grpKey(rec);
        if (g !== null && g !== lastGrp) {
          lastGrp = g;
          const h = el('div', 'smhead');
          if (ui.sort === 'loc') {
            if (ui.dept === TANA_ALL) h.appendChild(el('span', 'dp', rec.dept));
            h.appendChild(el('b', null, rec.shelf ? '棚 ' + rec.shelf : NO_SHELF));
          } else h.appendChild(el('b', null, g));
          h.appendChild(el('span', null, `${grpCount.get(g)}品目`));
          frag.appendChild(h);
        }
        const i = pos;
        const b = buildTanaCard(m, rec, sync, ui, () => openAt(i));
        b.next = i + 1 < list.length ? () => openAt(i + 1) : null;
        built.set(i, b);
        frag.appendChild(b.card);
      }
      wrap.appendChild(frag);
      if (pos >= list.length) { io.disconnect(); sentinel.remove(); }
    }
    more();
    wrap.appendChild(sentinel);
    scroller.appendChild(wrap);
    container.appendChild(scroller);
    if (pos < list.length) io.observe(sentinel);
  }

  function buildTanaCard(m, rec, sync, ui, openIt) {
    const card = el('div', 'scard tcard');
    const self = { card, refresh: null, next: null };
    const open = () => (openIt ? openIt() : openTanaCount(m, rec, refresh, self.next));

    // ---- 上段: 品目・棚番・対象のバッジ
    const top = el('div', 'tc-top');
    const chk = el('button', 'schk');
    chk.setAttribute('aria-label', '帳簿どおりとして記録する');
    chk.title = '帳簿どおり（差異なし）として記録';
    chk.appendChild(svgUse('i-check'));
    chk.addEventListener('click', (e) => {
      e.stopPropagation();
      if (countOf(m, rec)) putCount(m, rec, null);
      else if (rec.qty !== null) putCount(m, rec, { n: rec.qty, places: [{ name: defaultPlaceName(rec), mode: 'pc', lots: 0, lot: 0, pcs: rec.qty }], at: Date.now() });
      else { open(); return; }
      refresh();
    });
    top.appendChild(chk);
    const hin = el('span', 'tc-hin');
    if (rec.catCode) hin.appendChild(el('b', null, rec.catCode));
    hin.appendChild(document.createTextNode(rec.cat || '品目なし'));
    top.appendChild(hin);
    if (rec.shelf) top.appendChild(el('span', 'kbadge shelf', '棚 ' + rec.shelf));
    if (rec.target) top.appendChild(el('span', 'kbadge tgt', '対象'));
    card.appendChild(top);

    // ---- 識別情報: 気高コード（品番）・代表機種を大きく、外部コード・品名を続けて
    const ids = el('div', 'tc-ids');
    const idBox = (k, v, cls) => { const d = el('div', 'tc-id' + (cls ? ' ' + cls : '')); d.appendChild(el('i', null, k)); d.appendChild(el('b', null, v || '—')); return d; };
    ids.appendChild(idBox('気高コード（品番）', rec.code, 'code'));
    ids.appendChild(idBox('代表機種', rec.model, 'model'));
    ids.appendChild(idBox('外部コード', rec.ext, 'ext'));
    ids.appendChild(idBox('品名', rec.name, 'name'));
    card.appendChild(ids);

    const nums = el('div', 'snums');
    const numBox = (k, v, cls) => { const d = el('div', 'snum' + (cls ? ' ' + cls : '')); d.appendChild(el('i', null, k)); d.appendChild(el('b', null, v)); return d; };
    nums.appendChild(numBox('帳簿在庫（当月）', qtyU(rec.qty, rec.unit), 'big'));
    nums.appendChild(numBox('帳簿金額', fmtYen(rec.amount)));
    if (rec.price !== null) nums.appendChild(numBox('評価単価', fmtYen(rec.price)));
    card.appendChild(nums);
    if (rec.prev !== null || rec.inQ || rec.outQ) {
      const mv = el('div', 'tmove');
      mv.appendChild(el('span', null, `前月 ${sNum(rec.prev)}`));
      mv.appendChild(el('span', 'in', `入庫 +${sNum(rec.inQ || 0)}`));
      mv.appendChild(el('span', 'out', `出庫 −${sNum(rec.outQ || 0)}`));
      if (ui.dept === TANA_ALL) mv.appendChild(el('span', 'dp', rec.dept));
      card.appendChild(mv);
    }

    // ---- 実棚（押すと入力パネル）
    const cnt = el('button', 'scount tc-count');
    cnt.addEventListener('click', open);
    card.appendChild(cnt);
    const why = el('div', 'twhy');
    card.appendChild(why);

    function refresh(initial) {
      const c = tanaCount(m, rec);
      const d = tanaDiff(m, rec);
      card.classList.toggle('counted', !!c);
      card.classList.toggle('done', !!c);
      card.classList.toggle('diff', d !== null && d !== 0);
      cnt.innerHTML = '';
      cnt.appendChild(el('i', null, '実棚'));
      if (!c) {
        cnt.appendChild(el('span', 'none', '未入力'));
        cnt.appendChild(el('span', 'go', '数量を入力'));
      } else {
        const v = el('div', 'val');
        const line = el('div', 'tl');
        line.appendChild(el('b', null, sNum(c.n)));
        if (rec.unit && !/^[-－ー]$/.test(rec.unit)) line.appendChild(el('span', 'u', rec.unit));
        if (c.xl) line.appendChild(el('em', 'xl', 'Excel入力済'));
        v.appendChild(line);
        const br = placesText(c, rec, true);
        if (br) v.appendChild(el('small', 'br', br));
        cnt.appendChild(v);
        if (d !== null) {
          const dv = el('span', 'dv ' + (d > 0 ? 'plus' : d < 0 ? 'minus' : 'zero'));
          dv.textContent = d === 0 ? '一致' : (d > 0 ? '+' : '') + sNum(d) + (rec.price ? `（${yenSigned(d * rec.price)}）` : '');
          cnt.appendChild(dv);
        }
      }
      const w = c && c.why;
      why.hidden = !w;
      why.textContent = w ? '差異理由: ' + w : '';
      if (sync && initial !== true) sync();
    }
    self.refresh = refresh;
    refresh(true);
    return self;
  }

  // ---------------------------------------------------------------- 棚卸の数量入力（複数箇所・個数 / ロット）
  // 1 品目を複数の置き場で数えることを想定し、箇所ごとに「個数」か「ロット数 × 入数 + 端数」で入れる。
  // 合計が実棚になる。ロットの入数は品番ごとに端末へ記憶する。
  const PLACE_WORDS = ['棚', 'ライン', '仮置き', '出荷前', '検査待ち', '不良置き場'];
  const defaultPlaceName = (rec) => (rec.shelf ? '棚 ' + rec.shelf : '箇所1');
  const placeQty = (p) => (p.mode === 'lot' ? (p.lots || 0) * (p.lot || 0) + (p.pcs || 0) : (p.pcs || 0));
  const round3 = (v) => Math.round(v * 1000) / 1000;
  function lotMemo() { return state.lotSizes || (state.lotSizes = {}); }

  /** 「棚HIP 5ロット×20+3 = 103 ／ 生産管理1 12」の形の内訳。 */
  function placesText(c, rec, short) {
    if (!c || !c.places || !c.places.length) return '';
    const ps = c.places.filter((p) => placeQty(p) || c.places.length === 1);
    if (short && c.places.length === 1 && c.places[0].mode !== 'lot') return c.places[0].name || '';
    return ps.map((p) => {
      const q = sNum(round3(placeQty(p)));
      const lot = p.mode === 'lot' && p.lot ? `${p.lots || 0}ロット×${sNum(p.lot)}${p.pcs ? '+' + sNum(p.pcs) : ''}` : '';
      return `${p.name || '箇所'}：${lot ? lot + (short ? '' : ' = ' + q) : q}`;
    }).join(short ? ' ／ ' : ' / ');
  }

  let tc = null; // 入力中の品目
  function tcntPanel() {
    if ($('tcnt')) return $('tcnt');
    const bg = el('div', 'sheet-bg'); bg.id = 'tcntBg'; bg.hidden = true;
    const p = el('div', 'panel full tcnt'); p.id = 'tcnt'; p.hidden = true;
    p.innerHTML = `
      <div class="grip"></div>
      <div class="panel-title"><h2>実棚数量を入力</h2><button class="iconbtn" data-act="close" aria-label="閉じる"><svg><use href="#i-x"/></svg></button></div>
      <div class="panel-scroll">
        <div class="tci" data-id="info"></div>
        <div class="tcb" data-id="book"></div>
        <div class="tcplaces" data-id="places"></div>
        <button class="tcadd" data-act="add">＋ 別の箇所を追加</button>
        <div class="cf-tools tcquick">
          <button class="fchip" data-act="same">帳簿と同じ</button>
          <button class="fchip" data-act="zero">すべて 0 にする</button>
        </div>
        <div class="cnt-why" data-id="whybox">
          <div class="cw-head"><label>差異理由</label><em data-id="whyamt"></em></div>
          <input data-id="why" type="text" placeholder="差異があるときに入力（任意）" autocomplete="off" />
          <div class="cf-tools" data-id="whychips"></div>
        </div>
        <datalist id="tcntNames"></datalist>
      </div>
      <div class="tcsum" data-id="sum"></div>
      <div class="cf-foot">
        <button class="cf-clear" data-act="clear">取消</button>
        <button class="cf-apply" data-act="save">保存</button>
        <button class="cf-apply next" data-act="next">保存して次へ</button>
      </div>`;
    document.body.appendChild(bg);
    document.body.appendChild(p);
    const q = (k) => p.querySelector(`[data-id="${k}"]`);
    const chips = q('whychips');
    for (const w of ['計上漏れ（入出庫）', '置き場違い', '数え直し済み', '不良・廃棄', '預け品・預かり品']) {
      const b = el('button', 'fchip', w);
      b.addEventListener('click', () => { const i = q('why'); i.value = i.value === w ? '' : w; });
      chips.appendChild(b);
    }
    bg.addEventListener('click', () => closePanel('tcnt', 'tcntBg'));
    p.addEventListener('click', (e) => {
      const b = e.target.closest('[data-act]');
      if (!b || !tc) return;
      const act = b.dataset.act;
      if (act === 'close') closePanel('tcnt', 'tcntBg');
      else if (act === 'add') { tc.places.push(newPlace(tc.rec, tc.places.length)); renderTcPlaces(true); }
      else if (act === 'same') { if (tc.rec.qty === null) return; tc.places = [Object.assign(newPlace(tc.rec, 0), { name: tc.places[0] ? tc.places[0].name : defaultPlaceName(tc.rec), mode: 'pc', pcs: tc.rec.qty })]; renderTcPlaces(); }
      else if (act === 'zero') { for (const pl of tc.places) { pl.lots = 0; pl.pcs = 0; } renderTcPlaces(); }
      else if (act === 'clear') { const x = tc; putCount(x.m, x.rec, null); closePanel('tcnt', 'tcntBg'); if (x.onSaved) x.onSaved(); tc = null; }
      else if (act === 'save') saveTc(false);
      else if (act === 'next') saveTc(true);
    });
    return p;
  }
  function newPlace(rec, i) {
    const memo = lotMemo()[rec.code];
    const dec = DEC_UNIT_RE.test(unitNorm(rec.unit));
    const lot = memo || (!dec && isBoxItem(rec) ? BOX_UNIT : 0);
    return { name: i === 0 ? defaultPlaceName(rec) : `箇所${i + 1}`, mode: lot ? 'lot' : 'pc', lots: 0, lot, pcs: 0 };
  }

  function openTanaCount(m, rec, onSaved, next) {
    const p = tcntPanel();
    const q = (k) => p.querySelector(`[data-id="${k}"]`);
    const c = tanaCount(m, rec);
    let places;
    if (c && c.places && c.places.length) places = c.places.map((x) => Object.assign({}, x));
    else if (c && c.xl && rec.xlPlaces.length) places = rec.xlPlaces.map((x) => ({ name: x.name, mode: 'pc', lots: 0, lot: 0, pcs: x.v }));
    else if (c) places = [Object.assign(newPlace(rec, 0), c.u > 0 && c.b != null ? { mode: 'lot', lots: c.b, lot: c.u, pcs: c.p || 0 } : { mode: 'pc', pcs: c.n })];
    else places = [newPlace(rec, 0)];
    tc = { m, rec, places, onSaved, next: next || null, dec: DEC_UNIT_RE.test(unitNorm(rec.unit)), uw: rec.unit && !/^[-－ー]$/.test(rec.unit) ? rec.unit : '' };

    // 識別情報（大きく）
    const info = q('info');
    info.innerHTML = '';
    const tagRow = el('div', 'tci-tags');
    const hin = el('span', 'tc-hin');
    if (rec.catCode) hin.appendChild(el('b', null, rec.catCode));
    hin.appendChild(document.createTextNode(rec.cat || '品目なし'));
    tagRow.appendChild(hin);
    tagRow.appendChild(el('span', 'kbadge', rec.dept));
    if (rec.shelf) tagRow.appendChild(el('span', 'kbadge shelf', '棚 ' + rec.shelf));
    info.appendChild(tagRow);
    const ids = el('div', 'tc-ids big');
    const idBox = (k, v, cls) => { const d = el('div', 'tc-id' + (cls ? ' ' + cls : '')); d.appendChild(el('i', null, k)); d.appendChild(el('b', null, v || '—')); return d; };
    ids.appendChild(idBox('気高コード（品番）', rec.code, 'code'));
    ids.appendChild(idBox('代表機種', rec.model, 'model'));
    ids.appendChild(idBox('外部コード', rec.ext, 'ext'));
    ids.appendChild(idBox('品名', rec.name, 'name'));
    info.appendChild(ids);
    const book = q('book');
    book.innerHTML = '';
    book.appendChild(el('span', null, '帳簿在庫（当月）'));
    book.appendChild(el('b', null, qtyU(rec.qty, rec.unit)));
    if (rec.price !== null) book.appendChild(el('em', null, `単価 ${fmtYen(rec.price)}`));

    // 箇所名の候補
    const dl = $('tcntNames');
    dl.innerHTML = '';
    const names = new Set();
    if (rec.shelf) names.add('棚 ' + rec.shelf);
    for (const h of m.tana.countCols) names.add(h.text);
    for (const w of PLACE_WORDS) names.add(w);
    for (const n of names) { const o = el('option'); o.value = n; dl.appendChild(o); }

    q('why').value = (c && c.why) || rec.xlReason || '';
    p.querySelector('[data-act="next"]').hidden = !tc.next;
    p.querySelector('[data-act="clear"]').hidden = !countOf(m, rec);
    renderTcPlaces();
    openPanel('tcnt', 'tcntBg');
    p.querySelector('.panel-scroll').scrollTop = 0;
  }

  function renderTcPlaces(focusLast) {
    const p = $('tcnt');
    const box = p.querySelector('[data-id="places"]');
    box.innerHTML = '';
    const x = tc;
    const multi = x.places.length > 1;
    x.places.forEach((pl, i) => {
      const w = el('div', 'tp' + (pl.mode === 'lot' ? ' lot' : ''));
      const head = el('div', 'tp-head');
      head.appendChild(el('span', 'tp-no', String(i + 1)));
      const nm = el('input', 'tp-name');
      nm.type = 'text'; nm.value = pl.name || ''; nm.placeholder = '箇所名（例: 棚 HIP・ライン横）';
      nm.setAttribute('list', 'tcntNames');
      nm.addEventListener('input', () => { pl.name = nm.value; });
      head.appendChild(nm);
      if (multi) {
        const del = el('button', 'tp-del');
        del.setAttribute('aria-label', 'この箇所を削除');
        del.appendChild(svgUse('i-trash'));
        del.addEventListener('click', () => { x.places.splice(i, 1); renderTcPlaces(); });
        head.appendChild(del);
      }
      w.appendChild(head);

      const seg = el('div', 'tp-seg');
      for (const [mode, label] of [['pc', '個数で入力'], ['lot', 'ロットで入力']]) {
        const b = el('button', mode === pl.mode ? 'on' : '', label);
        b.addEventListener('click', () => {
          if (pl.mode === mode) return;
          const cur = placeQty(pl);
          pl.mode = mode;
          if (mode === 'lot') {
            if (!pl.lot) pl.lot = lotMemo()[x.rec.code] || (isBoxItem(x.rec) ? BOX_UNIT : 0);
            if (pl.lot) { pl.lots = Math.floor(cur / pl.lot); pl.pcs = round3(cur - pl.lots * pl.lot); } else { pl.lots = 0; pl.pcs = cur; }
          } else { pl.pcs = cur; pl.lots = 0; }
          renderTcPlaces();
        });
        seg.appendChild(b);
      }
      w.appendChild(seg);

      const sub = el('div', 'tp-sub');
      const upd = () => {
        const q = round3(placeQty(pl));
        sub.innerHTML = '';
        sub.appendChild(el('span', null, '小計'));
        sub.appendChild(el('b', null, sNum(q)));
        sub.appendChild(el('span', 'u', x.uw));
        if (pl.mode === 'lot') sub.appendChild(el('em', null, pl.lot ? `${pl.lots || 0} ロット × ${sNum(pl.lot)}${pl.pcs ? ' + ' + sNum(pl.pcs) : ''}` : '入数を入れてください'));
        updateTcSum();
      };
      /** − [入力] ＋ の行。steps は ± ボタンの刻み。 */
      const numRow = (label, get, set, opt) => {
        const row = el('div', 'tp-row');
        row.appendChild(el('label', 'cl', label));
        const inp = el('input');
        inp.type = 'number';
        inp.min = '0';
        inp.step = opt.dec ? 'any' : '1';
        inp.setAttribute('inputmode', opt.dec ? 'decimal' : 'numeric');
        inp.value = get() || '';
        inp.placeholder = '0';
        inp.addEventListener('focus', () => inp.select());
        inp.addEventListener('input', () => { const v = opt.dec ? parseFloat(inp.value) : parseInt(inp.value, 10); set(Math.max(0, Number.isFinite(v) ? v : 0)); upd(); });
        const step = (d) => { set(Math.max(0, round3((get() || 0) + d))); inp.value = get() || ''; upd(); };
        for (const d of opt.minus) { const b = el('button', 'ed-step' + (Math.abs(d) > 1 ? ' sm' : ''), d === -1 ? '−' : String(d)); b.addEventListener('click', () => step(d)); row.appendChild(b); }
        row.appendChild(inp);
        for (const d of opt.plus) { const b = el('button', 'ed-step' + (d > 1 ? ' sm' : ''), d === 1 ? '＋' : '+' + d); b.addEventListener('click', () => step(d)); row.appendChild(b); }
        if (opt.unit) row.appendChild(el('span', 'cu', opt.unit));
        return row;
      };
      if (pl.mode === 'lot') {
        const lotRow = el('div', 'tp-lot');
        lotRow.appendChild(el('span', null, '1ロットの入数'));
        const li = el('input');
        li.type = 'number'; li.min = '1'; li.step = '1'; li.setAttribute('inputmode', 'numeric');
        li.value = pl.lot || ''; li.placeholder = '例: 20';
        li.addEventListener('focus', () => li.select());
        li.addEventListener('input', () => {
          pl.lot = Math.max(0, parseInt(li.value, 10) || 0);
          if (pl.lot) { lotMemo()[x.rec.code] = pl.lot; savePrefs(); }
          upd();
        });
        lotRow.appendChild(li);
        lotRow.appendChild(el('span', 'u', x.uw || '個'));
        w.appendChild(lotRow);
        w.appendChild(numRow('ロット数', () => pl.lots, (v) => { pl.lots = Math.round(v); }, { minus: [-1], plus: [1], unit: 'ロット' }));
        w.appendChild(numRow('端数', () => pl.pcs, (v) => { pl.pcs = v; }, { minus: [-1], plus: [1], unit: x.uw, dec: x.dec }));
      } else {
        w.appendChild(numRow('数量', () => pl.pcs, (v) => { pl.pcs = v; }, { minus: [-10, -1], plus: [1, 10], unit: x.uw, dec: x.dec }));
      }
      w.appendChild(sub);
      box.appendChild(w);
      upd();
    });
    if (focusLast) {
      const last = box.lastElementChild;
      if (last) { last.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); const nm = last.querySelector('.tp-name'); if (nm) nm.select(); }
    }
    updateTcSum();
  }

  function updateTcSum() {
    const x = tc;
    if (!x) return;
    const p = $('tcnt');
    const total = round3(x.places.reduce((a, pl) => a + placeQty(pl), 0));
    const d = x.rec.qty === null ? null : round3(total - x.rec.qty);
    const sum = p.querySelector('[data-id="sum"]');
    sum.innerHTML = '';
    sum.appendChild(el('span', 'k', x.places.length > 1 ? `合計（${x.places.length}箇所）` : '合計'));
    sum.appendChild(el('b', null, sNum(total)));
    sum.appendChild(el('span', 'u', x.uw));
    const em = el('em', d === null ? '' : d > 0 ? 'plus' : d < 0 ? 'minus' : 'zero');
    em.textContent = d === null ? '' : d === 0 ? '帳簿と一致' : `差異 ${d > 0 ? '+' : ''}${sNum(d)}`;
    sum.appendChild(em);
    const amt = d && x.rec.price ? d * x.rec.price : 0;
    p.querySelector('[data-id="whybox"]').classList.toggle('need', !!d);
    p.querySelector('[data-id="whyamt"]').textContent = amt ? `差異金額 ${yenSigned(amt)}` : '';
  }

  function saveTc(goNext) {
    const x = tc;
    if (!x) return;
    const places = x.places.map((pl, i) => ({ name: (pl.name || '').trim() || `箇所${i + 1}`, mode: pl.mode, lots: pl.mode === 'lot' ? pl.lots || 0 : 0, lot: pl.mode === 'lot' ? pl.lot || 0 : 0, pcs: pl.pcs || 0 }));
    if (places.some((pl) => pl.mode === 'lot' && pl.lots && !pl.lot)) { toast('ロットの入数を入れてください', true); return; }
    const n = round3(places.reduce((a, pl) => a + placeQty(pl), 0));
    const val = { n, places, at: Date.now() };
    const w = $('tcnt').querySelector('[data-id="why"]').value.trim();
    if (w) val.why = w;
    putCount(x.m, x.rec, val);
    if (x.onSaved) x.onSaved();
    tc = null;
    if (goNext === true && x.next) { const f = document.activeElement; if (f && f.blur) f.blur(); x.next(); return; }
    closePanel('tcnt', 'tcntBg');
  }

  // ---------------------------------------------------------------- 棚卸の資料
  function tanaStats(m, list) {
    const s = { n: list.length, done: 0, todo: 0, diff: 0, plus: 0, minus: 0, bookAmt: 0, realAmt: 0, diffAmt: 0, plusAmt: 0, minusAmt: 0, noReason: 0, depts: new Map() };
    for (const x of list) {
      const price = x.price || 0;
      let d = s.depts.get(x.dept);
      if (!d) s.depts.set(x.dept, (d = { name: x.dept, code: x.deptCode, n: 0, done: 0, diff: 0, bookAmt: 0, realAmt: 0, diffAmt: 0 }));
      d.n++;
      const ba = x.amount || 0;
      s.bookAmt += ba; d.bookAmt += ba;
      const c = tanaCount(m, x);
      if (!c) { s.todo++; continue; }
      s.done++; d.done++;
      s.realAmt += c.n * price; d.realAmt += c.n * price;
      const df = tanaDiff(m, x);
      if (df) {
        s.diff++; d.diff++;
        const a = df * price;
        s.diffAmt += a; d.diffAmt += a;
        if (df > 0) { s.plus++; s.plusAmt += a; } else { s.minus++; s.minusAmt += a; }
        if (!c.why) s.noReason++;
      }
    }
    s.deptList = Array.from(s.depts.values()).sort((a, b) => String(a.code).localeCompare(String(b.code), 'ja'));
    return s;
  }
  const yenSigned = (v) => (v > 0 ? '+' : v < 0 ? '−' : '') + fmtYen(Math.abs(v));

  function openTanaReport(m) {
    const list = tanaFiltered(m);
    const s = tanaStats(m, list);
    const box = $('rptSum');
    box.innerHTML = '';
    const row = (k, v, cls) => { const d = el('div', 'r' + (cls ? ' ' + cls : '')); d.appendChild(el('span', null, k)); d.appendChild(el('b', null, v)); box.appendChild(d); };
    const head = (t) => { const d = el('div', 'r head'); d.appendChild(el('span', null, t)); box.appendChild(d); };
    head('棚卸の進捗');
    row('対象の品目', `${s.n} 件`);
    row('入力済み', `${s.done} 件`);
    row('未入力', `${s.todo} 件`, s.todo ? 'warn' : '');
    row('帳簿と差異あり', `${s.diff} 件（多 ${s.plus} / 少 ${s.minus}）`, s.diff ? 'warn' : '');
    if (s.noReason) row('差異理由が未入力', `${s.noReason} 件`, 'warn');
    head('金額');
    row('帳簿金額の合計', fmtYen(s.bookAmt));
    row('実棚金額（入力分）', fmtYen(s.realAmt));
    row('差異金額（多い）', yenSigned(s.plusAmt));
    row('差異金額（少ない）', yenSigned(s.minusAmt));
    row('差異金額（差し引き）', yenSigned(s.diffAmt), s.diffAmt ? 'warn' : '');
    if (s.deptList.length > 1) {
      head('部門別（入力 / 件数・差異金額）');
      for (const d of s.deptList) row(`${d.name}`, `${d.done}/${d.n}${d.diff ? ` · 差異${d.diff}` : ''}  ${d.diffAmt ? yenSigned(d.diffAmt) : ''}`, d.diff ? 'warn' : '');
    }
    const ui = tanaUi(m);
    const scope = [ui.targetOnly && m.tana.nTarget ? '対象のみ' : '', ui.dept !== TANA_ALL ? ui.dept : '', ui.shelf !== TANA_ALL ? '棚 ' + ui.shelf : ''].filter(Boolean).join(' / ');
    $('rptNote').textContent = (tanaFilterCount(m) || state.query || (ui.targetOnly && m.tana.nTarget))
      ? `※ いま表示している品目（${scope || '絞り込み中'}）だけが対象です。棚卸記入表も同じ範囲・並び順で作ります。`
      : '※ 元の Excel ファイルは変更していません。棚卸記入表は表示中の並び順で作ります。';
    rptCtx = { m, list, s, tana: true, scope };
    $('rptTitle').textContent = '棚卸の資料';
    $('rptSheet').hidden = false;
    openPanel('rpt', 'rptBg');
  }

  async function buildTanaXlsx(m, list, s, scope) {
    const H = (v) => ({ v, s: 1 });
    const Y = (v) => (v === null || v === undefined ? null : { v: Math.round(v), s: 8 });
    const stamp = fmtDateTime(Date.now());
    const file = state.fileMeta ? state.fileMeta.name : '';
    const sub = `元ファイル: ${file}   範囲: ${scope || 'すべて'}   作成: ${stamp}   ※元ファイルは変更していません`;
    const resHead = ['No', '部門コード', '部門名称', '棚番', '品番', '代表機種', '正規品名', '品目', '単位', '評価単価',
      '前月在庫', '入庫', '出庫', '帳簿在庫(当月)', '実棚', '差異(数量)', '差異(金額)', '状態', '差異理由', '内訳（箇所別）', '入力日時', '※'];
    const recRow = (x, i) => {
      const c = tanaCount(m, x);
      const d = tanaDiff(m, x);
      return [
        i + 1, x.deptCode, x.dept, x.shelf, x.code, x.model, x.name, x.cat, x.unit, x.price,
        x.prev, x.inQ, x.outQ, x.qty, c ? { v: c.n, s: 2 } : null,
        d === null ? null : { v: d, s: d ? 10 : 0 }, d === null ? null : Y(d * (x.price || 0)),
        c ? (d === 0 ? '一致' : d === null ? '入力済' : '差異') + (c.xl ? '（Excel）' : '') : '未入力',
        c ? c.why || '' : '', c ? placesText(c, x, false) : '', c && c.at ? fmtDateTime(c.at) : '', x.key,
      ];
    };
    const res = [[{ v: `棚卸結果（${s.done}/${s.n} 件入力・差異 ${s.diff} 件）`, s: 6 }], [{ v: sub, s: 3 }], [], resHead.map(H)];
    list.forEach((x, i) => res.push(recRow(x, i)));
    const dl = list.filter((x) => { const d = tanaDiff(m, x); return d !== null && d !== 0; })
      .sort((a, b) => Math.abs(tanaDiff(m, b) * (b.price || 0)) - Math.abs(tanaDiff(m, a) * (a.price || 0)));
    const dif = [[{ v: `差異一覧（${dl.length} 件・差異金額の大きい順）`, s: 6 }], [{ v: sub, s: 3 }], [], resHead.map(H)];
    dl.forEach((x, i) => dif.push(recRow(x, i)));
    // 元のシートへ戻すための転記用（※ をキーに VLOOKUP / XLOOKUP できる）
    const tk = [[{ v: '転記用（※をキーに元の棚卸表へ貼り付け・参照できます）', s: 6 }], [{ v: sub, s: 3 }], [],
      ['※', '品番', '部門コード', '棚番', '実棚値(合計)', '差異(数量)', '差異(金額)', '差異理由', '内訳（箇所別）'].map(H)];
    for (const x of list.slice().sort((a, b) => a.r - b.r)) {
      const c = countOf(m, x);
      if (!c) continue;
      const d = x.qty === null ? null : Math.round((c.n - x.qty) * 1000) / 1000;
      tk.push([x.key, x.code, x.deptCode, x.shelf, c.n, d, d === null ? null : Math.round(d * (x.price || 0)), c.why || '', placesText(c, x, false)]);
    }
    const sum = [
      [{ v: '棚卸サマリー', s: 6 }], [{ v: sub, s: 3 }], [],
      ['項目', '値'].map(H),
      ['対象の品目', s.n], ['入力済み', s.done], ['未入力', s.todo], ['帳簿と差異あり', s.diff], ['　うち多い', s.plus], ['　うち少ない', s.minus], ['差異理由が未入力', s.noReason],
      [], ['帳簿金額の合計', Y(s.bookAmt)], ['実棚金額(入力分)', Y(s.realAmt)], ['差異金額(多い)', Y(s.plusAmt)], ['差異金額(少ない)', Y(s.minusAmt)], ['差異金額(差し引き)', Y(s.diffAmt)],
      [], ['部門コード', '部門名称', '件数', '入力済み', '未入力', '差異件数', '帳簿金額', '実棚金額(入力分)', '差異金額'].map(H),
    ];
    for (const d of s.deptList) sum.push([d.code, d.name, d.n, d.done, d.n - d.done, d.diff, Y(d.bookAmt), Y(d.realAmt), Y(d.diffAmt)]);
    sum.push([{ v: '合計', s: 9 }, { v: '', s: 9 }, { v: s.n, s: 9 }, { v: s.done, s: 9 }, { v: s.todo, s: 9 }, { v: s.diff, s: 9 }, { v: Math.round(s.bookAmt), s: 11 }, { v: Math.round(s.realAmt), s: 11 }, { v: Math.round(s.diffAmt), s: 11 }]);
    const resCols = [6, 9, 14, 8, 15, 14, 24, 13, 6, 10, 9, 8, 8, 11, 9, 9, 11, 10, 20, 30, 15, 18];
    return XlsxWrite.build([
      { name: 'サマリー', cols: [16, 18, 9, 9, 9, 9, 14, 15, 13], rows: sum },
      { name: '棚卸結果', cols: resCols, rows: res, freeze: 4, filter: true, filterRange: `A4:V${res.length}` },
      { name: '差異一覧', cols: resCols, rows: dif, freeze: 4, filter: true, filterRange: `A4:V${Math.max(4, dif.length)}` },
      { name: '転記用', cols: [18, 15, 10, 8, 12, 10, 12, 24, 36], rows: tk, freeze: 4 },
    ]);
  }

  /** 紙で数えるときの棚卸記入表（部門 → 棚番ごとに見出し、実棚欄は空欄）。 */
  async function buildTanaSheetXlsx(m, list, scope) {
    const H = (v) => ({ v, s: 1 });
    const file = state.fileMeta ? state.fileMeta.name : '';
    const d = new Date();
    const rows = [
      [{ v: `棚卸記入表　${scope || 'すべて'}　（${list.length} 品目）`, s: 6 }],
      [{ v: `元ファイル: ${file}   作成: ${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}   実施日：　　月　　日　　担当：　　　　　　確認：　　　　　　`, s: 3 }],
      [],
      ['No', '棚番', '気高コード', '代表機種', '外部コード', '品名', '単位', '帳簿数', '実棚数', '差異', '✓', '箇所・メモ'].map(H),
    ];
    let last = null, no = 0;
    const byLoc = list.slice().sort((a, b) => a.deptCode.localeCompare(b.deptCode, 'ja') || a.dept.localeCompare(b.dept, 'ja')
      || (!a.shelf - !b.shelf) || a.shelf.localeCompare(b.shelf, 'ja', { numeric: true }) || a.code.localeCompare(b.code, 'ja'));
    const src = tanaUi(m).sort === 'loc' ? byLoc : list;
    for (const x of src) {
      const g = x.dept + '\u0001' + x.shelf;
      if (g !== last) {
        last = g;
        const label = `${x.deptCode ? x.deptCode + ' ' : ''}${x.dept}　›　${x.shelf ? '棚 ' + x.shelf : NO_SHELF}`;
        rows.push([{ v: label, s: 9 }].concat(Array.from({ length: 11 }, () => ({ v: '', s: 9 }))));
      }
      const c = countOf(m, x);
      const df = c && x.qty !== null ? Math.round((c.n - x.qty) * 1000) / 1000 : null;
      const memo = c ? [placesText(c, x, false), c.why].filter(Boolean).join(' / ') : '';
      rows.push([++no, x.shelf, x.code, x.model, x.ext, x.name, x.unit, x.qty, c ? { v: c.n, s: 2 } : { v: '', s: 7 }, df === null ? { v: '', s: 7 } : df, { v: '', s: 7 }, { v: memo, s: 7 }]);
    }
    return XlsxWrite.build([{
      name: '棚卸記入表', cols: [5, 7, 14, 15, 15, 26, 5, 9, 10, 8, 4, 24], rows, freeze: 4, rowHt: 21,
      print: { landscape: true, titleRows: 4 },
    }]);
  }

  /** 作ったファイルを共有（メール添付）または保存する。 */
  async function deliverFile(blob, fname, mode, subject, body) {
    const f = new File([blob], fname, { type: blob.type });
    if (NATIVE) { await nativeDeliver(blob, fname, mode, subject, body); return; }
    if (mode === 'share' && navigator.share && navigator.canShare && navigator.canShare({ files: [f] })) {
      await navigator.share({ files: [f], title: subject, text: body });
      return;
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = fname; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    if (mode === 'share') {
      toast('この端末では共有できないため Excel を保存しました。メールに添付してください');
      location.href = `mailto:?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
    } else toast('Excel を保存しました');
  }
  const fileStamp = () => { const d = new Date(); const p2 = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}_${p2(d.getHours())}${p2(d.getMinutes())}`; };
  const safeName = (t) => String(t || '').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40);

  function tanaMailText(s, scope) {
    const file = state.fileMeta ? state.fileMeta.name : '棚卸表';
    const L = [];
    L.push(`「${file}」の棚卸結果をお送りします。`);
    if (scope) L.push(`範囲: ${scope}`);
    L.push('');
    L.push(`対象の品目: ${s.n} 件（入力済み ${s.done} / 未入力 ${s.todo}）`);
    L.push(`帳簿と差異あり: ${s.diff} 件（多 ${s.plus} / 少 ${s.minus}）`);
    L.push(`帳簿金額: ${fmtYen(s.bookAmt)} / 実棚金額(入力分): ${fmtYen(s.realAmt)}`);
    L.push(`差異金額: ${yenSigned(s.diffAmt)}（多 ${yenSigned(s.plusAmt)} / 少 ${yenSigned(s.minusAmt)}）`);
    L.push('');
    L.push('詳細は添付の Excel（サマリー・棚卸結果・差異一覧・転記用）をご確認ください。');
    L.push('※ 元のファイルは変更していません。Order View から送信。');
    return L.join('\n');
  }

  async function shareTana(mode) {
    if (!rptCtx || !rptCtx.tana) return;
    const { m, list, s, scope } = rptCtx;
    try {
      const d = new Date();
      const fname = `棚卸結果_${scope ? safeName(scope) + '_' : ''}${fileStamp()}.xlsx`;
      const subject = `【棚卸】${scope || m.sheet.name} ${s.done}/${s.n}件 差異${s.diff}件（${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}）`;
      overlay(true, 'Excel を作成中…', 60);
      const blob = await buildTanaXlsx(m, list, s, scope);
      overlay(false);
      await deliverFile(blob, fname, mode, subject, tanaMailText(s, scope));
    } catch (err) {
      overlay(false);
      if (err && err.name === 'AbortError') return;
      console.error(err);
      toast('作成に失敗しました: ' + (err && err.message ? err.message : err), true);
    }
  }
  async function shareTanaSheet() {
    const { m, list, scope } = rptCtx;
    if (!list.length) { toast('表示中の品目がありません'); return; }
    try {
      overlay(true, '棚卸記入表を作成中…', 60);
      const blob = await buildTanaSheetXlsx(m, list, scope);
      overlay(false);
      await deliverFile(blob, `棚卸記入表_${scope ? safeName(scope) + '_' : ''}${fileStamp()}.xlsx`, 'save', '棚卸記入表', '');
    } catch (err) {
      overlay(false);
      if (err && err.name === 'AbortError') return;
      console.error(err);
      toast('作成に失敗しました: ' + (err && err.message ? err.message : err), true);
    }
  }


  // ---------------------------------------------------------------- 自動発注計算（元マクロ Module1 の移植）
  // 元マクロの構成: 当日=S列 / 区分=R列 / 品番=A列 / 発注L/T=P列 / 最小生産ﾛｯﾄ=Q列 /
  // 手配先=G列 / 管轄部門=E列。日付見出しは 2 行目、休日はその塗り色で判定する。
  const AO_HOLIDAY = '#D9D9D9';   // COLOR_HOLIDAY_GRAY  (休日)
  const AO_WORKSAT = '#E8E8E8';   // COLOR_WORKING_SAT_GRAY (稼働土曜だが納入日にしない)
  const AO_PROTECT = ['#ADD8E6', '#FFC000', '#92D050', '#00B050']; // 手入力・確定などで守る色
  const AO_DONE = '#D1B2E8';      // 発注済（紫）
  const AO_DEFAULTS = {
    '量産在庫目標': 300, '少量在庫目標': 20, '先行発注数量': 200, '少量判定閾値': 100,
    '量産判定_最小所要日数': 4, '量産判定_最小総所要量': 200,
    '量産発注_大口数量': 300, '量産発注_大口判定閾値': 300,
    '非ハコ_発注開始営業日': 4, '発注_保護先頭日付列数': 1,
    '発注_LT小_閾値': 4, '発注_LT小_発注範囲営業日': 12, '取込コード': 8033,
  };

  let aoSettings = null;
  /** ブックの「設定」シート（B列=設定名, C列=設定値）を読む。無ければ既定値。 */
  async function orderSettings() {
    if (aoSettings) return aoSettings;
    aoSettings = Object.assign({}, AO_DEFAULTS);
    try {
      const t = state.book && state.book.sheets.find((x) => x.name === '設定');
      if (t) {
        const sh = await state.book.loadSheet(t.index);
        const mm = makeModel(sh, state.book.styles);
        for (let r = 1; r <= sh.maxRow; r++) {
          const k = mm.text(mm.cell(r, 2));
          if (!k) continue;
          const cl = mm.cell(r, 3);
          if (!cl || cl.v === null || cl.v === undefined) continue;
          const n = cl.t === 'n' ? cl.v : parseFloat(String(cl.v).replace(/,/g, ''));
          aoSettings[k] = Number.isFinite(n) ? n : String(cl.v);
        }
      }
    } catch (e) { console.warn('設定シートを読めませんでした', e); }
    return aoSettings;
  }
  const aoNum = (st, key, def) => { const v = st[key]; return typeof v === 'number' && Number.isFinite(v) ? v : def; };
  /** 発注L/T の生値（数字以外が混ざっていても数字だけ拾う）。 */
  function rawLeadTime(v) {
    if (typeof v === 'number') return v > 0 ? Math.round(v) : 0;
    const d = String(v == null ? '' : v).replace(/[^0-9]/g, '');
    return d ? parseInt(d, 10) : 0;
  }
  const ceilTo = (v, step) => (step > 0 ? Math.ceil(v / step) * step : Math.ceil(v));

  /** このシートが「ハコ以外」の発注ルールで計算できるか。ハコ方式・早川は別ルーチンなので対象外。 */
  function orderSheetKind(m, st) {
    const n = m.sheet.name;
    const list = String(st['ハコ方式シート'] || '大西コルク工業所,パット').split(',').map((x) => x.trim()).filter(Boolean);
    if (/^ハコ/.test(n) || /パット/.test(n) || list.some((x) => n.indexOf(x) >= 0)) return 'hako';
    const hy = String(st['早川_シート名'] || '早川商事').trim();
    if (hy && n.indexOf(hy) >= 0) return 'hayakawa';
    if (!(m.gridConfig && m.gridConfig.dayCol && m.gridConfig.kubunCol)) return 'none';
    return 'normal';
  }

  /** 自動発注計算。書き込みはせず、発注すべきセルの一覧を返す。 */
  function autoOrderCalc(m, st) {
    const cfg = m.gridConfig;
    const out = { orders: [], parts: 0, hit: 0, total: 0, cleared: [], reason: '' };
    if (!cfg || !cfg.dayCol) { out.reason = 'この表は発注計算に対応していません'; return out; }
    const s = m.sheet, dayCol = cfg.dayCol;
    // 日付見出しの行（休日の塗り色が入っている行）
    let dateRow = m.headerRow;
    if (m.headerRow > 1 && m.serialOf(m.cell(m.headerRow - 1, dayCol + 1)) !== null) dateRow = m.headerRow - 1;

    const serialAt = (c) => m.serialOf(m.cell(dateRow, c));
    const fillAt = (c) => { const f = m.styleOf(m.cell(dateRow, c)).fill; return f ? f.toUpperCase() : ''; };
    const isHoliday = (c) => fillAt(c) === AO_HOLIDAY;
    const isWorkSat = (c) => { const sv = serialAt(c); return sv !== null && (Math.floor(sv) + 6) % 7 === 6 && !isHoliday(c); };
    const isDeliveryWorkday = (c) => {
      const f = fillAt(c);
      if (f === AO_HOLIDAY || f === AO_WORKSAT) return false;
      if (isWorkSat(c)) return false;
      return serialAt(c) !== null;
    };
    const today = todaySerial();
    /** 今日より後の納入営業日を n 日ぶん数えて、その列を返す。 */
    const deliveryDayCol = (n) => {
      let cnt = 0;
      for (let c = dayCol; c <= s.maxCol; c++) {
        const sv = serialAt(c);
        if (sv === null || sv <= today) continue;
        if (!isDeliveryWorkday(c)) continue;
        if (++cnt === n) return c;
      }
      return 0;
    };
    const prevDeliveryDay = (c0) => { for (let c = c0 - 1; c >= dayCol; c--) if (isDeliveryWorkday(c)) return c; return dayCol - 1; };

    const lastCol = s.maxCol;
    const maxOrderCol = lastCol;
    const procStart = dayCol + 1 + aoNum(st, '発注_保護先頭日付列数', 1);
    const lotCol = (cfg.heads.find((h) => /最小生産|ﾛｯﾄ|ロット/.test(h.text)) || {}).c || 0;
    const ltCol = cfg.ltCol;
    const smallThresh = aoNum(st, '発注_LT小_閾値', 4);
    const smallWin = aoNum(st, '発注_LT小_発注範囲営業日', 12);
    const cfgMidStock = aoNum(st, '量産在庫目標', 300);
    const cfgEndStock = aoNum(st, '少量在庫目標_' + s.name, aoNum(st, '少量在庫目標', 20));
    const cfgPreOrder = aoNum(st, '先行発注数量', 200);
    const cfgSmallThresh = aoNum(st, '少量判定閾値', 100);
    const cfgMinDays = aoNum(st, '量産判定_最小所要日数', 4);
    const cfgMinTotal = aoNum(st, '量産判定_最小総所要量', 200);
    const cfgBigQty = aoNum(st, '量産発注_大口数量', 300);
    const cfgBigThresh = aoNum(st, '量産発注_大口判定閾値', 300);
    const lotFloor = aoNum(st, '最小ロット下限_' + s.name, 0);
    const dayFloorQty = aoNum(st, '発注日下限数量_' + s.name, 0);

    const num = (r, c) => { const cl = m.cell(r, c); if (!cl || cl.v === null || cl.v === undefined) return 0; return cl.t === 'n' ? cl.v : (parseFloat(String(cl.v).replace(/,/g, '')) || 0); };

    for (const g of sheetGroups(m)) {
      const reqRow = g.demandRow, orderRow = g.orderRow, stockRow = g.stockRow;
      if (!reqRow || !orderRow || !stockRow) continue;
      out.parts++;

      let minLot = lotCol ? num(reqRow, lotCol) : 0;
      if (!(minLot > 0)) minLot = 10;
      if (lotFloor > 0 && minLot < lotFloor) minLot = lotFloor;

      const lt = ltCol ? rawLeadTime((m.cell(reqRow, ltCol) || {}).v) : 0;
      let partMin = deliveryDayCol(Math.max(lt, 1));
      const upper = lt <= smallThresh ? lt + smallWin : lt * 3;
      let partMax = deliveryDayCol(upper) || lastCol;
      if (!partMin) continue;
      if (partMax < partMin) partMax = partMin;
      if (partMin < procStart) partMin = procStart;
      if (partMax < partMin) partMax = partMin;

      // STEP1: 発注行のクリア（守る色は残す）。元マクロと同じく作業用のコピー上で行う
      const ord = new Map();
      for (let c = dayCol; c <= lastCol; c++) ord.set(c, num(orderRow, c));
      for (let c = procStart; c <= maxOrderCol && c <= lastCol; c++) {
        const f = (m.styleOf(m.cell(orderRow, c)).fill || '').toUpperCase();
        if (f === AO_DONE || AO_PROTECT.indexOf(f) >= 0) continue;   // 手入力・確定・発注済は残す
        if (ord.get(c)) out.cleared.push({ r: orderRow, c, was: ord.get(c) });
        ord.set(c, 0);
      }

      // STEP2: 発注窓の所要を集める（稼働土曜は前営業日に寄せる）
      const byCol = new Map();
      let totalReq = 0, nDays = 0;
      for (let c = partMin; c <= partMax && c <= lastCol; c++) {
        const v = num(reqRow, c);
        if (!(v > 0)) continue;
        nDays++; totalReq += v;
        const dc = isWorkSat(c) ? prevDeliveryDay(c) : c;
        byCol.set(dc, (byCol.get(dc) || 0) + v);
      }
      if (!byCol.size) continue;
      const reqCols = Array.from(byCol.keys()).sort((a, b) => a - b);

      const initialStock = num(stockRow, dayCol);
      const isMass = nDays >= cfgMinDays && totalReq >= cfgMinTotal;
      const targetStock = isMass ? cfgMidStock : cfgEndStock;

      // 発注列 c に数量を足す（守る色のセルには書かない）
      const put = (c, qty) => {
        const f = (m.styleOf(m.cell(orderRow, c)).fill || '').toUpperCase();
        if (AO_PROTECT.indexOf(f) >= 0) return;
        ord.set(c, (ord.get(c) || 0) + qty);
      };
      // その列までの在庫をなぞる
      const simTo = (toCol) => {
        let v = initialStock;
        for (let c = dayCol; c < toCol && c <= lastCol; c++) v += (ord.get(c) || 0) - num(reqRow, c);
        return v;
      };

      for (let i = 0; i < reqCols.length; i++) {
        const thisCol = reqCols[i], thisReq = byCol.get(thisCol);
        const isFirst = i === 0, isLast = i === reqCols.length - 1;
        let orderCol;
        if (isMass && isFirst) orderCol = thisCol;
        else { orderCol = prevDeliveryDay(thisCol); if (orderCol < partMin) orderCol = thisCol; }

        const simStock = simTo(thisCol);
        let needed = 0;

        if (isMass) {
          let guard = false;
          if (!isLast) {
            // 以降ずっと少量在庫目標を割らないなら発注しない
            let s2 = simStock, lo = simStock - thisReq;
            for (let c2 = thisCol; c2 <= partMax && c2 <= lastCol; c2++) {
              s2 += (ord.get(c2) || 0) - num(reqRow, c2);
              if (s2 < lo) lo = s2;
            }
            if (lo >= cfgEndStock) { needed = 0; guard = true; }
          }
          if (guard) { /* 発注不要 */ }
          else if (isLast) {
            const post = simStock - thisReq;
            needed = post >= cfgEndStock ? 0 : cfgEndStock - post;
          } else {
            if (simStock - thisReq >= cfgEndStock) needed = 0;
            else if (thisReq >= cfgBigThresh) needed = cfgBigQty;
            else if (thisReq >= cfgSmallThresh) needed = cfgPreOrder;
            else { needed = thisReq - simStock + cfgEndStock; if (needed < 0) needed = 0; }
            const post = simStock + needed - thisReq;
            if (post > targetStock) { needed = targetStock - (simStock - thisReq); if (needed < 0) needed = 0; }
          }
        } else {
          needed = simStock >= thisReq ? 0 : thisReq - simStock;
        }

        if (needed <= 0) needed = 0;
        else needed = ceilTo(needed, minLot);
        if (needed > 0 && dayFloorQty > 0 && needed < dayFloorQty) needed = ceilTo(dayFloorQty, minLot);

        // 量産の最終日で 100 以下なら前回の発注にまとめる
        if (isMass && isLast && needed > 0 && needed <= 100 && i > 0) {
          let pc = prevDeliveryDay(reqCols[i - 1]);
          if (pc < partMin) pc = reqCols[i - 1];
          put(pc, needed);
          needed = 0;
        }
        if (needed > 0) put(orderCol, needed);
      }

      // 元の値と違う列だけを発注として返す
      for (let c = procStart; c <= lastCol; c++) {
        const before = num(orderRow, c), after = ord.get(c) || 0;
        if (after === before) continue;
        out.orders.push({
          r: orderRow, c, qty: after, orig: before, key: g.key, name: g.name,
          serial: serialAt(c), lot: minLot, lt,
        });
        if (after > 0) { out.hit++; out.total += after; }
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- 取込フォーマット（CSV）
  // 元マクロ「取込フォーマット発行」と同じ並び: 実行シート A:N を CSV にする。
  //   A=更新モード(0) C=連番 D=手配先コード E=品番 G=生産完了予定日 H=発注日(本日)
  //   I=発注数量 M=管轄部門 N=取込コード （B,F,J,K,L は空欄）
  function orderCsvRows(st) {
    const rows = [];
    const stamp = (() => { const d = new Date(); const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())}`; })();
    const code = aoNum(st || AO_DEFAULTS, '取込コード', 8033);
    let seq = 0;
    for (const [sheetName, cells] of Object.entries(state.edits || {})) {
      const t = state.book && state.book.sheets.find((x) => x.name === sheetName);
      const m = t ? state.prepared.get(t.index) : null;
      if (!m || !m.gridConfig) continue;
      const cfg = m.gridConfig;
      const sup = (cfg.heads.find((h) => /^手配先$/.test(h.text)) || cfg.heads.find((h) => /手配先/.test(h.text) && !/名/.test(h.text)) || {}).c || 0;
      const dept = (cfg.heads.find((h) => /^管轄部門$/.test(h.text)) || {}).c || 0;
      const keyCol = cfg.keyCols[0];
      for (const [ref, e] of Object.entries(cells)) {
        const [r, c] = ref.split(',').map(Number);
        if (!(e.v > 0)) continue;
        if (cfg.kubunCol && !/発注/.test(m.text(m.cell(r, cfg.kubunCol)))) continue;
        const hh = cfg.heads[c - 1];
        const sv = hh ? hh.serial : null;
        rows.push({
          seq: ++seq,
          sheet: sheetName,
          sup: sup ? m.text(m.cell(r, sup)) : '',
          key: keyCol ? m.text(m.cell(r, keyCol)) : '',
          due: sv != null ? dateISO(sv).replace(/-/g, '/') : '',
          day: stamp,
          qty: e.v,
          dept: dept ? m.text(m.cell(r, dept)) : '',
          code,
        });
      }
    }
    rows.sort((a, b) => (a.due < b.due ? -1 : a.due > b.due ? 1 : a.key < b.key ? -1 : 1));
    rows.forEach((x, i) => { x.seq = i + 1; });
    return rows;
  }
  function buildOrderCsv(rows) {
    const esc = (v) => { const s = v === null || v === undefined ? '' : String(v); return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    const out = [];
    for (const x of rows) {
      // A..N（B,F,J,K,L は空欄）
      out.push([0, '', x.seq, x.sup, x.key, '', x.due, x.day, x.qty, '', '', '', x.dept, x.code].map(esc).join(','));
    }
    return out.join('\r\n') + '\r\n';
  }
  async function shareOrderCsv(mode) {
    const st = await orderSettings();
    const rows = orderCsvRows(st);
    if (!rows.length) { toast('出力する発注がありません', true); return; }
    try {
      const d = new Date();
      const p = (n) => String(n).padStart(2, '0');
      const fname = `発注明細情報_${String(d.getFullYear()).slice(2)}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.csv`;
      const text = buildOrderCsv(rows);
      const blob = new Blob([text], { type: 'text/csv' });
      const file = new File([blob], fname, { type: 'text/csv' });
      const subject = `【発注】取込フォーマット ${rows.length}件（${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}）`;
      const body = `取込フォーマット（発注明細情報）を ${rows.length} 件お送りします。\n合計数量: ${sNum(rows.reduce((a, x) => a + x.qty, 0))}\n\n※ 元のファイルは変更していません。Order View から送信。`;
      if (NATIVE) {
        await nativeDeliver(blob, fname, mode, subject, body);
        return;
      }
      if (mode === 'share' && navigator.share && navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: subject, text: body });
        return;
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = fname; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
      toast(`CSV を保存しました（${rows.length}件）`);
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      console.error(err);
      toast('CSV を作成できませんでした: ' + (err && err.message ? err.message : err), true);
    }
  }

  // ---------------------------------------------------------------- 発注パネル
  let aoCtx = null;
  async function openOrderPanel() {
    const m = state.prepared.get(state.sheetIdx);
    if (!m) return;
    overlay(true, '設定を読み込み中', 20, '発注ルールを取得しています');
    const st = await orderSettings();
    overlay(false);
    aoCtx = { m, st, plan: null };
    renderOrderPanel();
    openPanel('ao', 'aoBg');
  }
  function renderOrderPanel() {
    const { m, st, plan } = aoCtx;
    const box = $('aoBody');
    box.innerHTML = '';
    const row = (k, v, cls) => { const d = el('div', 'r' + (cls ? ' ' + cls : '')); d.appendChild(el('span', null, k)); d.appendChild(el('b', null, v)); box.appendChild(d); };
    const head = (t) => { const d = el('div', 'r head'); d.appendChild(el('span', null, t)); box.appendChild(d); };
    const kind = orderSheetKind(m, st);
    const ok = kind === 'normal';
    $('aoSub').textContent = m.sheet.name;
    head('発注ルール（設定シート）');
    row('量産の在庫目標', sNum(aoNum(st, '量産在庫目標', 300)));
    row('少量の在庫目標', sNum(aoNum(st, '少量在庫目標', 20)));
    row('量産と見なす条件', `${sNum(aoNum(st, '量産判定_最小所要日数', 4))}日以上 かつ 総所要 ${sNum(aoNum(st, '量産判定_最小総所要量', 200))}以上`);
    row('発注開始', `今日から ${sNum(aoNum(st, '非ハコ_発注開始営業日', 4))}営業日後`);
    if (!ok) {
      head('このシートは自動計算の対象外');
      row('理由', kind === 'hako' ? 'ハコ方式のシートです（別の発注ルール）'
        : kind === 'hayakawa' ? '早川商事のシートです（月次の別ルール）'
        : '品番と日付の表ではありません');
      row('できること', 'CSV 出力と数量の手入力は使えます');
    }
    else if (plan) {
      head('計算結果');
      row('対象の品番', `${plan.parts} 件`);
      row('発注が必要', `${plan.hit} 件`, plan.hit ? 'warn' : '');
      row('合計数量', sNum(plan.total));
      if (plan.cleared.length) row('作り直した既存の発注', `${plan.cleared.length} 件`);
    }
    const nCsv = orderCsvRows(st).length;
    head('取込フォーマット（CSV）');
    row('出力できる発注', `${nCsv} 件`);
    $('aoRun').hidden = !ok;
    $('aoRun').textContent = plan ? 'もう一度계算する' : '自動発注を計算する';
    $('aoApply').hidden = !plan || !plan.orders.length;
    if (plan) $('aoApply').textContent = `${plan.orders.length}件を表に反映`;
    $('aoCsv').hidden = nCsv === 0;
    $('aoCsvSave').hidden = nCsv === 0;
  }
  function runOrderCalc() {
    const { m, st } = aoCtx;
    overlay(true, '自動発注を計算中', 30, m.sheet.name);
    setTimeout(() => {
      try {
        aoCtx.plan = autoOrderCalc(m, st);
        overlay(false);
        if (aoCtx.plan.reason) toast(aoCtx.plan.reason, true);
        else if (!aoCtx.plan.hit) toast('発注が必要な品番はありませんでした');
        renderOrderPanel();
      } catch (err) { overlay(false); console.error(err); toast('計算に失敗しました: ' + (err && err.message ? err.message : err), true); }
    }, 30);
  }
  function applyOrderPlan() {
    const { m, plan } = aoCtx;
    if (!plan) return;
    let n = 0;
    for (const o of plan.orders) { setEdit(m, o.r, o.c, o.qty); n++; }
    closePanel('ao', 'aoBg');
    render();
    toast(`${n}件を表に反映しました。内容は「変更内容」で確認できます`);
  }

  const BLANK = '\u0000blank';
  function colFilters(m) { return state.colFilters[m.sheet.name] || {}; }
  function setColFilter(m, c, f) {
    const cf = Object.assign({}, colFilters(m));
    if (f) cf[c] = f; else delete cf[c];
    if (Object.keys(cf).length) state.colFilters[m.sheet.name] = cf; else delete state.colFilters[m.sheet.name];
    savePrefs();
  }
  function isBlankCell(cl, text) {
    if (!cl || cl.v === null || cl.v === undefined || text === '') return true;
    if (cl.t === 'n' && cl.v === 0) return true;
    return /^[-－ー—\s]*$/.test(text);
  }
  function cellPasses(m, r, c, f) {
    const cl = m.cell(r, c);
    const text = m.text(cl);
    if (f.nonEmpty && isBlankCell(cl, text)) return false;
    if (f.min != null || f.max != null) {
      const v = cl && cl.t === 'n' ? cl.v : parseFloat(String(text).replace(/,/g, ''));
      if (Number.isNaN(v)) return false;
      if (f.min != null && v < f.min) return false;
      if (f.max != null && v > f.max) return false;
    }
    if (f.values) { const key = text === '' ? BLANK : text; if (!f.values.includes(key)) return false; }
    return true;
  }
  /** Returns a predicate deciding whether a data row passes the active filters, plus stats. */
  function rowFilter(m, skipCol) {
    const cfg = m.gridConfig;
    const lt = cfg && state.opts.ltFilter ? ltHiddenRows(m) : null;
    const cf = colFilters(m);
    const entries = Object.entries(cf).map(([c, f]) => [+c, f]).filter(([c]) => c !== skipCol);
    const wf = cfg && cfg.warnCol ? (state.warnFilter[m.sheet.name] || '') : '';
    const pass = (r) => {
      if (lt && lt.hidden.has(r)) return false;
      if (wf) {
        const g = groupOfRow(m, r);
        const w = g ? g.warn : '';
        if (wf === 'any' ? !w : wf === 'none' ? !!w : w !== wf) return false;
      }
      for (const [c, f] of entries) {
        if (f.grp) {
          const g = groupOfRow(m, r);
          if (!g) return false;
          const kr = f.grp === 'order' ? g.orderRow : g.demandRow;
          if (!kr) return false;
          const cl = m.cell(kr, c);
          if (isBlankCell(cl, m.text(cl))) return false;
          if (!cellPasses(m, kr, c, f)) return false;
        } else if (!cellPasses(m, r, c, f)) return false;
      }
      return true;
    };
    return { pass, lt, warn: wf, active: !!(lt && lt.hiddenGroups) || entries.length > 0 || !!wf, nfilters: entries.length };
  }
  function filterSummary(m, c, f) {
    let head = m.text(m.cell(m.headerRow, c)) || XlsxLite.indexToCol(c);
    if (m.gridConfig && c >= m.gridConfig.dayCol) {
      const hh = m.gridConfig.heads[c - 1];
      if (hh && hh.serial != null) { const pd = NumFmt.serialToDate(hh.serial); head = `${pd.M}/${pd.d}`; }
    }
    const parts = [];
    if (f.grp) parts.push(f.grp === 'order' ? '発注あり' : '所要あり');
    if (f.values) parts.push(`${f.values.length}件`);
    if (f.nonEmpty) parts.push('空白・0除く');
    if (f.min != null && f.max != null) parts.push(`${f.min}〜${f.max}`);
    else if (f.min != null) parts.push(`${f.min}以上`);
    else if (f.max != null) parts.push(`${f.max}以下`);
    return { head, desc: parts.join(' · ') };
  }

  // ---- column filter popup (Excel-like)
  let cfCtx = null;
  function openColFilter(m, c) {
    const hr = m.headerRow;
    const cur = colFilters(m)[c] || null;
    // candidate values: data rows passing the other filters
    const rf = rowFilter(m, c);
    const counts = new Map();
    let numeric = 0, total = 0;
    for (let r = hr + 1; r <= m.sheet.maxRow; r++) {
      if (m.hiddenRow(r) || !m.rowHasValue[r]) continue;
      if (!rf.pass(r)) continue;
      const cl = m.cell(r, c);
      const text = m.text(cl);
      const key = text === '' ? BLANK : text;
      counts.set(key, (counts.get(key) || 0) + 1);
      total++;
      if (cl && cl.t === 'n') numeric++;
    }
    const isNum = total > 0 && numeric / total > 0.6;
    const keys = Array.from(counts.keys()).sort((a, b) => {
      if (a === BLANK) return -1; if (b === BLANK) return 1;
      if (isNum) { const na = parseFloat(a), nb = parseFloat(b); if (!Number.isNaN(na) && !Number.isNaN(nb)) return na - nb; }
      return a.localeCompare(b, 'ja');
    });
    const head = m.text(m.cell(hr, c)) || XlsxLite.indexToCol(c);
    let title = head;
    if (m.gridConfig && c >= m.gridConfig.dayCol) {
      const hh = m.gridConfig.heads[c - 1];
      if (hh && hh.serial != null) { const pd = NumFmt.serialToDate(hh.serial); title = `${pd.M}/${pd.d}（${['日', '月', '火', '水', '木', '金', '土'][pd.wd]}）`; }
    }
    cfCtx = {
      m, c, keys, counts, isNum,
      sel: new Set(cur && cur.values ? cur.values : keys),
      nonEmpty: !!(cur && cur.nonEmpty),
      min: cur && cur.min != null ? cur.min : '',
      max: cur && cur.max != null ? cur.max : '',
      grp: cur && cur.grp ? cur.grp : null,
      q: '', picked: false, preQ: null,
    };
    $('cfGrp').hidden = !(m.gridConfig && m.gridConfig.kubunCol && c >= m.gridConfig.dayCol);
    $('cfTitle').textContent = `${title} のフィルター`;
    $('cfSearch').value = '';
    $('cfRange').hidden = !isNum;
    $('cfMin').value = cfCtx.min; $('cfMax').value = cfCtx.max;
    renderCfList();
    openPanel('cf', 'cfBg');
  }
  /** いま検索に一致している値。検索していなければ全部。 */
  function cfMatched(x) {
    return x.q ? x.keys.filter((k) => k !== BLANK && k.toLowerCase().indexOf(x.q) >= 0) : x.keys;
  }
  /** 検索語が変わったとき、Excel と同じく「一致した値だけ」を対象にする。 */
  function cfApplyQuery(x, q) {
    if (q === x.q) return;
    if (q) {
      if (x.preQ === null || x.preQ === undefined) x.preQ = new Set(x.sel); // 検索前の選択を控えておく
      x.q = q;
      x.sel = new Set(cfMatched(x));   // 一致しない値はここで外れる
    } else {
      x.q = '';
      if (x.preQ) { x.sel = x.preQ; x.preQ = null; }  // 検索をやめたら元に戻す
    }
    x.picked = false;
  }

  function renderCfList() {
    const x = cfCtx;
    if (!x) return;
    $('cfNonEmpty').classList.toggle('on', x.nonEmpty);
    for (const b of document.querySelectorAll('#cfGrp .fchip')) b.classList.toggle('on', b.dataset.grp === x.grp);
    const list = $('cfList');
    list.innerHTML = '';
    const keys = cfMatched(x);
    const LIMIT = 400;
    keys.slice(0, LIMIT).forEach((k) => {
      const b = el('button', 'cf-item' + (x.sel.has(k) ? ' on' : '') + (k === BLANK ? ' blank' : ''));
      const box = el('i', 'box'); box.appendChild(svgUse('i-check')); b.appendChild(box);
      b.appendChild(el('span', null, k === BLANK ? '(空白)' : k));
      b.appendChild(el('small', null, String(x.counts.get(k))));
      b.addEventListener('click', () => {
        // 既定は全選択なので、最初の 1 タップは「その値だけ」にする。
        // 検索してから選んだ 1 回目も同じ（2 回目以降は足し引きのトグル）。
        if (!x.picked && (x.q || x.keys.every((k2) => x.sel.has(k2)))) {
          x.picked = true; x.sel.clear(); x.sel.add(k); renderCfList(); return;
        }
        if (x.sel.has(k)) x.sel.delete(k); else x.sel.add(k);
        b.classList.toggle('on');
        updateCfStatus();
      });
      list.appendChild(b);
    });
    if (!keys.length) list.appendChild(el('div', 'cf-empty', '該当する値がありません'));
    else if (keys.length > LIMIT) list.appendChild(el('div', 'cf-empty', `他 ${keys.length - LIMIT} 件は検索で絞り込んでください`));
    updateCfStatus();
  }
  function updateCfStatus() {
    const x = cfCtx;
    const box = $('cfStatus');
    if (!x || !box) return;
    box.innerHTML = '';
    const all = x.keys.length;
    const n = x.keys.reduce((a, k) => a + (x.sel.has(k) ? 1 : 0), 0);
    box.appendChild(document.createTextNode('選択 '));
    box.appendChild(el('b', null, String(n)));
    box.appendChild(document.createTextNode(` / ${all} 件` + (n === all ? '（すべて表示）' : '')));
    if (x.q) box.appendChild(el('em', null, '　検索に一致した値だけが対象です'));
  }
  function applyColFilter() {
    const x = cfCtx;
    if (!x) return;
    x.preQ = null;
    const min = $('cfMin').value.trim() === '' ? null : parseFloat($('cfMin').value);
    const max = $('cfMax').value.trim() === '' ? null : parseFloat($('cfMax').value);
    const allSelected = x.keys.every((k) => x.sel.has(k));
    const f = { values: allSelected ? null : x.keys.filter((k) => x.sel.has(k)), nonEmpty: x.nonEmpty, min: Number.isNaN(min) ? null : min, max: Number.isNaN(max) ? null : max, grp: x.grp || null };
    const active = f.values || f.nonEmpty || f.min != null || f.max != null || f.grp;
    setColFilter(x.m, x.c, active ? f : null);
    closePanel('cf', 'cfBg');
    render();
  }
  // ---------------------------------------------------------------- grid view
  const measureCtx = document.createElement('canvas').getContext('2d');
  function textWidth(text, bold, px) {
    measureCtx.font = `${bold ? '700' : '400'} ${px}px ${getComputedStyle(document.body).fontFamily}`;
    return measureCtx.measureText(text).width;
  }

  function renderGrid(m, container) {
    const s = m.sheet;
    const cfg = m.gridConfig;
    const scroller = el('div', 'scroller');
    const wrap = el('div', 'gridwrap');
    const table = el('table', 'grid');
    const zoom = state.zooms[s.name] || 1;
    table.style.setProperty('--zoom', zoom);

    // columns
    let cols = [];
    let frozenColSet;
    if (cfg) {
      const shown = shownAttrCols(m);
      for (let c = 1; c < cfg.dayCol; c++) if (shown.has(c) && !m.hiddenCol(c)) cols.push(c);
      for (let c = cfg.dayCol; c <= s.maxCol; c++) {
        if (m.hiddenCol(c)) continue;
        if (state.opts.hideEmptyCols && !m.colHasValue[c]) continue;
        cols.push(c);
      }
      frozenColSet = new Set(cfg.keyCols.concat(cfg.kubunCol && shown.has(cfg.kubunCol) ? [cfg.kubunCol] : []));
    } else {
      for (let c = 1; c <= s.maxCol; c++) {
        if (m.hiddenCol(c)) continue;
        if (state.opts.hideEmptyCols && !m.colHasValue[c]) continue;
        cols.push(c);
      }
      frozenColSet = new Set(cols.filter((c) => c <= s.freeze.x));
    }
    const colPos = new Map(cols.map((c, i) => [c, i]));

    // rows
    const freezeY = cfg ? m.headerRow : Math.min(s.freeze.y, 6);
    let rows = visibleRows(m, state.opts.hideEmptyRows);
    const frozenRows = rows.filter((r) => r <= freezeY);
    const rf = m.headerRow ? rowFilter(m) : null;
    // 見出し行はフィルターの操作口なので、絞り込みで消さない（固定枠のないシート対策）
    const keepY = Math.max(freezeY, m.headerRow || 0);
    if (rf) rows = rows.filter((r) => r <= keepY || rf.pass(r));
    if (state.query) rows = rows.filter((r) => r <= keepY || rowMatches(m, r));
    const bodyRows = rows.filter((r) => r > freezeY);
    const cfActive = m.headerRow ? colFilters(m) : {};
    const showHead = state.opts.showHeaders;
    const baseFontPx = 13 * state.opts.fontScale;
    const today = todaySerial();

    // key columns (品番 / 品名): compact by default (about half of the text width);
    // scrolling further left past the 当日 column expands them to their full width.
    const keyFull = new Map(), keyCompact = new Map();
    if (cfg) {
      for (const c of cfg.keyCols) {
        const cap = /品名/.test(m.text(m.cell(m.headerRow, c))) ? 170 : 150;
        let need = textWidth(m.text(m.cell(m.headerRow, c)), true, baseFontPx);
        let n = 0;
        for (let r = m.headerRow + 1; r <= s.maxRow && n < 300; r++) {
          if (m.hiddenRow(r)) continue;
          const t = m.text(m.cell(r, c));
          if (!t) continue;
          n++;
          need = Math.max(need, textWidth(t, false, baseFontPx));
        }
        const full = Math.min(cap, Math.ceil(need) + 12);
        keyFull.set(c, full);
        keyCompact.set(c, Math.max(40, Math.ceil(full / 2)));
      }
    }
    if (cfg && cfg.kubunCol && !m.hiddenCol(cfg.kubunCol)) { keyFull.set(cfg.kubunCol, 42); keyCompact.set(cfg.kubunCol, 26); }
    const extraD = Array.from(keyFull.keys()).reduce((a, c) => a + keyFull.get(c) - keyCompact.get(c), 0);
    const colWidthPx = (c) => {
      const w = s.cols[c] && s.cols[c].width != null ? s.cols[c].width : s.defaultColWidth;
      let px = Math.round(w * 7.2 + 5);
      if (cfg) {
        if (keyFull.has(c)) px = keyCompact.get(c);
        else if (c === cfg.kubunCol) px = Math.min(px, 40);
        else if (c >= cfg.dayCol) px = Math.min(px, 62);
      }
      return Math.max(18, Math.min(420, px));
    };

    const cg = el('colgroup');
    let totalW = showHead ? 34 : 0;
    if (showHead) { const c0 = el('col'); c0.style.width = '34px'; cg.appendChild(c0); }
    for (const c of cols) {
      const ce = el('col');
      const w = colWidthPx(c);
      totalW += w;
      if (keyFull.has(c)) { table.style.setProperty('--kw' + c, w + 'px'); ce.style.width = `var(--kw${c})`; }
      else ce.style.width = w + 'px';
      cg.appendChild(ce);
    }
    table.appendChild(cg);
    table.style.setProperty('--tw', totalW + 'px');
    table.style.width = totalW + 'px';

    const tbody = el('tbody');
    table.appendChild(tbody);

    if (showHead) {
      const tr = el('tr');
      tr.className = 'frozen-r';
      let fz = 0;
      const th0 = el('th', 'rowhead frozen-r frozen-c', ''); th0.style.left = `var(--fl${fz++})`; tr.appendChild(th0);
      for (const c of cols) { const th = el('th', 'frozen-r' + (frozenColSet.has(c) ? ' frozen-c' : ''), XlsxLite.indexToCol(c)); if (frozenColSet.has(c)) th.style.left = `var(--fl${fz++})`; tr.appendChild(th); }
      tbody.appendChild(tr);
    }

    const renderedRowSet = new Set(rows);
    const skip = new Set();

    function buildRow(r) {
      const tr = el('tr');
      const isFrozen = r <= freezeY;
      if (isFrozen) tr.className = 'frozen-r';
      if (cfg && r === m.headerRow) tr.classList.add('hdr');
      if (cfg && cfg.warnCol && r > m.headerRow) {
        const wg = groupOfRow(m, r);
        if (wg && wg.warn) tr.classList.add(wg.warn === '▲' ? 'warn-r' : 'warn-y');
      }
      const ht = s.rows[r] && s.rows[r].ht ? s.rows[r].ht : s.defaultRowHeight;
      const hpx = Math.max(20, Math.round(ht * 1.34));
      let fz = 0;
      if (showHead) { const th = el('th', 'rowhead frozen-c' + (isFrozen ? ' frozen-r' : ''), String(r)); th.style.left = 'var(--fl0)'; fz = 1; tr.appendChild(th); }
      const rowCells = s.cells[r] || [];
      for (let i = 0; i < cols.length; i++) {
        const c = cols[i];
        const key = r + ',' + c;
        if (skip.has(key)) continue;
        const cell = rowCells[c];
        const st = m.styleOf(cell);
        const td = el('td');
        td.dataset.r = r; td.dataset.c = c;
        td.style.height = hpx + 'px';
        let colspan = 1, rowspan = 1;
        let mg = m.mergeAnchor.get(key);
        if (!mg && m.covered.has(key)) {
          const owner = s.merges.find((x) => r >= x.r1 && r <= x.r2 && c >= x.c1 && c <= x.c2);
          if (owner) {
            let firstR = owner.r1; while (firstR <= owner.r2 && !renderedRowSet.has(firstR)) firstR++;
            let firstC = owner.c1; while (firstC <= owner.c2 && !colPos.has(firstC)) firstC++;
            if (firstR === r && firstC === c) mg = owner;
            else continue;
          }
        }
        let content = cell;
        if (mg) {
          content = m.cell(mg.r1, mg.c1) || cell;
          for (let cc = mg.c1; cc <= mg.c2; cc++) if (colPos.has(cc) && cc !== c) colspan++;
          for (let rr = mg.r1; rr <= mg.r2; rr++) if (renderedRowSet.has(rr) && rr !== r) rowspan++;
          for (let rr = mg.r1; rr <= mg.r2; rr++) for (let cc = mg.c1; cc <= mg.c2; cc++) if (rr !== r || cc !== c) skip.add(rr + ',' + cc);
          if (colspan > 1) td.colSpan = colspan;
          if (rowspan > 1) td.rowSpan = rowspan;
        }
        const cst = content ? m.styleOf(content) : st;
        const info = m.info(content);
        let text = info.text;
        // date columns of requirement sheets: keep long fractions short (e.g. 21.3333 → 21.3)
        if (cfg && c >= cfg.dayCol && info.isNumber && content && content.t === 'n' && !Number.isInteger(content.v) && text.length > 6 && /^-?\d+\.\d{3,}$/.test(text)) text = String(Math.round(content.v * 10) / 10);
        const cls = [];
        let ev = null;
        if (cfg && r > m.headerRow && c >= cfg.dayCol) {
          ev = effVal(m, r, c);
          if (ev) { text = fmtQty(ev.v); cls.push(ev.kind === 'edit' ? 'edited' : 'derived', 'num'); }
          if (isEditable(m, r, c)) cls.push('editable');
        }
        let dhead = null;
        if (cfg && c >= cfg.dayCol && (r === m.headerRow || r === m.headerRow - 1)) {
          const hh = cfg.heads[c - 1];
          if (hh && hh.serial !== null && hh.serial !== undefined) {
            const pd = NumFmt.serialToDate(hh.serial);
            if (r === m.headerRow - 1) { text = `${pd.M}/${pd.d}`; dhead = 'dh1'; }
            else { text = ['日', '月', '火', '水', '木', '金', '土'][pd.wd]; dhead = 'dh2'; }
            cls.push(dhead);
            if (pd.wd === 6) cls.push('sat');
            if (pd.wd === 0) cls.push('sun');
            if (hh.serial === today) cls.push('today');
          }
        }
        if (text) {
          if (cfg && c === cfg.kubunCol) { td.appendChild(el('span', 'k1', text.charAt(0))); td.appendChild(el('span', 'kf', text)); }
          else if (keyFull.has(c) && r > m.headerRow) td.appendChild(el('span', 'kt', text));
          else td.textContent = text;
        }
        if (ev) td.appendChild(el('span', 'ov', fmtQty(ev.orig)));
        const h = cst.h;
        if (h === 'center' || h === 'centerContinuous') cls.push('ctr');
        else if (h === 'right') cls.push('rgt');
        else if (h === 'left') cls.push('lft');
        else if (info.isNumber || info.isDate) cls.push('num');
        if (cst.wrap && !(cfg && r > m.headerRow)) cls.push('wrap');
        if (cst.rot === 255) cls.push('vert');
        if (cst.font.bold) cls.push('b');
        if (cst.font.italic) cls.push('i');
        if (cst.font.strike) cls.push('strike');
        if (cfg && c === cfg.kubunCol) cls.push('kubun');
        if (cfg && r === m.headerRow && cfg.heads[c - 1] && cfg.heads[c - 1].serial === today) cls.push('today');
        // 項目行（見出し）はグレーで統一し、全列にフィルターアイコンを出す（アイコンは CSS）
        const isHead = !!m.headerRow && (r === m.headerRow || (cfg && r === m.headerRow - 1 && c >= cfg.dayCol));
        if (isHead) {
          cls.push('fh');
          if (cfActive[c]) cls.push('filt');
        }
        if (state.query && text && matches(text)) cls.push('hit');
        if (cls.length) td.className = cls.join(' ');
        if (cst.font.size && cst.font.size !== 11 && !cfg) td.style.fontSize = (cst.font.size / 11) + 'em';
        if (cst.font.color && !isWhiteish(cst.font.color)) td.style.color = cst.font.color;
        else if (cst.font.color && cst.fill && luminance(cst.fill) < 0.5) td.style.color = cst.font.color;
        if (state.opts.showFills && cst.fill && !isHead && !(cfg && r === m.headerRow) && !dhead) {
          td.style.background = cst.fill;
          if (luminance(cst.fill) < 0.45 && !cst.font.color) td.style.color = '#fff';
        }
        if (frozenColSet.has(c)) { td.classList.add('frozen-c'); td.style.left = `var(--fl${fz++})`; }
        if (keyFull.has(c) && !(cfg && c === cfg.kubunCol)) { td.classList.add('key'); if (text && textWidth(text, cst.font.bold, baseFontPx) + 10 > keyCompact.get(c)) td.classList.add('cut'); }
        if (isFrozen) td.classList.add('frozen-r');
        // Excel-like spill of text into empty neighbours
        if (text && !mg && !cst.wrap && cst.rot !== 255 && (!h || h === 'general' || h === 'left') && !info.isNumber && !info.isDate && !(cfg && c < cfg.dayCol)) {
          const px = baseFontPx * ((cst.font.size || 11) / 11);
          const need = textWidth(text, cst.font.bold, px) + 12;
          let have = colWidthPx(c);
          let j = i + 1, span = 1;
          while (have < need && j < cols.length) {
            const nc = cols[j];
            if (m.has(r, nc) || m.covered.has(r + ',' + nc) || m.mergeAnchor.has(r + ',' + nc) || frozenColSet.has(nc) !== frozenColSet.has(c)) break;
            const nst = m.styleOf(rowCells[nc]);
            if (state.opts.showFills && nst.fill && nst.fill !== cst.fill) break;
            have += colWidthPx(nc);
            skip.add(r + ',' + nc);
            span++; j++;
          }
          if (span > 1) td.colSpan = span;
        }
        tr.appendChild(td);
      }
      return tr;
    }

    for (const r of frozenRows) tbody.appendChild(buildRow(r));

    let pos = 0;
    const CHUNK = 120;
    const sentinel = el('div');
    sentinel.style.height = '1px';
    const io = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) more(); }, { root: scroller, rootMargin: '600px' });
    function more() {
      const end = Math.min(bodyRows.length, pos + CHUNK);
      const frag = document.createDocumentFragment();
      for (; pos < end; pos++) frag.appendChild(buildRow(bodyRows[pos]));
      tbody.appendChild(frag);
      if (pos >= bodyRows.length) { io.disconnect(); sentinel.remove(); }
    }
    more();

    wrap.appendChild(table);
    wrap.appendChild(sentinel);
    scroller.appendChild(wrap);
    container.appendChild(scroller);
    if (pos < bodyRows.length) io.observe(sentinel);

    setCount(container, (state.query ? `${bodyRows.length}行が該当` : `${bodyRows.length}行`) + (rf && rf.nfilters ? ` · ${rf.nfilters}列で絞り込み` : '') + (rf && rf.lt && rf.lt.hiddenGroups ? ` · ${rf.lt.hiddenGroups}品番を非表示` : ''));
    requestAnimationFrame(() => stickyOffsets(table));

    if (cfg && extraD > 0) {
      // over-scroll zone on the left: key columns grow from compact to full width
      const zoomOf = () => parseFloat(table.style.getPropertyValue('--zoom')) || 1;
      let lastSl = -1;
      const apply = () => {
        const z = zoomOf();
        const D = extraD * z;
        const sl = scroller.scrollLeft;
        if (sl === lastSl) return;
        lastSl = sl;
        const t = Math.max(0, Math.min(1, 1 - sl / D));
        wrap.style.setProperty('--sp', Math.min(sl, D) + 'px');
        let tw = totalW;
        for (const c of keyFull.keys()) {
          const w = Math.round(keyCompact.get(c) + (keyFull.get(c) - keyCompact.get(c)) * t);
          tw += w - keyCompact.get(c);
          table.style.setProperty('--kw' + c, w + 'px');
        }
        table.style.width = tw + 'px';
        table.classList.toggle('expanded', t > 0.98);
        table.classList.toggle('kfull', t > 0.5);
        stickyOffsets(table, true);
      };
      scroller.addEventListener('scroll', () => requestAnimationFrame(apply), { passive: true });
      requestAnimationFrame(() => {
        const D = extraD * zoomOf();
        wrap.style.setProperty('--sp', D + 'px');
        scroller.scrollLeft = D;
        apply();
      });
    }

    table.addEventListener('click', (ev) => {
      const td = ev.target.closest('td');
      if (!td || !td.dataset.r) return;
      const r = +td.dataset.r, c = +td.dataset.c;
      if (td.classList.contains('fh')) { hideCellInfo(); openColFilter(m, c); return; }
      if (td.classList.contains('editable')) { hideCellInfo(); openEditor(m, r, c); return; }
      const key = r + ',' + c;
      const mg = m.mergeAnchor.get(key) || s.merges.find((x) => r >= x.r1 && r <= x.r2 && c >= x.c1 && c <= x.c2);
      const cell = mg ? m.cell(mg.r1, mg.c1) : m.cell(r, c);
      const text = m.text(cell);
      if (!text) { hideCellInfo(); return; }
      let label = `${XlsxLite.indexToCol(c)}${r}`;
      if (cfg && r > m.headerRow) {
        const head = m.text(m.cell(m.headerRow, c));
        const name = cfg.keyCols.map((k) => m.text(m.cell(r, k))).filter(Boolean).join(' ');
        const kb = cfg.kubunCol ? m.text(m.cell(r, cfg.kubunCol)) : '';
        label = [name, kb, head].filter(Boolean).join(' · ') + `（${label}）`;
      }
      showCellInfo(label, text);
    });
    attachPinch(scroller, table, s.name);
  }

  function stickyOffsets(table, quick) {
    const zoom = parseFloat(table.style.getPropertyValue('--zoom')) || 1;
    if (!quick) {
      let top = 0;
      for (const tr of table.querySelectorAll('tr.frozen-r')) {
        for (const cell of tr.children) cell.style.top = top + 'px';
        top += tr.offsetHeight; // layout height: unaffected by CSS rotation / zoom
      }
    }
    const first = table.querySelector('tr');
    if (!first) return;
    // frozen column lefts from the colgroup (resolves CSS variables without measuring cells)
    const colEls = Array.from(table.querySelectorAll('colgroup col'));
    let left = 0, i = 0;
    for (const cell of first.children) {
      if (!cell.classList.contains('frozen-c')) break;
      table.style.setProperty('--fl' + i, left + 'px');
      const ce = colEls[i];
      left += ce ? parseFloat(getComputedStyle(ce).width) || 0 : cell.offsetWidth;
      i++;
    }
  }

  function attachPinch(scroller, table, sheetName) {
    let startDist = 0, startZoom = 1, pinching = false;
    const getZoom = () => parseFloat(table.style.getPropertyValue('--zoom')) || 1;
    const setZoom = (z) => {
      z = Math.max(0.45, Math.min(2.6, z));
      table.style.setProperty('--zoom', z.toFixed(3));
      state.zooms[sheetName] = z;
    };
    scroller.addEventListener('touchstart', (e) => {
      if (e.touches.length === 2) {
        pinching = true;
        startDist = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
        startZoom = getZoom();
      }
    }, { passive: true });
    scroller.addEventListener('touchmove', (e) => {
      if (!pinching || e.touches.length !== 2) return;
      e.preventDefault();
      const d = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
      setZoom(startZoom * (d / startDist));
    }, { passive: false });
    scroller.addEventListener('touchend', () => { if (pinching) { pinching = false; stickyOffsets(table); } });
    scroller.addEventListener('wheel', (e) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      setZoom(getZoom() * (e.deltaY < 0 ? 1.08 : 0.92));
      stickyOffsets(table);
    }, { passive: false });
  }

  // ---------------------------------------------------------------- cards view
  function renderCards(m, container) {
    const s = m.sheet;
    const scroller = el('div', 'scroller');
    const list = el('div', 'cards');
    const hr = m.headerRow;
    const cols = [];
    for (let c = 1; c <= s.maxCol; c++) if (!m.hiddenCol(c)) cols.push(c);
    const heads = cols.map((c) => {
      const cell = m.cell(hr, c);
      const text = m.text(cell);
      return { c, text: text || XlsxLite.indexToCol(c), hasHead: !!text, isDate: m.isDateCell(cell), serial: m.serialOf(cell) };
    });
    const dateCols = heads.filter((h) => h.isDate);
    const useSeries = dateCols.length >= 4;
    const seriesSet = new Set(useSeries ? dateCols.map((h) => h.c) : []);
    const tc = pickTitleCols(m, heads, hr);

    const metaRows = [];
    for (let r = 1; r < hr; r++) {
      if (m.hiddenRow(r) || !m.rowHasValue[r]) continue;
      const parts = [];
      for (const c of cols) {
        const cl = m.cell(r, c);
        if (!cl || cl.v === null || cl.v === undefined) continue;
        parts.push({ text: m.text(cl), isStr: cl.t === 's' });
      }
      if (!parts.some((p) => p.isStr)) continue;
      metaRows.push(parts);
    }
    if (metaRows.length) {
      const box = el('div', 'meta');
      for (const parts of metaRows) {
        if (parts.length === 1) { box.appendChild(el('h2', null, parts[0].text)); continue; }
        const kv = el('div', 'kv');
        for (let i = 0; i < parts.length; i++) {
          const sp = el('span');
          if (parts[i].isStr && i + 1 < parts.length && !(parts[i + 1].isStr && i + 2 < parts.length && !parts[i + 2].isStr)) {
            sp.appendChild(document.createTextNode(parts[i].text + ' '));
            sp.appendChild(el('b', null, parts[i + 1].text));
            i++;
          } else sp.appendChild(el('b', null, parts[i].text));
          kv.appendChild(sp);
        }
        box.appendChild(kv);
      }
      list.appendChild(box);
    }

    const rf = m.headerRow ? rowFilter(m) : null;
    const entries = [];
    for (let r = hr + 1; r <= s.maxRow; r++) {
      if (m.hiddenRow(r) || !m.rowHasValue[r]) continue;
      if (rf && !rf.pass(r)) continue;
      const key = tc.title ? m.text(m.cell(r, tc.title)) + '|' + (tc.sub ? m.text(m.cell(r, tc.sub)) : '') : null;
      const last = entries[entries.length - 1];
      if (useSeries && tc.badge && key && last && last.key === key && last.rows.length < 6) { last.rows.push(r); continue; }
      entries.push({ key, rows: [r], seq: entries.length + 1 });
    }
    const shown = state.query ? entries.filter((e) => e.rows.some((r) => rowMatches(m, r))) : entries;
    setCount(container, (state.query ? `${shown.length}件が該当` : `${shown.length}件`) + (rf && rf.nfilters ? ` · ${rf.nfilters}列で絞り込み` : '') + (rf && rf.lt && rf.lt.hiddenGroups ? ` · ${rf.lt.hiddenGroups}品番を非表示` : ''));
    if (!shown.length) list.appendChild(el('div', 'emptystate', state.query ? '該当するデータがありません' : 'データがありません'));

    let pos = 0;
    const CHUNK = 40;
    const sentinel = el('div');
    sentinel.style.height = '1px';
    const io = new IntersectionObserver((en) => { if (en.some((e) => e.isIntersecting)) more(); }, { root: scroller, rootMargin: '800px' });
    function more() {
      const end = Math.min(shown.length, pos + CHUNK);
      const frag = document.createDocumentFragment();
      for (; pos < end; pos++) frag.appendChild(buildCard(m, shown[pos], heads, tc, seriesSet));
      list.appendChild(frag);
      if (pos >= shown.length) { io.disconnect(); sentinel.remove(); }
    }
    more();
    list.appendChild(sentinel);
    scroller.appendChild(list);
    container.appendChild(scroller);
    if (pos < shown.length) io.observe(sentinel);
  }

  function pickTitleCols(m, heads, hr) {
    const textRatio = (c) => {
      let str = 0, n = 0;
      for (let r = hr + 1; r <= Math.min(hr + 40, m.sheet.maxRow); r++) { const cl = m.cell(r, c); if (cl && cl.v != null) { n++; if (cl.t === 's') str++; } }
      return n ? str / n : 0;
    };
    const idx = (heads.find((h) => /^(#|No\.?|№|NO|連番|番号)$/i.test(h.text)) || {}).c;
    let badge = (heads.find((h) => /^(区分|種別|状態|ステータス)$/.test(h.text)) || heads.find((h) => /区分|種別|状態|ステータス/.test(h.text)) || {}).c;
    if (badge && textRatio(badge) < 0.5) badge = undefined;
    let title = (heads.find((h) => /品番/.test(h.text)) || heads.find((h) => /品名|名称/.test(h.text)) || {}).c;
    if (!title) for (const h of heads.slice(0, 6)) { if (h.c !== idx && h.c !== badge && textRatio(h.c) > 0.7) { title = h.c; break; } }
    let sub = (heads.find((h) => h.c !== title && /品名|名称|手配先名|担当者名|内容/.test(h.text)) || {}).c;
    if (!sub) { const cand = heads.find((h) => h.c !== title && h.c !== badge && h.c !== idx && h.hasHead && textRatio(h.c) > 0.7); if (cand) sub = cand.c; }
    return { idx, title, sub, badge };
  }

  function valueOf(m, r, c) { return c ? m.text(m.cell(r, c)) : ''; }

  function buildCard(m, entry, heads, tc, seriesSet) {
    const r0 = entry.rows[0];
    {
      let n = 0, only = null;
      for (const h of heads) { const cl = m.cell(r0, h.c); if (cl && cl.v != null) { n++; only = cl; } }
      if (entry.rows.length === 1 && n === 1 && only.t === 's') return el('div', 'card notice', m.text(only));
    }
    const card = el('div', 'card');
    const head = el('div', 'card-head');
    head.appendChild(el('span', 'idx', valueOf(m, r0, tc.idx) || String(entry.seq)));
    const ttl = el('div', 'ttl');
    const tTitle = valueOf(m, r0, tc.title);
    const tSub = valueOf(m, r0, tc.sub);
    ttl.appendChild(el('b', null, tTitle || tSub || `${r0} 行目`));
    if (tTitle && tSub) ttl.appendChild(el('span', null, tSub));
    head.appendChild(ttl);
    if (entry.rows.length === 1) {
      const bc = tc.badge ? m.cell(r0, tc.badge) : null;
      if (bc && bc.t === 's') head.appendChild(el('span', 'badge', m.text(bc)));
    }
    card.appendChild(head);

    const fields = el('div', 'fields');
    let n = 0;
    const seen = new Map();
    const seriesRows = [];
    entry.rows.forEach((r, ri) => {
      const badgeText = tc.badge ? valueOf(m, r, tc.badge) : '';
      const pts = [];
      for (const h of heads) {
        if (h.c === tc.title || h.c === tc.sub || h.c === tc.idx) continue;
        if (h.c === tc.badge && entry.rows.length > 1) continue;
        const cell = m.cell(r, h.c);
        if (!cell || cell.v === null || cell.v === undefined) continue;
        const info = m.info(cell);
        if (!info.text) continue;
        if (seriesSet.has(h.c)) {
          if (cell.t === 'n' && cell.v === 0) continue;
          if (cell.t === 's' && /^[-－ー—]+$/.test(String(cell.v))) continue;
          pts.push({ label: shortDate(h.serial, h.text), text: info.text, neg: cell.t === 'n' && cell.v < 0 });
          continue;
        }
        const prev = seen.get(h.text);
        if (prev !== undefined && prev === info.text) continue;
        if (prev === undefined) seen.set(h.text, info.text);
        const label = prev !== undefined && badgeText ? `${h.text}（${badgeText}）` : h.text;
        const f = el('div', 'field' + (info.text.length > 16 ? ' wide' : ''));
        f.appendChild(el('div', 'k', label));
        const v = el('div', 'v' + (info.isNumber ? ' num' : '') + (cell.t === 'n' && cell.v < 0 ? ' neg' : ''));
        const st = m.styleOf(cell);
        if (state.opts.showFills && st.fill && luminance(st.fill) < 0.93) { const sw = el('i', 'sw'); sw.style.background = st.fill; v.appendChild(sw); }
        v.appendChild(document.createTextNode(info.text));
        if (state.query && matches(info.text)) v.style.background = '#fff3c4';
        f.appendChild(v);
        fields.appendChild(f);
        n++;
      }
      if (seriesSet.size) seriesRows.push({ label: badgeText || (entry.rows.length > 1 ? `${ri + 1}` : ''), pts });
    });
    card.appendChild(fields);
    if (n > 6) {
      fields.classList.add('collapsed');
      const btn = el('button', 'more', `すべて表示 (${n}項目)`);
      btn.addEventListener('click', () => { fields.classList.remove('collapsed'); btn.remove(); });
      card.appendChild(btn);
    }
    if (seriesRows.length) {
      const wrap = el('div', 'serieswrap');
      for (const sr of seriesRows) {
        const box = el('div', 'series');
        box.appendChild(el('div', 'k', (sr.label ? sr.label + ' · ' : '') + `日別 ${sr.pts.length}件`));
        if (sr.pts.length) {
          const row = el('div', 'row');
          const LIMIT = 24;
          sr.pts.forEach((p, i) => {
            const pt = el('span', 'pt' + (p.neg ? ' neg' : ''));
            if (i >= LIMIT) pt.hidden = true;
            pt.appendChild(el('i', null, p.label));
            pt.appendChild(el('b', null, p.text));
            row.appendChild(pt);
          });
          if (sr.pts.length > LIMIT) {
            const mb = el('button', 'morebtn', `+${sr.pts.length - LIMIT}`);
            mb.addEventListener('click', () => { for (const x of row.querySelectorAll('.pt[hidden]')) x.hidden = false; mb.remove(); });
            row.appendChild(mb);
          }
          box.appendChild(row);
        } else box.appendChild(el('div', 'empty', '値なし'));
        wrap.appendChild(box);
      }
      card.appendChild(wrap);
    }
    return card;
  }

  function shortDate(serial, fallback) {
    if (serial == null) return fallback;
    const p = NumFmt.serialToDate(serial);
    return `${p.M}/${p.d}`;
  }

  // ---------------------------------------------------------------- schedule matrix (出荷日 × ライン)
  function renderScheduleGrid(m, container) {
    const sc = m.schedule;
    const s = m.sheet;
    const blocks = sc.blocks.slice().sort((a, b) => a.serial - b.serial);
    const today = todaySerial();
    const data = blocks.map((b) => ({ block: b, groups: sc.groups.map((g) => collectGroup(m, sc, b, g)) }));
    const scroller = el('div', 'scroller');
    const wrap = el('div', 'gridwrap');
    const table = el('table', 'grid sched');
    const zoom = state.zooms[s.name + ':sched'] || 1;
    table.style.setProperty('--zoom', zoom);
    const LINE_W = 34, DAY_W = 184, MAX_ITEMS = 5;
    const cg = el('colgroup');
    const c0 = el('col'); c0.style.width = LINE_W + 'px'; cg.appendChild(c0);
    for (let i = 0; i < blocks.length; i++) { const ce = el('col'); ce.style.width = DAY_W + 'px'; cg.appendChild(ce); }
    table.appendChild(cg);
    table.style.width = (LINE_W + DAY_W * blocks.length) + 'px';
    const tbody = el('tbody');
    table.appendChild(tbody);

    // header row
    const hr = el('tr', 'frozen-r');
    const corner = el('th', 'corner frozen-r frozen-c', 'L');
    corner.style.left = '0px'; corner.style.top = '0px';
    hr.appendChild(corner);
    let todayIdx = -1;
    data.forEach((d, i) => {
      const th = el('th', 'frozen-r');
      th.style.top = '0px';
      const p = NumFmt.serialToDate(d.block.serial);
      const dh = el('div', 'dh' + (p.wd === 6 ? ' sat' : '') + (p.wd === 0 ? ' sun' : '') + (d.block.serial === today ? ' today' : ''));
      dh.appendChild(el('b', null, `${p.M}/${p.d}`));
      dh.appendChild(el('i', null, ['日', '月', '火', '水', '木', '金', '土'][p.wd] + (d.block.serial === today ? ' 今日' : '')));
      const cnt = d.groups.reduce((a, g) => a + g.items.length, 0);
      dh.appendChild(el('small', null, cnt ? `${cnt}件` : '—'));
      th.appendChild(dh);
      hr.appendChild(th);
      if (d.block.serial === today) todayIdx = i;
    });
    tbody.appendChild(hr);

    let shown = 0, total = 0;
    sc.groups.forEach((g, gi) => {
      const cells = data.map((d) => d.groups[gi]);
      const items = cells.map((c) => (state.query ? c.items.filter((it) => it.searchText.indexOf(state.query) >= 0) : c.items));
      const n = items.reduce((a, x) => a + x.length, 0);
      total += cells.reduce((a, c) => a + c.items.length, 0);
      if (state.query && !n && !matches(g.name)) return;
      shown += n;
      const tr = el('tr', n ? '' : 'idle');
      const lc = el('td', 'line-cell frozen-c');
      lc.style.left = '0px';
      const extras = cells[0] ? cells[0].extras : [];
      const short = (g.name || '').trim().charAt(0) || '·';
      const b = el('b', null, short);
      b.title = g.name;
      lc.dataset.name = g.name + (extras.length ? '\n' + extras.join(' / ') : '');
      lc.appendChild(b);
      tr.appendChild(lc);
      cells.forEach((c, i) => {
        const td = el('td', 'sc' + (i === todayIdx ? ' today' : ''));
        for (const st of c.status) td.appendChild(el('span', 'st ' + statusClass(st), st));
        if (items[i].length) {
          items[i].forEach((it, k) => {
            const row = el('div', 'si' + (it.qty === null ? ' note' : ''));
            if (it.fill && state.opts.showFills) { row.style.borderLeftColor = it.fill; row.style.background = it.fill + '40'; }
            else row.style.borderLeftColor = 'var(--green-mid)';
            row.appendChild(el('span', 'nm', it.name || '—'));
            for (const t of it.tags) row.appendChild(el('span', 'tg', t));
            if (it.qty !== null) row.appendChild(el('span', 'q', it.qty));
            if (k >= MAX_ITEMS && !state.query) row.hidden = true;
            td.appendChild(row);
          });
          if (items[i].length > MAX_ITEMS && !state.query) {
            const mb = el('button', 'smore', `+${items[i].length - MAX_ITEMS}件を表示`);
            mb.addEventListener('click', (ev) => { ev.stopPropagation(); for (const x of td.querySelectorAll('.si[hidden]')) x.hidden = false; mb.remove(); });
            td.appendChild(mb);
          }
        } else if (!c.status.length) td.appendChild(el('span', 'none', '·'));
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    });

    wrap.appendChild(table);
    scroller.appendChild(wrap);
    container.appendChild(scroller);
    setCount(container, state.query ? `${shown}件が該当` : `${blocks.length}日 · ${total}件`);
    // scroll so that today's column is the first visible date column
    if (todayIdx > 0) requestAnimationFrame(() => { scroller.scrollLeft = DAY_W * todayIdx * zoom; });
    table.addEventListener('click', (ev) => {
      const lc = ev.target.closest('.line-cell');
      if (lc) { showCellInfo('ライン', lc.dataset.name || ''); return; }
      const si = ev.target.closest('.si');
      if (!si) return;
      showCellInfo(si.closest('tr').querySelector('.line-cell').dataset.name.split('\n')[0], si.textContent);
    });
    attachPinch(scroller, table, s.name + ':sched');
  }

  // ---------------------------------------------------------------- daily (schedule) view
  function renderDaily(m, container) {
    const sc = m.schedule;
    const s = m.sheet;
    const blocks = sc.blocks.slice().sort((a, b) => a.serial - b.serial);
    const today = todaySerial();
    let sel = state.daySel[s.name];
    if (!blocks.some((b) => b.serial === sel)) {
      sel = (blocks.find((b) => b.serial === today) || blocks.find((b) => b.serial >= today) || blocks[blocks.length - 1]).serial;
    }
    state.daySel[s.name] = sel;
    const data = blocks.map((b) => ({ block: b, groups: sc.groups.map((g) => collectGroup(m, sc, b, g)) }));

    const dates = el('div', 'dates');
    for (const d of data) {
      const p = NumFmt.serialToDate(d.block.serial);
      const btn = el('button', 'date');
      if (p.wd === 6) btn.classList.add('sat');
      if (p.wd === 0) btn.classList.add('sun');
      if (d.block.serial === today) btn.classList.add('today');
      if (d.block.serial === sel) btn.classList.add('on');
      btn.appendChild(el('b', null, `${p.M}/${p.d}`));
      btn.appendChild(el('i', null, ['日', '月', '火', '水', '木', '金', '土'][p.wd] + (d.block.serial === today ? ' 今日' : '')));
      const cnt = d.groups.reduce((a, g) => a + g.items.length, 0);
      btn.appendChild(el('span', 'n', cnt ? `${cnt}件` : '—'));
      btn.addEventListener('click', () => { state.daySel[s.name] = d.block.serial; render(); });
      dates.appendChild(btn);
    }
    container.appendChild(dates);
    requestAnimationFrame(() => { const on = dates.querySelector('.date.on'); if (on) on.scrollIntoView({ inline: 'center', block: 'nearest' }); });

    const scroller = el('div', 'scroller');
    const list = el('div', 'daily');
    const cur = data.find((d) => d.block.serial === sel);
    const p = NumFmt.serialToDate(sel);
    let shown = 0, total = 0;
    for (const g of cur.groups) {
      const items = state.query ? g.items.filter((it) => it.searchText.indexOf(state.query) >= 0) : g.items;
      total += g.items.length;
      if (state.query && !items.length && !matches(g.name)) continue;
      shown += items.length;
      const card = el('div', 'line' + (items.length ? '' : ' idle'));
      const head = el('div', 'line-head');
      head.appendChild(el('b', null, g.name));
      head.appendChild(el('span', 'cnt', items.length ? `${items.length}件` : ''));
      for (const st of g.status) head.appendChild(el('span', 'st ' + statusClass(st), st));
      card.appendChild(head);
      if (g.extras.length) {
        const ex = el('div', 'extras');
        for (const e of g.extras) ex.appendChild(el('span', null, e));
        card.appendChild(ex);
      }
      if (items.length) {
        const ul = el('div', 'items');
        for (const it of items) ul.appendChild(buildItem(it));
        card.appendChild(ul);
      } else card.appendChild(el('div', 'none', '予定なし'));
      list.appendChild(card);
    }
    if (!list.children.length) list.appendChild(el('div', 'emptystate', '該当するデータがありません'));
    scroller.appendChild(list);
    container.appendChild(scroller);
    setCount(container, state.query ? `${shown}件が該当` : `${p.M}/${p.d} · ${total}件`);
  }

  function statusClass(text) {
    if (/停止|休/.test(text)) return 'stop';
    if (/残業/.test(text)) return 'warn';
    if (/定時/.test(text)) return 'ok';
    return '';
  }

  function collectGroup(m, sc, block, g) {
    const items = [], status = [], extras = [];
    const blockCols = new Set();
    for (const b of sc.allBlocks) for (let c = b.c1; c <= b.c2; c++) blockCols.add(c);
    for (let r = g.r1; r <= g.r2; r++) {
      if (m.hiddenRow(r)) continue;
      const row = m.sheet.cells[r];
      if (!row) continue;
      const cells = [];
      for (let c = block.c1; c <= block.c2; c++) {
        if (m.hiddenCol(c)) continue;
        const cl = row[c];
        if (!cl || cl.v === null || cl.v === undefined) continue;
        cells.push({ c, cl, info: m.info(cl), st: m.styleOf(cl) });
      }
      for (let c = 1; c < row.length; c++) {
        if (c === sc.groupCol || blockCols.has(c) || m.hiddenCol(c)) continue;
        const cl = row[c];
        if (cl && cl.v !== null && cl.v !== undefined) { const t = m.text(cl); if (t && !extras.includes(t)) extras.push(t); }
      }
      if (!cells.length) continue;
      const statusCells = cells.filter((x) => x.c === block.c2 && x.cl.t === 's');
      for (const x of statusCells) if (!status.includes(x.info.text)) status.push(x.info.text);
      const rest = cells.filter((x) => !statusCells.includes(x));
      if (!rest.length) continue;
      const item = { name: '', qty: null, tags: [], fill: null, r };
      for (const x of rest) {
        if (!item.name && x.cl.t === 's') { item.name = x.info.text; item.fill = x.st.fill; continue; }
        if (item.qty === null && x.info.isNumber) { item.qty = x.info.text; if (!item.fill) item.fill = x.st.fill; continue; }
        item.tags.push(x.info.text);
      }
      if (!item.name && item.tags.length) item.name = item.tags.shift();
      item.searchText = (item.name + ' ' + (item.qty || '') + ' ' + item.tags.join(' ')).toLowerCase();
      items.push(item);
    }
    return { name: g.name, items, status, extras };
  }

  function buildItem(it) {
    const d = el('div', 'item' + (it.qty === null ? ' note' : ''));
    if (it.fill && state.opts.showFills) { d.style.borderLeftColor = it.fill; d.style.background = it.fill + '55'; }
    d.appendChild(el('div', 'nm', it.name || '—'));
    for (const t of it.tags) d.appendChild(el('span', 'tg', t));
    if (it.qty !== null) d.appendChild(el('div', 'qty', it.qty));
    return d;
  }

  // ---------------------------------------------------------------- cell info popup
  function showCellInfo(addr, text) {
    $('cellAddr').textContent = addr;
    $('cellVal').textContent = text;
    $('cellinfo').classList.add('show');
  }
  function hideCellInfo() { $('cellinfo').classList.remove('show'); }

  // ---------------------------------------------------------------- bottom panels
  /** ソフトキーボードが覆う高さを --kb に入れ、パネルがその上に収まるようにする。 */
  const PANEL_TOP_GAP = 44;   // キーボードが出ているとき、上に残す高さ
  const PANEL_RATIO = 0.8;    // キーボードがないときの画面に対する高さ
  function syncKeyboardInset() {
    const vv = window.visualViewport;
    const rotated = document.body.classList.contains('rot90') || document.body.classList.contains('rotm90');
    // 画面を CSS で回転しているときは軸が合わないので押し上げない
    let kb = 0;
    if (vv && !rotated) kb = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
    const root = document.documentElement;
    root.style.setProperty('--kb', kb + 'px');
    // 高さは JS で px にして渡す。min()/env() の対応差で宣言ごと無効になるのを避ける
    const screenH = rotated ? window.innerWidth : window.innerHeight;
    const h = Math.max(220, Math.min(Math.round(screenH * PANEL_RATIO), screenH - kb - PANEL_TOP_GAP));
    root.style.setProperty('--panel-h', h + 'px');
  }
  // 端末の「戻る」で上から順に畳めるよう、開いているものを積んでおく
  const panelStack = [];
  function openPanel(id, bgId) {
    $(bgId).hidden = false; $(id).hidden = false;
    const i = panelStack.findIndex((p) => p.id === id);
    if (i >= 0) panelStack.splice(i, 1);
    panelStack.push({ id, bgId });
    syncKeyboardInset();
    requestAnimationFrame(() => { $(bgId).classList.add('show'); $(id).classList.add('show'); });
  }
  function closePanel(id, bgId) {
    const i = panelStack.findIndex((p) => p.id === id);
    if (i >= 0) panelStack.splice(i, 1);
    const p = $(id);
    const focused = p.contains(document.activeElement) ? document.activeElement : null;
    if (focused && focused.blur) focused.blur(); // キーボードを閉じてから畳む
    $(bgId).classList.remove('show'); p.classList.remove('show');
    setTimeout(() => { $(bgId).hidden = true; p.hidden = true; }, 220);
  }
  function syncSettings() {
    for (const sw of document.querySelectorAll('.switch[data-opt]')) sw.classList.toggle('on', !!state.opts[sw.dataset.opt]);
    document.body.classList.toggle('noblink', !state.opts.blink);
    $('fontVal').textContent = Math.round(state.opts.fontScale * 100) + '%';
    for (const b of document.querySelectorAll('#orientSeg button')) b.classList.toggle('on', b.dataset.orient === (state.opts.orient || 'auto'));
  }

  const VIEW_LABELS = { daily: ['日別', 'i-cal'], tana: ['棚卸', 'i-check'], stock: ['在庫', 'i-stock'], cards: ['カード', 'i-cards'], grid: ['表', 'i-grid'], raw: ['Excel', 'i-sheet'] };
  function openViewMenu() {
    if (!state.book) return;
    renderViewMenu();
    openPanel('viewMenu', 'viewMenuBg');
  }
  function renderViewMenu() {
    $('splitSw').classList.toggle('on', state.split);
    $('swapPanes').hidden = !state.split;
    const pseg = $('paneSeg');
    pseg.hidden = !state.split;
    pseg.innerHTML = '';
    if (state.split) {
      state.panes.forEach((pn, i) => {
        const mm = state.prepared.get(pn.idx);
        const b = el('button', i === state.active ? 'on' : '');
        b.textContent = `${i === 0 ? '上' : '下'}: ${mm ? mm.sheet.name : '未選択'}`;
        b.addEventListener('click', () => { state.active = i; renderViewMenu(); render(); });
        pseg.appendChild(b);
      });
    }
    $('viewSecLabel').textContent = state.split ? `表示方法（${state.active === 0 ? '上' : '下'}のペイン）` : '表示方法';
    const m = state.prepared.get(state.sheetIdx);
    if (m) { renderViewSeg(m); renderColsList(m); }
    else { $('viewSeg').innerHTML = ''; $('aoHead').hidden = true; $('aoOpen').hidden = true; $('colsHead').hidden = true; $('colsList').hidden = true; $('ltHead').hidden = true; $('warnHead').hidden = true; $('warnSeg').hidden = true; $('filtHead').hidden = true; $('filtList').hidden = true; }
  }
  function renderViewSeg(m) {
    const seg = $('viewSeg');
    seg.innerHTML = '';
    for (const v of availableViews(m)) {
      const b = el('button');
      b.appendChild(svgUse(VIEW_LABELS[v][1]));
      b.appendChild(document.createTextNode(VIEW_LABELS[v][0]));
      b.classList.toggle('on', v === state.view);
      b.addEventListener('click', () => {
        state.view = v;
        state.views[m.sheet.name] = v;
        savePrefs();
        renderViewSeg(m);
        renderColsList(m);
        render();
        // 全画面メニューだと裏の表示が見えないので、表示方法を選んだら閉じる
        closePanel('viewMenu', 'viewMenuBg');
      });
      seg.appendChild(b);
    }
  }
  function renderFilterPills(m) {
    const cf = m && m.headerRow ? colFilters(m) : {};
    const keys = Object.keys(cf);
    $('filtHead').hidden = !m || !m.headerRow;
    const box = $('filtList');
    box.hidden = !keys.length;
    box.innerHTML = '';
    for (const c of keys) {
      const { head, desc } = filterSummary(m, +c, cf[c]);
      const pill = el('span', 'fp');
      pill.appendChild(el('b', null, head));
      pill.appendChild(document.createTextNode(desc));
      const x = el('button', 'x'); x.appendChild(svgUse('i-x'));
      x.addEventListener('click', () => { setColFilter(m, +c, null); renderViewMenu(); render(); });
      pill.appendChild(x);
      box.appendChild(pill);
    }
    if (!keys.length && m && m.headerRow) box.hidden = false, box.appendChild(el('span', 'psub', 'フィルターなし'));
  }
  const WARN_OPTS = [['', 'すべて'], ['any', '▲と△'], ['▲', '▲ のみ'], ['△', '△ のみ'], ['none', '警告なし']];
  function renderWarnSeg(m) {
    const cfg = m.gridConfig;
    const show = !!(cfg && cfg.warnCol) && (state.view === 'grid' || state.view === 'cards');
    $('warnHead').hidden = !show;
    $('warnSeg').hidden = !show;
    if (!show) return;
    const cur = state.warnFilter[m.sheet.name] || '';
    const n = sheetGroups(m).reduce((a, g) => { if (g.warn === '▲') a.r++; else if (g.warn === '△') a.y++; return a; }, { r: 0, y: 0 });
    $('warnDesc').textContent = `${m.text(m.cell(m.headerRow, cfg.warnCol)) || '警告'}（▲ ${n.r}品番 / △ ${n.y}品番）で絞り込みます`;
    const seg = $('warnSeg');
    seg.innerHTML = '';
    for (const [v, label] of WARN_OPTS) {
      const b = el('button', 'fchip' + (v === '▲' ? ' w-r' : v === '△' ? ' w-y' : '') + (cur === v ? ' on' : ''));
      b.textContent = label;
      b.addEventListener('click', () => {
        if (v) state.warnFilter[m.sheet.name] = v; else delete state.warnFilter[m.sheet.name];
        savePrefs(); renderViewMenu(); render();
      });
      seg.appendChild(b);
    }
  }
  function renderColsList(m) {
    renderFilterPills(m);
    renderWarnSeg(m);
    const canOrder = !!(m.gridConfig && m.gridConfig.dayCol && m.gridConfig.kubunCol);
    $('aoHead').hidden = !canOrder;
    $('aoOpen').hidden = !canOrder;
    const cfg = m.gridConfig;
    const list = $('colsList');
    const ltShow = !!(cfg && cfg.ltCol) && (state.view === 'grid' || state.view === 'cards');
    $('ltHead').hidden = !ltShow;
    if (ltShow) {
      $('ltSw').classList.toggle('on', !!state.opts.ltFilter);
      const info = ltHiddenRows(m);
      $('ltDesc').textContent = `発注L/T×2（営業日）以内に所要・発注がない品番を隠す` + (info ? `（${info.hiddenGroups}/${info.groups}品番）` : '') + (info && info.estimated ? ` · L/T未設定 ${info.estimated}件は類似品名・最長L/Tで推定` : '');
    }
    const show = !!cfg && state.view === 'grid';
    $('colsHead').hidden = !show;
    list.hidden = !show;
    if (!show) return;
    list.innerHTML = '';
    const shown = shownAttrCols(m);
    for (const h of cfg.attr) {
      const locked = cfg.keyCols.includes(h.c);
      const b = el('button', 'colitem' + (shown.has(h.c) ? ' on' : '') + (locked ? ' locked' : ''));
      const box = el('i', 'box'); box.appendChild(svgUse('i-check')); b.appendChild(box);
      b.appendChild(el('span', null, h.text));
      if (locked || h.c === cfg.kubunCol) { const lk = el('em', 'lk'); lk.appendChild(svgUse('i-lock')); lk.appendChild(document.createTextNode('固定')); b.appendChild(lk); }
      b.appendChild(el('small', null, XlsxLite.indexToCol(h.c)));
      if (!locked) b.addEventListener('click', () => { setAttrColShown(m, h.c, !b.classList.contains('on')); b.classList.toggle('on'); render(); });
      list.appendChild(b);
    }
    const dayHead = el('div', 'colitem locked');
    const box = el('i', 'box'); box.appendChild(svgUse('i-check')); dayHead.classList.add('on'); dayHead.appendChild(box);
    dayHead.appendChild(el('span', null, `${m.text(m.cell(m.headerRow, cfg.dayCol)) || '当日'} 以降の日付列（常に表示・横スクロール）`));
    list.appendChild(dayHead);
  }

  // ---------------------------------------------------------------- events
  function bind() {
    $('pickBtn').addEventListener('click', () => $('fileInput').click());
    $('fileInput').addEventListener('change', (e) => { const f = e.target.files && e.target.files[0]; e.target.value = ''; openFile(f); });
    $('recentBtn').addEventListener('click', openRecent);

    // drawer
    $('btnMenu').addEventListener('click', () => { if (state.drawerOpen) closeDrawer(); else openDrawer(); });
    $('drawerChanges').addEventListener('click', () => { closeDrawer(); showChanges(); });
    $('edBg').addEventListener('click', () => closePanel('ed', 'edBg'));
    $('edClose').addEventListener('click', () => closePanel('ed', 'edBg'));
    $('edSave').addEventListener('click', saveEditor);
    $('edReset').addEventListener('click', () => { if (!edCtx) return; setEdit(edCtx.m, edCtx.r, edCtx.c, null); closePanel('ed', 'edBg'); edCtx = null; render(); });
    $('edMinus').addEventListener('click', () => { const x = parseFloat($('edVal').value) || 0; $('edVal').value = fmtQty(Math.max(0, x - 1)); updateEdNote(); });
    $('edPlus').addEventListener('click', () => { const x = parseFloat($('edVal').value) || 0; $('edVal').value = fmtQty(x + 1); updateEdNote(); });
    $('edVal').addEventListener('input', updateEdNote);
    $('edVal').addEventListener('keydown', (e) => { if (e.key === 'Enter') saveEditor(); });
    for (const b of document.querySelectorAll('#orientSeg button')) {
      b.addEventListener('click', () => { state.opts.orient = b.dataset.orient; savePrefs(); syncSettings(); applyOrientation(); if (state.book && $('home').hidden) render(); });
    }
    for (const b of document.querySelectorAll('#cfGrp .fchip')) {
      b.addEventListener('click', () => { if (!cfCtx) return; cfCtx.grp = cfCtx.grp === b.dataset.grp ? null : b.dataset.grp; renderCfList(); });
    }
    let orientTimer = null;
    window.addEventListener('resize', () => { clearTimeout(orientTimer); orientTimer = setTimeout(() => { if (applyOrientation() && state.book && $('home').hidden) render(); }, 120); });
    $('drawerBg').addEventListener('click', closeDrawer);
    $('drawerLoad').addEventListener('click', () => { closeDrawer(); showHome(); });
    $('drawerSettings').addEventListener('click', () => { closeDrawer(); syncSettings(); setTimeout(() => openPanel('panel', 'panelBg'), 120); });
    $('drawerAbout').addEventListener('click', () => {
      closeDrawer();
      $('aboutVer').textContent = APP_VERSION;
      $('aboutDate').textContent = APP_DATE;
      $('aboutMode').textContent = NATIVE ? 'Android アプリ版（APK・端末内で完結）' : 'ブラウザ版（Web）';
      $('aboutFile').textContent = state.fileMeta ? `${state.fileMeta.name}（${fmtBytes(state.fileMeta.size)}）` : '—';
      renderAboutUpdate();
      checkForUpdate(true);
      setTimeout(() => openPanel('about', 'aboutBg'), 120);
    });
    $('updNow').addEventListener('click', applyUpdate);
    $('updHide').addEventListener('click', () => { updateDismissed = true; $('updbar').hidden = true; });
    $('aboutCheck').addEventListener('click', () => { $('aboutLatest').textContent = '確認中…'; updateDismissed = false; checkForUpdate(true); });
    $('aboutUpdate').addEventListener('click', applyUpdate);
    $('aboutRelease').addEventListener('click', () => openReleasePage());
    if (NATIVE) {
      $('aboutUpdate').textContent = '新しい APK を入手';
      $('aboutFineUpd').textContent = 'アプリ版は画面一式を端末内に持っています。更新は配布ページから新しい APK を入れるだけで、上書きインストールされます。取り込んだファイルと変更内容は消えません。';
    }
    // 自動発注・CSV
    $('aoBg').addEventListener('click', () => closePanel('ao', 'aoBg'));
    $('aoClose').addEventListener('click', () => closePanel('ao', 'aoBg'));
    $('aoRun').addEventListener('click', runOrderCalc);
    $('aoApply').addEventListener('click', applyOrderPlan);
    $('aoCsv').addEventListener('click', () => shareOrderCsv('share'));
    $('aoCsvSave').addEventListener('click', () => shareOrderCsv('save'));
    $('aoOpen').addEventListener('click', () => { closePanel('viewMenu', 'viewMenuBg'); setTimeout(openOrderPanel, 240); });

    // 実棚入力
    $('cntBg').addEventListener('click', () => closePanel('cnt', 'cntBg'));
    $('cntClose').addEventListener('click', () => closePanel('cnt', 'cntBg'));
    for (const b of document.querySelectorAll('#cnt .ed-step')) {
      b.addEventListener('click', () => { if (cntCtx) cntStep(b.dataset.step, +b.dataset.d); });
    }
    $('cntBundle').addEventListener('input', (e) => { if (cntCtx) { cntCtx.b = Math.max(0, parseInt(e.target.value, 10) || 0); renderCount(); } });
    $('cntPiece').addEventListener('input', (e) => { if (cntCtx) { const v = cntCtx.dec ? parseFloat(e.target.value) : parseInt(e.target.value, 10); cntCtx.p = Math.max(0, v || 0); renderCount(); } });
    $('cntUnit').addEventListener('input', (e) => { if (cntCtx) { cntCtx.unit = Math.max(1, parseInt(e.target.value, 10) || 1); renderCount(); } });
    $('cntSame').addEventListener('click', () => { const x = cntCtx; if (!x || x.rec.qty === null) return; setCntTotal(x.rec.qty); });
    $('cntZero').addEventListener('click', () => setCntTotal(0));
    $('cntPrev').addEventListener('click', () => { if (cntCtx && cntCtx.prev !== null) setCntTotal(cntCtx.prev); });
    $('cntSave').addEventListener('click', () => saveCount(false));
    $('cntNext').addEventListener('click', () => saveCount(true));
    for (const b of document.querySelectorAll('#cntWhyChips .fchip')) {
      b.addEventListener('click', () => { const i = $('cntWhy'); i.value = i.value === b.textContent ? '' : b.textContent; });
    }
    $('rptSheet').addEventListener('click', () => { if (rptCtx && rptCtx.tana) shareTanaSheet(); });
    $('cntClear').addEventListener('click', () => {
      const x = cntCtx;
      if (!x) return;
      putCount(x.m, x.rec, null);
      closePanel('cnt', 'cntBg');
      if (x.onSaved) x.onSaved();
      cntCtx = null;
    });
    // 報告資料
    $('rptBg').addEventListener('click', () => closePanel('rpt', 'rptBg'));
    $('rptClose').addEventListener('click', () => closePanel('rpt', 'rptBg'));
    $('rptShare').addEventListener('click', () => (rptCtx && rptCtx.tana ? shareTana('share') : shareStocktake('share')));
    $('rptSave').addEventListener('click', () => (rptCtx && rptCtx.tana ? shareTana('save') : shareStocktake('save')));

    $('aboutBg').addEventListener('click', () => closePanel('about', 'aboutBg'));
    $('aboutClose').addEventListener('click', () => closePanel('about', 'aboutBg'));

    // settings
    $('panelBg').addEventListener('click', () => closePanel('panel', 'panelBg'));
    $('panelClose').addEventListener('click', () => closePanel('panel', 'panelBg'));
    $('clearCache').addEventListener('click', async () => {
      try { await idbDel('last'); toast('保存したファイルを削除しました'); refreshRecentButton(); } catch (e) { toast('削除できませんでした', true); }
      closePanel('panel', 'panelBg');
    });
    for (const sw of document.querySelectorAll('.switch[data-opt]')) {
      sw.addEventListener('click', () => {
        const k = sw.dataset.opt;
        state.opts[k] = !state.opts[k];
        savePrefs();
        syncSettings();
        if (state.book && $('home').hidden) render();
      });
    }
    const stepFont = (d) => {
      state.opts.fontScale = Math.max(0.7, Math.min(1.8, Math.round((state.opts.fontScale + d) * 10) / 10));
      savePrefs(); syncSettings(); if (state.book && $('home').hidden) render();
    };
    $('fontMinus').addEventListener('click', () => stepFont(-0.1));
    $('fontPlus').addEventListener('click', () => stepFont(0.1));

    // view menu (FAB)
    $('fab').addEventListener('click', openViewMenu);
    $('viewMenuBg').addEventListener('click', () => closePanel('viewMenu', 'viewMenuBg'));
    $('viewMenuClose').addEventListener('click', () => closePanel('viewMenu', 'viewMenuBg'));
    $('cfBg').addEventListener('click', () => closePanel('cf', 'cfBg'));
    $('cfClose').addEventListener('click', () => closePanel('cf', 'cfBg'));
    $('cfApply').addEventListener('click', applyColFilter);
    $('cfReset').addEventListener('click', () => { if (cfCtx) { setColFilter(cfCtx.m, cfCtx.c, null); closePanel('cf', 'cfBg'); render(); } });
    $('cfAll').addEventListener('click', () => { if (!cfCtx) return; cfCtx.picked = true; cfCtx.preQ = null; for (const k of cfMatched(cfCtx)) cfCtx.sel.add(k); renderCfList(); });
    $('cfNone').addEventListener('click', () => { if (!cfCtx) return; cfCtx.picked = true; cfCtx.preQ = null; for (const k of cfMatched(cfCtx)) cfCtx.sel.delete(k); renderCfList(); });
    $('cfNonEmpty').addEventListener('click', () => { if (!cfCtx) return; cfCtx.nonEmpty = !cfCtx.nonEmpty; renderCfList(); });
    let cfTimer = null;
    $('cfSearch').addEventListener('input', (e) => {
      clearTimeout(cfTimer);
      cfTimer = setTimeout(() => {
        if (!cfCtx) return;
        cfApplyQuery(cfCtx, e.target.value.trim().toLowerCase());
        renderCfList();
      }, 200);
    });
    $('cfSearch').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.blur(); });
    $('filtClear').addEventListener('click', () => { const m = state.prepared.get(state.sheetIdx); if (!m) return; delete state.colFilters[m.sheet.name]; savePrefs(); renderViewMenu(); render(); });
    $('ltSw').addEventListener('click', () => { state.opts.ltFilter = !state.opts.ltFilter; savePrefs(); renderViewMenu(); render(); });
    $('splitSw').addEventListener('click', async () => { await setSplit(!state.split); renderViewMenu(); });
    $('swapPanes').addEventListener('click', () => {
      state.panes.reverse();
      state.active = 1 - state.active;
      savePrefs(); renderViewMenu(); render();
    });
    $('colsReset').addEventListener('click', () => {
      const m = state.prepared.get(state.sheetIdx);
      if (!m) return;
      delete state.colVis[m.sheet.name];
      savePrefs();
      renderColsList(m);
      render();
    });
    let searchTimer = null;
    $('searchInput').addEventListener('input', (e) => {
      const v = e.target.value.trim().toLowerCase();
      $('searchBox').classList.toggle('has', !!v);
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => { state.query = v; $('fabDot').hidden = !v; render(); }, 250);
    });
    $('searchClear').addEventListener('click', () => { $('searchInput').value = ''; $('searchBox').classList.remove('has'); state.query = ''; $('fabDot').hidden = true; render(); });
    $('searchInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.target.blur(); closePanel('viewMenu', 'viewMenuBg'); } });

    document.addEventListener('click', (e) => { if (!e.target.closest('.grid') && !e.target.closest('.cellinfo')) hideCellInfo(); });

    const home = $('home');
    ['dragenter', 'dragover'].forEach((t) => home.addEventListener(t, (e) => { e.preventDefault(); home.classList.add('drag'); }));
    ['dragleave', 'drop'].forEach((t) => home.addEventListener(t, (e) => { e.preventDefault(); home.classList.remove('drag'); }));
    home.addEventListener('drop', (e) => { const f = e.dataTransfer.files && e.dataTransfer.files[0]; if (f) openFile(f); });

    window.addEventListener('resize', () => { const t = document.querySelector('table.grid'); if (t) stickyOffsets(t); });

    // ソフトキーボードの開閉に合わせてパネルの高さを詰める
    const vv = window.visualViewport;
    if (vv) {
      vv.addEventListener('resize', syncKeyboardInset);
      vv.addEventListener('scroll', syncKeyboardInset);
    }
    window.addEventListener('resize', syncKeyboardInset);
    document.addEventListener('focusin', (e) => { if (e.target && e.target.matches && e.target.matches('input, textarea')) setTimeout(syncKeyboardInset, 60); });
    document.addEventListener('focusout', () => setTimeout(syncKeyboardInset, 60));
  }

  function renderTargetChips() {
    const box = $('targetChips');
    box.innerHTML = '';
    box.appendChild(el('span', 'chip', START_SHEET));
    box.appendChild(el('span', 'chip muted', `${BOUNDARY_SHEET} より右`));
    for (const n of ['ハコ_直近', 'ハコ', 'パット_直近', '各業者…']) box.appendChild(el('span', 'chip', n));
  }

  async function init() {
    loadPrefs();
    bind();
    renderTargetChips();
    syncSettings();
    $('drawerVer').textContent = 'Ver ' + APP_VERSION + (NATIVE ? '（アプリ版）' : '');
    $('drawerBrandVer').textContent = 'v' + APP_VERSION;
    document.body.classList.toggle('native', !!NATIVE);
    document.documentElement.style.setProperty('--scale', state.opts.fontScale);
    document.body.classList.toggle('noblink', !state.opts.blink);
    applyOrientation();
    syncKeyboardInset();
    // stale HTML + new JS (or the reverse) must never run together: reload once with a cache-busting URL
    const htmlVer = document.documentElement.getAttribute('data-ver');
    if (htmlVer !== APP_VERSION && !sessionStorage.getItem('ov-reloaded')) {
      sessionStorage.setItem('ov-reloaded', '1');
      location.replace(location.pathname + '?r=' + Date.now());
      return;
    }
    sessionStorage.removeItem('ov-reloaded');
    if (NATIVE && 'serviceWorker' in navigator) {
      // アプリ版は画面一式を APK に同梱している。キャッシュが古い版を返すのを防ぐため、
      // 以前 Web 版で登録された Service Worker が残っていれば外しておく。
      navigator.serviceWorker.getRegistrations()
        .then((rs) => Promise.all(rs.map((r) => r.unregister().catch(() => null))))
        .catch(() => {});
      if (window.caches) caches.keys().then((ks) => ks.forEach((k) => caches.delete(k))).catch(() => {});
    } else if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('sw.js').catch(() => {});
      let hadController = !!navigator.serviceWorker.controller;
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        // 新しい版が制御を取った。HTML/JS/CSS の版が混ざらないよう読み込み直す
        if (!hadController) { hadController = true; return; }
        hadController = true;
        if (document.querySelector('.panel.show')) { updateDismissed = false; checkForUpdate(true); return; }
        location.reload();
      });
    }
    // ホーム画面の PWA は復帰時にページが再読み込みされないので、そのたびに版を確認する
    document.addEventListener('visibilitychange', () => { if (!document.hidden) checkForUpdate(false); });
    window.addEventListener('focus', () => checkForUpdate(false));
    checkForUpdate(false);
    if ('launchQueue' in window && window.launchQueue.setConsumer) {
      window.launchQueue.setConsumer(async (params) => {
        if (params.files && params.files.length) openFile(await params.files[0].getFile());
      });
    }
    showHome();
    const rec = await refreshRecentButton();
    if (rec && state.opts.autoOpen) openRecent();
  }

  // Android アプリ版の「戻る」から呼ぶ。開いているものがあれば畳んで true を返す。
  window.OrderViewNative = {
    /** アプリ版: 選んだファイルをアプリ内へ写し取っている間の進み具合（MainActivity から呼ぶ）。 */
    pickProgress(phase, done, total, attempt) {
      const size = total > 0 ? ` / ${fmtBytes(total)}` : '';
      const again = attempt > 1 ? `（${attempt}回目）` : '';
      if (phase === 'start') overlay(true, 'ファイルを受け取り中…', 0, 'クラウドのファイルは端末へのダウンロードを待っています');
      else if (phase === 'copy') overlay(true, 'ファイルを受け取り中…' + again, total > 0 ? Math.min(99, (100 * done) / total) : 0, `${fmtBytes(done)}${size}`);
      else if (phase === 'retry') overlay(true, `受信が止まったので、つなぎ直しています${again}`, 0, '電波の良い場所だと早く終わります');
      else if (phase === 'fail') overlay(false);
    },
    back() {
      if (panelStack.length) {
        const top = panelStack[panelStack.length - 1];
        closePanel(top.id, top.bgId);
        return true;
      }
      const dr = $('drawer');
      if (dr && dr.classList.contains('show')) { closeDrawer(); return true; }
      return false;
    },
  };

  window.OrderViewer = { state, openFile, version: APP_VERSION, checkUpdate: checkForUpdate, applyUpdate, debug: { ltHiddenRows, addBusinessDays, todaySerial, sheetGroups, collectChanges, buildChangesXlsx } };
  init();
})();
