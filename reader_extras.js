'use strict';
/* ===== Оқу ыңғайлылығы =====
 * • Мәтін қабаты: беттегі мәтінді тінтуірмен белгілеп көшіруге болады
 * • Кітап ішінен іздеу (Ctrl+F): нәтижелер бетте сары түспен белгіленеді
 * • Соңғы оқылған бет және соңғы кітаптар тізімі
 * • Түнгі режим, толық экран */

/* ---------- 1. Мәтін қабаты ---------- */
const TL = { task: null, divs: [], strs: [], page: 0 };
async function buildTextLayer(pg, vp) {
  const box = $('textLayer');
  if (TL.task) { try { TL.task.cancel(); } catch { } TL.task = null; }
  box.replaceChildren(); TL.divs = []; TL.strs = []; TL.page = 0;
  box.style.setProperty('--scale-factor', vp.scale);
  try {
    const divs = [], strs = [];
    const task = pdfjsLib.renderTextLayer({
      textContentSource: pg.streamTextContent({ includeMarkedContent: false }),
      container: box, viewport: vp, textDivs: divs, textContentItemsStr: strs
    });
    TL.task = task;
    await task.promise;
    if (TL.task !== task) return;
    TL.divs = divs; TL.strs = strs; TL.page = pg.pageNumber;
    applyHighlights();
  } catch (e) { if (e && e.name !== 'AbortException') console.warn('Мәтін қабаты:', e); }
}
window.afterPageRender = (pg, vp) => { buildTextLayer(pg, vp); };

/* ---------- 2. Іздеу ---------- */
const S = { q: '', results: [], idx: -1, texts: {}, doc: null, busy: false, token: 0 };
/* Беттің мәтіні + әр таңбаның қай элементте тұрғаны (белгілеу үшін) */
async function pageIndex(doc, n) {
  if (S.doc !== doc) { S.doc = doc; S.texts = {}; }
  if (S.texts[n]) return S.texts[n];
  const tc = await (await doc.getPage(n)).getTextContent({ includeMarkedContent: false });
  let text = ''; const map = []; // map[i] = [элемент, сол элементтегі таңба]
  tc.items.forEach((it, k) => {
    if (typeof it.str !== 'string') return;
    for (let c = 0; c < it.str.length; c++) { text += it.str[c]; map.push([k, c]); }
    if (it.hasEOL) { text += ' '; map.push([-1, -1]); }
  });
  return (S.texts[n] = { low: text.toLowerCase().replace(/\s/g, ' '), raw: text, map });
}
async function runSearch(q) {
  q = q.trim(); const my = ++S.token;
  S.q = q; S.results = []; S.idx = -1; applyHighlights(); updateSearchUi();
  if (q.length < 2 || !pdfDoc) { updateSearchUi(); return; }
  const doc = pdfDoc, needle = q.toLowerCase().replace(/\s+/g, ' ');
  S.busy = true; updateSearchUi();
  const order = []; for (let i = 0; i < doc.numPages; i++) order.push(((page - 1 + i) % doc.numPages) + 1); // ағымдағы беттен бастап
  const found = {};
  for (let s = 0; s < order.length; s += 8) {
    await Promise.all(order.slice(s, s + 8).map(async n => {
      const ix = await pageIndex(doc, n); const hits = [];
      let p = ix.low.indexOf(needle);
      while (p >= 0) { hits.push({ page: n, start: p, end: p + needle.length }); p = ix.low.indexOf(needle, p + 1); }
      found[n] = hits;
    }));
    if (my !== S.token || doc !== pdfDoc) return;
    S.results = Object.keys(found).map(Number).sort((a, b) => a - b).flatMap(n => found[n]);
    if (S.idx < 0 && S.results.length) {
      const first = S.results.findIndex(r => r.page >= page);
      S.idx = first >= 0 ? first : 0;
      showResult();
    }
    updateSearchUi();
  }
  S.busy = false; updateSearchUi();
  if (!S.results.length) $('searchCount').textContent = 'табылмады';
}
function showResult() {
  const r = S.results[S.idx]; if (!r) return;
  if (r.page !== page) goTo(r.page); else applyHighlights();
  updateSearchUi();
}
function step(d) {
  if (!S.results.length) return;
  S.idx = (S.idx + d + S.results.length) % S.results.length; showResult();
}
function updateSearchUi() {
  const c = $('searchCount'); if (!c) return;
  if (!S.q || S.q.length < 2) c.textContent = '';
  else if (S.results.length) c.textContent = `${S.idx + 1} / ${S.results.length}${S.busy ? '…' : ''}`;
  else c.textContent = S.busy ? 'ізделуде…' : 'табылмады';
}
/* Ағымдағы беттегі табылған жерлерді мәтін қабатында белгілеу */
function applyHighlights() {
  // ескі белгілерді алып тастау
  TL.divs.forEach((d, k) => { if (d._hl) { d.textContent = TL.strs[k]; d._hl = false; } });
  if (!S.q || !S.results.length || TL.page !== page || S.doc !== pdfDoc) return;
  const ix = S.texts[page]; if (!ix) return;
  const cur = S.results[S.idx];
  const perItem = {}; // элемент → [[басы, соңы, ағымдағы ма]]
  for (const r of S.results.filter(r => r.page === page)) {
    for (let i = r.start; i < r.end; i++) {
      const [k, c] = ix.map[i] || [-1, -1]; if (k < 0) continue;
      const arr = perItem[k] || (perItem[k] = []);
      const last = arr[arr.length - 1];
      if (last && last[1] === c && last[2] === (r === cur)) last[1] = c + 1; else arr.push([c, c + 1, r === cur]);
    }
  }
  let curEl = null;
  for (const [k, ranges] of Object.entries(perItem)) {
    const d = TL.divs[k], s = TL.strs[k]; if (!d || typeof s !== 'string') continue;
    d.textContent = ''; let pos = 0;
    for (const [a, b, isCur] of ranges) {
      if (a > pos) d.append(s.slice(pos, a));
      const m = document.createElement('span'); m.className = 'hl' + (isCur ? ' cur' : ''); m.textContent = s.slice(a, b);
      d.append(m); if (isCur && !curEl) curEl = m; pos = b;
    }
    if (pos < s.length) d.append(s.slice(pos));
    d._hl = true;
  }
  if (curEl) curEl.scrollIntoView({ block: 'center', inline: 'nearest' });
}
function openSearch() {
  if ($('screenReader').classList.contains('hidden')) return;
  $('searchBar').classList.remove('hidden');
  const inp = $('searchInput'); inp.focus(); inp.select();
  // белгіленген мәтін болса, соны іздейміз
  const sel = String(getSelection() || '').trim();
  if (sel && sel.length < 80 && !sel.includes('\n') && sel !== inp.value) { inp.value = sel; runSearch(sel); }
}
function closeSearch() {
  $('searchBar').classList.add('hidden'); S.q = ''; S.results = []; S.idx = -1; S.token++; applyHighlights();
}
let searchTimer;
$('searchInput').addEventListener('input', e => { clearTimeout(searchTimer); searchTimer = setTimeout(() => runSearch(e.target.value), 300); });
$('searchInput').addEventListener('keydown', e => {
  if (e.key === 'Enter') { e.preventDefault(); if (S.q !== e.target.value.trim()) runSearch(e.target.value); else step(e.shiftKey ? -1 : 1); }
  else if (e.key === 'Escape') { e.preventDefault(); closeSearch(); }
});
$('searchPrev').onclick = () => step(-1);
$('searchNext').onclick = () => step(1);
$('searchClose').onclick = closeSearch;
$('searchBtn').onclick = openSearch;

/* ---------- 3. Соңғы кітаптар және соңғы бет ---------- */
const RECENT_KEY = 'aikitap_recent';
const recent = {
  get list() { try { return JSON.parse(localStorage.getItem(RECENT_KEY) || '[]'); } catch { return []; } },
  set list(v) { try { localStorage.setItem(RECENT_KEY, JSON.stringify(v.slice(0, 12))); } catch { } },
  upsert(entry) { const l = this.list.filter(x => x.key !== entry.key); const old = this.list.find(x => x.key === entry.key) || {}; l.unshift({ ...old, ...entry, when: Date.now() }); this.list = l; },
  remove(key) { this.list = this.list.filter(x => x.key !== key); }
};
let currentKey = '';
window.onBookOpened = info => {
  currentKey = info.key;
  const old = recent.list.find(x => x.key === info.key);
  recent.upsert({ key: info.key, title: info.title, path: info.path || (old && old.path) || '', pages: info.pages, page: old ? old.page : 1 });
  renderRecent();
  return old ? old.page : 1;
};
let saveTimer;
window.onPageChanged = n => {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const l = recent.list, e = l.find(x => x.key === currentKey);
    if (e) { e.page = n; e.when = Date.now(); recent.list = l; renderRecent(); }
  }, 600);
};
function renderRecent() {
  const box = $('recentList'), wrap = $('recentWrap'); if (!box) return;
  const list = recent.list;
  wrap.classList.toggle('hidden', !list.length);
  box.replaceChildren();
  for (const r of list) {
    const row = document.createElement('div'); row.className = 'rc-item';
    const b = document.createElement('button'); b.type = 'button'; b.className = 'rc-btn';
    const t = document.createElement('div'); t.className = 'rc-title'; t.textContent = r.title;
    const m = document.createElement('div'); m.className = 'rc-meta';
    m.textContent = `${r.page || 1}-бет / ${r.pages || '?'} · ${new Date(r.when).toLocaleDateString('kk-KZ')}` + (r.path && NATIVE_FILES ? '' : ' · қайта таңдау керек');
    b.append(t, m); b.onclick = () => openRecent(r);
    const del = document.createElement('button'); del.type = 'button'; del.className = 'ts-del'; del.textContent = '✕'; del.title = 'Тізімнен алып тастау';
    del.onclick = () => { recent.remove(r.key); renderRecent(); };
    row.append(b, del); box.append(row);
  }
}
const NATIVE_FILES = !!(window.aikitapNative && window.aikitapNative.readPdf);
async function openRecent(r) {
  if (r.path && NATIVE_FILES) {
    try {
      const bytes = await window.aikitapNative.readPdf(r.path);
      const name = r.path.split(/[\\/]/).pop();
      return openFile(new File([bytes], name, { type: 'application/pdf' }), { path: r.path });
    } catch (e) {
      toast('Файл табылмады (жылжытылған немесе өшірілген болуы мүмкін). Қайта таңдаңыз.');
    }
  } else toast(`«${r.title}» файлын таңдаңыз — соңғы оқылған бет өзі ашылады`);
  $('fileInput').click();
}
renderRecent();
// Electron: файлды бағдарлама белгішесіне сүйреп әкелгенде / «Открыть с помощью» арқылы ашу
if (window.aikitapNative && window.aikitapNative.onOpenPath) {
  window.aikitapNative.onOpenPath(p => {
    if (!store.token && !$('screenToken').classList.contains('hidden')) toast('Алдымен токенді енгізіңіз, кейін файл ашылады');
    openRecent({ path: p, title: p.split(/[\\/]/).pop() });
  });
}

/* ---------- 4. Түнгі режим және толық экран ---------- */
function setNight(on) {
  document.body.classList.toggle('night', on);
  try { localStorage.setItem('aikitap_night', on ? '1' : ''); } catch { }
}
setNight(localStorage.getItem('aikitap_night') === '1');
$('nightBtn').onclick = () => setNight(!document.body.classList.contains('night'));
function toggleFull() {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => { });
  else document.documentElement.requestFullscreen().catch(() => toast('Толық экран қолжетімсіз'));
}
$('fullBtn').onclick = toggleFull;
document.addEventListener('fullscreenchange', () => setTimeout(() => renderPage(), 120));

/* ---------- Пернелер ---------- */
window.addEventListener('keydown', e => {
  if ($('screenReader').classList.contains('hidden')) return;
  const ctrl = e.ctrlKey || e.metaKey;
  if (ctrl && e.code === 'KeyF') { e.preventDefault(); openSearch(); }
  else if (e.key === 'F3') { e.preventDefault(); if ($('searchBar').classList.contains('hidden')) openSearch(); else step(e.shiftKey ? -1 : 1); }
  else if (e.key === 'F11') { e.preventDefault(); toggleFull(); }
});
