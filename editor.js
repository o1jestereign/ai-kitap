'use strict';
/* ===== PDF редакторы =====
 * • Мәтінді бетте тікелей өзгерту: түпнұсқаның қаріпі, өлшемі, түсі, фоны өздігінен анықталады.
 * • Сақтағанда ескі мәтін PDF ішінен шынымен өшіріледі (pdf_text_remove.js).
 * • Құралдар: мәтінді өзгерту, мәтін қосу, өшіргіш, сурет; болдырмау/қайтару. */

const ov = $('overlay');
const ED = {
  on: false, tool: 'text',
  edits: [], images: {}, nextId: 1,
  active: null, activeEl: null, before: null,
  undo: [], redo: [],
  lineCache: {}, doc: null, shownPage: 0, rot: 0,
  drag: null, hover: null
};

/* ---------- Қаріптер ---------- */
const NATIVE = !!(window.aikitapNative && window.aikitapNative.readFont);
const FAMILIES = {
  serif: { label: NATIVE ? 'Times New Roman' : 'PT Serif', css: NATIVE ? '"Times New Roman"' : '"AIK Serif"', files: ['times.ttf', 'timesbd.ttf', 'timesi.ttf', 'timesbi.ttf'], fallback: 'serif' },
  sans: { label: NATIVE ? 'Arial' : 'PT Sans', css: NATIVE ? 'Arial' : '"AIK Sans"', files: ['arial.ttf', 'arialbd.ttf', 'ariali.ttf', 'arialbi.ttf'], fallback: 'sans' },
  mono: { label: NATIVE ? 'Courier New' : 'PT Sans (mono жоқ)', css: NATIVE ? '"Courier New"' : '"AIK Sans"', files: ['cour.ttf', 'courbd.ttf', 'couri.ttf', 'courbi.ttf'], fallback: 'sans' }
};
const b64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const fontFileCache = {};
let fontsReady = Promise.resolve();
if (!NATIVE && window.FONTS && window.FontFace) {
  // Браузер нұсқасы: алдын ала қарау мен PDF бірдей қаріппен болуы үшін PT Serif / PT Sans тіркейміз
  fontsReady = Promise.all([['AIK Serif', 'serif'], ['AIK Sans', 'sans']].map(async ([name, key]) => {
    try { const f = new FontFace(name, b64(FONTS[key]).buffer); await f.load(); document.fonts.add(f); } catch (e) { console.warn(e); }
  }));
}
/* PDF-ке ендірілетін қаріп байттары. Жуан/көлбеу файлы жоқ болса — жасанды түрде салынады */
async function fontBytes(fam, bold, italic) {
  const f = FAMILIES[fam] || FAMILIES.serif;
  if (NATIVE) {
    for (const [idx, sb, si] of [[(bold ? 1 : 0) + (italic ? 2 : 0), false, false], [0, bold, italic]]) {
      const file = f.files[idx];
      try {
        if (!fontFileCache[file]) fontFileCache[file] = new Uint8Array(await window.aikitapNative.readFont(file));
        return { bytes: fontFileCache[file], synthBold: sb, synthItalic: si };
      } catch { }
    }
  }
  const k = 'emb_' + f.fallback;
  if (!fontFileCache[k]) fontFileCache[k] = b64(FONTS[f.fallback]);
  return { bytes: fontFileCache[k], synthBold: bold, synthItalic: italic };
}
const cssFont = (e, px) => `${e.italic ? 'italic ' : ''}${e.bold ? 'bold ' : ''}${px}px ${(FAMILIES[e.fam] || FAMILIES.serif).css}`;

/* Қаріптің жоғарғы/төменгі өлшемі (CSS пен PDF-те негізгі сызықты сәйкестендіру үшін) */
const mctx = document.createElement('canvas').getContext('2d');
const metricCache = {};
function fontMetrics(e) {
  const key = `${e.fam}|${e.bold}|${e.italic}`;
  if (metricCache[key]) return metricCache[key];
  mctx.font = cssFont(e, 100);
  const m = mctx.measureText('HgЖқ');
  const asc = (m.fontBoundingBoxAscent || 89) / 100, desc = (m.fontBoundingBoxDescent || 22) / 100;
  return (metricCache[key] = { asc, desc });
}
document.fonts && document.fonts.addEventListener && document.fonts.addEventListener('loadingdone', () => { for (const k in metricCache) delete metricCache[k]; if (ED.on) drawEdits(); });
/* Жол қорабының жоғарғы шетінен бірінші негізгі сызыққа дейінгі қашықтық (PDF бірлігінде) */
function baselineOffset(e) {
  const { asc, desc } = fontMetrics(e);
  return ((e.lh - (asc + desc)) / 2 + asc) * e.size;
}

/* ---------- Бет мәтінінің жолдары ---------- */
function detectFont(pg, fontName, style) {
  let name = '', bold = false, italic = false;
  try {
    if (pg.commonObjs.has(fontName)) {
      const f = pg.commonObjs.get(fontName);
      name = String(f.name || ''); bold = !!f.bold || !!f.black; italic = !!f.italic;
    }
  } catch { }
  if (/bold|black|heavy|semibold|demi/i.test(name)) bold = true;
  if (/italic|oblique|kursiv/i.test(name)) italic = true;
  const ff = (style && style.fontFamily) || '';
  let fam = 'serif';
  if (/courier|mono|consol/i.test(name) || ff === 'monospace') fam = 'mono';
  else if (/arial|helvet|sans|verdana|tahoma|calibri|segoe|roboto|gothic/i.test(name) || (!name && ff === 'sans-serif')) fam = 'sans';
  return { fam, bold, italic };
}

async function getLines(pageNo) {
  if (ED.doc !== pdfDoc) resetForDoc();
  if (ED.lineCache[pageNo]) return ED.lineCache[pageNo];
  const pg = await pdfDoc.getPage(pageNo), tc = await pg.getTextContent();
  const items = [];
  for (const i of tc.items) {
    if (!i.str || !i.str.trim()) continue;
    const [a, b, c, d, x, y] = i.transform;
    if (Math.abs(b) > Math.abs(a) * 0.2) continue; // қисық/тік мәтін
    const size = Math.hypot(c, d) || Math.hypot(a, b) || 10;
    items.push({ str: i.str, x, y, w: i.width, size, ...detectFont(pg, i.fontName, tc.styles[i.fontName]) });
  }
  items.sort((p, q) => q.y - p.y || p.x - q.x);
  const clusters = [];
  for (const it of items) {
    const c = clusters.find(c => Math.abs(c.y - it.y) < it.size * 0.35);
    if (c) c.items.push(it); else clusters.push({ y: it.y, items: [it] });
  }
  const lines = [];
  for (const c of clusters) {
    c.items.sort((p, q) => p.x - q.x);
    let seg = null;
    for (const it of c.items) {
      const gap = seg ? it.x - seg.x1 : 0;
      if (!seg || gap > Math.max(seg.size, it.size) * 2.5) {
        seg = { x0: it.x, x1: it.x + it.w, y: c.y, size: it.size, text: it.str, fam: it.fam, bold: it.bold, italic: it.italic, weight: it.str.length };
        lines.push(seg);
      } else {
        const sp = gap > Math.max(seg.size, it.size) * 0.12 && !/\s$/.test(seg.text) && !/^\s/.test(it.str) ? ' ' : '';
        seg.text += sp + it.str; seg.x1 = it.x + it.w; seg.size = Math.max(seg.size, it.size);
        if (it.str.length > seg.weight) { seg.fam = it.fam; seg.bold = it.bold; seg.italic = it.italic; seg.weight = it.str.length; }
      }
    }
  }
  lines.forEach(l => { l.text = l.text.replace(/\s+/g, ' ').trim(); });
  lines.sort((p, q) => q.y - p.y || p.x0 - q.x0);
  return (ED.lineCache[pageNo] = lines);
}
const lineBox = l => ({ x0: l.x0 - 1.5, x1: l.x1 + 1.5, y0: l.y - l.size * 0.3, y1: l.y + l.size * 0.95 });
function lineAt(px, py) {
  const lines = ED.lineCache[page]; if (!lines) return null;
  return lines.find(l => { const b = lineBox(l); return px >= b.x0 - 3 && px <= b.x1 + 3 && py >= b.y0 - 2 && py <= b.y1 + 2; }) || null;
}

/* ---------- Координаталар ---------- */
const scaleNow = () => (window.cssVp ? cssVp.scale : 1);
const toPdf = (x, y) => cssVp.convertToPdfPoint(x, y);
const toCss = (x, y) => cssVp.convertToViewportPoint(x, y);
function rectToCss(x0, y0, x1, y1) {
  const r = cssVp.convertToViewportRectangle([x0, y0, x1, y1]);
  return { l: Math.min(r[0], r[2]), t: Math.min(r[1], r[3]), w: Math.abs(r[2] - r[0]), h: Math.abs(r[3] - r[1]) };
}
function evPoint(e) { const r = ov.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }

/* ---------- Беттегі түстерді анықтау ---------- */
const toHex = (r, g, b) => '#' + [r, g, b].map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
function sampleColors(cr) {
  const c = $('canvas'), k = c.width / (c.clientWidth || c.width);
  const x = Math.max(0, Math.floor((cr.l - 3) * k)), y = Math.max(0, Math.floor((cr.t - 3) * k));
  const w = Math.min(c.width - x, Math.ceil((cr.w + 6) * k)), h = Math.min(c.height - y, Math.ceil((cr.h + 6) * k));
  if (w < 4 || h < 4) return { bg: '#ffffff', fg: '#000000' };
  let data;
  try { data = c.getContext('2d').getImageData(x, y, w, h).data; } catch { return { bg: '#ffffff', fg: '#000000' }; }
  const ring = Math.max(1, Math.round(2 * k)), buckets = new Map();
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
    if (i >= ring && j >= ring && i < w - ring && j < h - ring) continue;
    const p = (j * w + i) * 4, key = ((data[p] >> 4) << 8) | ((data[p + 1] >> 4) << 4) | (data[p + 2] >> 4);
    const s = buckets.get(key) || [0, 0, 0, 0]; s[0]++; s[1] += data[p]; s[2] += data[p + 1]; s[3] += data[p + 2]; buckets.set(key, s);
  }
  let best = null; for (const s of buckets.values()) if (!best || s[0] > best[0]) best = s;
  const bg = best ? [best[1] / best[0], best[2] / best[0], best[3] / best[0]] : [255, 255, 255];
  let maxD = 0; const dist = new Float32Array(w * h);
  for (let q = 0; q < w * h; q++) {
    const p = q * 4, d = Math.hypot(data[p] - bg[0], data[p + 1] - bg[1], data[p + 2] - bg[2]);
    dist[q] = d; if (d > maxD) maxD = d;
  }
  let fg = [0, 0, 0];
  if (maxD > 60) {
    let n = 0, r = 0, g = 0, b = 0;
    for (let q = 0; q < w * h; q++) if (dist[q] >= maxD * 0.8) { const p = q * 4; n++; r += data[p]; g += data[p + 1]; b += data[p + 2]; }
    if (n) fg = [r / n, g / n, b / n];
  }
  // Қара мәтінге жақын болса, таза қара аламыз (жиектің жұмсартуы түсті өзгертпесін)
  if (Math.max(...fg) < 70 && Math.max(...fg) - Math.min(...fg) < 25) fg = [0, 0, 0];
  if (Math.min(...bg) > 245) return { bg: '#ffffff', fg: toHex(...fg) };
  return { bg: toHex(...bg), fg: toHex(...fg) };
}

/* ---------- Тарих (болдырмау / қайтару) ---------- */
const snapshot = () => JSON.stringify(ED.edits);
function pushHistory(snap) {
  ED.undo.push(snap === undefined ? snapshot() : snap);
  if (ED.undo.length > 80) ED.undo.shift();
  ED.redo = [];
}
function undo() {
  deactivate();
  if (!ED.undo.length) return toast('Болдыратын әрекет жоқ');
  ED.redo.push(snapshot()); ED.edits = JSON.parse(ED.undo.pop());
  drawEdits(); updateButtons();
}
function redo() {
  deactivate();
  if (!ED.redo.length) return toast('Қайтаратын әрекет жоқ');
  ED.undo.push(snapshot()); ED.edits = JSON.parse(ED.redo.pop());
  drawEdits(); updateButtons();
}

/* ---------- Құжат ауысқанда ---------- */
function resetForDoc() {
  ED.doc = pdfDoc; ED.lineCache = {}; ED.edits = []; ED.images = {}; ED.undo = []; ED.redo = [];
  ED.active = null; ED.activeEl = null; ED.before = null;
}

/* ---------- Сурет салу ---------- */
const el = (tag, cls, parent) => { const d = document.createElement(tag); if (cls) d.className = cls; if (parent) parent.append(d); return d; };
const findEdit = id => ED.edits.find(e => e.id === id);

function styleText(node, e) {
  const s = scaleNow(), off = baselineOffset(e);
  const [l, t] = toCss(e.x, e.baseline + off);
  Object.assign(node.style, {
    left: l + 'px', top: t + 'px', width: e.tw * s + 'px',
    font: cssFont(e, e.size * s), lineHeight: String(e.lh), color: e.color, textAlign: e.align
  });
}
function drawEdits() {
  ov.querySelectorAll('.ed-el').forEach(n => n.remove());
  ED.activeEl = null;
  if (!window.cssVp || !pdfDoc || !ED.on) return;
  for (const e of ED.edits.filter(e => e.page === page)) {
    if (e.erase) {
      const r = rectToCss(e.erase.x0, e.erase.y0, e.erase.x1, e.erase.y1);
      const d = el('div', 'ed-el ed-cover' + (e.type === 'erase' ? ' ed-pick' : ''), ov);
      d.dataset.id = e.id;
      Object.assign(d.style, { left: r.l + 'px', top: r.t + 'px', width: r.w + 'px', height: r.h + 'px', background: e.bg });
    }
    if (e.type === 'text') {
      const d = el('div', 'ed-el ed-text ed-pick', ov); d.dataset.id = e.id; d.textContent = e.text; styleText(d, e);
    }
    if (e.type === 'image') {
      const r = rectToCss(e.x, e.y, e.x + e.w, e.y + e.h);
      const d = el('img', 'ed-el ed-img ed-pick', ov); d.dataset.id = e.id; d.src = ED.images[e.img].url; d.draggable = false;
      Object.assign(d.style, { left: r.l + 'px', top: r.t + 'px', width: r.w + 'px', height: r.h + 'px' });
    }
  }
  if (ED.active) attachActive();
}

/* ---------- Белсенді өзгеріс (таңдалған) ---------- */
function activate(id, caretAtEnd = true) {
  if (ED.active === id) return;
  deactivate();
  const e = findEdit(id); if (!e) return;
  ED.active = id; ED.before = snapshot();
  drawEdits();
  if (e.type === 'text' && ED.activeEl) {
    ED.activeEl.focus();
    if (caretAtEnd) { const r = document.createRange(); r.selectNodeContents(ED.activeEl); r.collapse(false); const s = getSelection(); s.removeAllRanges(); s.addRange(r); }
  }
}
function attachActive() {
  const e = findEdit(ED.active); if (!e) { ED.active = null; return; }
  const node = ov.querySelector(`.ed-pick[data-id="${e.id}"]`); if (!node) return;
  node.classList.add('ed-sel'); ED.activeEl = node;
  if (e.type === 'text') {
    node.contentEditable = 'plaintext-only';
    if (node.contentEditable !== 'plaintext-only') node.contentEditable = 'true';
    node.spellcheck = false;
    node.addEventListener('input', () => { e.text = node.innerText.replace(/\n$/, ''); });
    node.addEventListener('paste', ev => { // тек таза мәтін
      ev.preventDefault(); document.execCommand('insertText', false, (ev.clipboardData || window.clipboardData).getData('text/plain'));
    });
  }
  // Жылжыту тұтқасы
  const mv = el('div', 'ed-el ed-handle ed-move', ov); mv.title = 'Жылжыту'; mv.textContent = '✥'; mv.dataset.h = 'move';
  // Өлшемін өзгерту тұтқасы
  const rs = el('div', 'ed-el ed-handle ed-resize', ov); rs.title = e.type === 'text' ? 'Енін өзгерту' : 'Өлшемін өзгерту'; rs.dataset.h = 'resize';
  placeHandles();
  buildBar(e);
}
function activeBox() {
  const e = findEdit(ED.active); if (!e) return null;
  if (e.type === 'text' && ED.activeEl) return { l: ED.activeEl.offsetLeft, t: ED.activeEl.offsetTop, w: ED.activeEl.offsetWidth, h: ED.activeEl.offsetHeight };
  if (e.type === 'image') return rectToCss(e.x, e.y, e.x + e.w, e.y + e.h);
  if (e.erase) return rectToCss(e.erase.x0, e.erase.y0, e.erase.x1, e.erase.y1);
  return null;
}
function placeHandles() {
  const b = activeBox(); if (!b) return;
  const mv = ov.querySelector('.ed-move'), rs = ov.querySelector('.ed-resize');
  if (mv) Object.assign(mv.style, { left: b.l - 22 + 'px', top: b.t - 2 + 'px' });
  const e = findEdit(ED.active);
  if (rs) Object.assign(rs.style, e.type === 'text'
    ? { left: b.l + b.w - 3 + 'px', top: b.t + b.h / 2 - 9 + 'px', width: '6px', height: '18px', cursor: 'ew-resize' }
    : { left: b.l + b.w - 6 + 'px', top: b.t + b.h - 6 + 'px', width: '12px', height: '12px', cursor: 'nwse-resize' });
  const bar = ov.querySelector('.ed-bar');
  if (bar) {
    const top = b.t - bar.offsetHeight - 10;
    bar.style.top = (top < -ov.offsetTop + 4 ? b.t + b.h + 10 : top) + 'px';
    bar.style.left = Math.max(0, Math.min(b.l, ov.clientWidth - bar.offsetWidth)) + 'px';
  }
}
function deactivate() {
  if (!ED.active) return;
  const e = findEdit(ED.active);
  if (e && e.type === 'text' && ED.activeEl) e.text = ED.activeEl.innerText.replace(/\n$/, '');
  // Бос, жаңадан қосылған мәтінді алып тастаймыз
  if (e && e.type === 'text' && !e.text.trim() && !e.erase) ED.edits = ED.edits.filter(x => x !== e);
  const now = snapshot();
  if (ED.before !== null && now !== ED.before) pushHistory(ED.before);
  ED.active = null; ED.before = null; ED.activeEl = null;
  ov.querySelectorAll('.ed-handle,.ed-bar').forEach(n => n.remove());
  drawEdits(); updateButtons();
}
function removeActive() {
  const e = findEdit(ED.active); if (!e) return;
  const before = ED.before ?? snapshot();
  ED.edits = ED.edits.filter(x => x !== e);
  ED.active = null; ED.before = null;
  pushHistory(before);
  ov.querySelectorAll('.ed-handle,.ed-bar').forEach(n => n.remove());
  drawEdits(); updateButtons();
}

/* ---------- Қалқымалы құралдар тақтасы ---------- */
function buildBar(e) {
  ov.querySelectorAll('.ed-bar').forEach(n => n.remove());
  const bar = el('div', 'ed-el ed-bar', ov);
  bar.addEventListener('pointerdown', ev => ev.stopPropagation());
  bar.addEventListener('mousedown', ev => { if (!['SELECT', 'INPUT'].includes(ev.target.tagName)) ev.preventDefault(); }); // мәтіндегі курсор жоғалмасын
  const refresh = () => { if (e.type === 'text' && ED.activeEl) styleText(ED.activeEl, e); placeHandles(); syncBar(); };
  const btn = (label, title, fn, cls = '') => { const b = el('button', 'eb-btn ' + cls, bar); b.type = 'button'; b.innerHTML = label; b.title = title; b.onclick = fn; return b; };

  if (e.type === 'text') {
    const fam = el('select', 'eb-sel', bar); fam.title = 'Қаріп';
    for (const [k, f] of Object.entries(FAMILIES)) { const o = el('option', '', fam); o.value = k; o.textContent = f.label; }
    fam.value = e.fam; fam.onchange = () => { e.fam = fam.value; refresh(); ED.activeEl?.focus(); };
    const size = el('input', 'eb-num', bar); size.type = 'number'; size.min = 4; size.max = 200; size.step = 0.5; size.title = 'Өлшемі';
    size.value = Math.round(e.size * 10) / 10;
    size.oninput = () => { const v = Number(size.value); if (v >= 4 && v <= 200) { e.size = v; refresh(); } };
    el('span', 'eb-sep', bar);
    btn('<b>B</b>', 'Жуан', () => { e.bold = !e.bold; refresh(); }, 'eb-bold');
    btn('<i>I</i>', 'Көлбеу', () => { e.italic = !e.italic; refresh(); }, 'eb-italic');
    el('span', 'eb-sep', bar);
    for (const [a, sym, t] of [['left', '⇤', 'Солға'], ['center', '↔', 'Ортаға'], ['right', '⇥', 'Оңға']]) btn(sym, t, () => { e.align = a; refresh(); }, 'eb-al eb-al-' + a);
    el('span', 'eb-sep', bar);
    const lhSel = el('select', 'eb-sel eb-lh', bar); lhSel.title = 'Жол аралығы';
    const lhVals = [...new Set([1, 1.15, 1.2, 1.5, 2, Math.round(e.lh * 100) / 100])].sort((a, b) => a - b);
    for (const v of lhVals) { const o = el('option', '', lhSel); o.value = v; o.textContent = '↕ ' + v; }
    lhSel.value = Math.round(e.lh * 100) / 100; lhSel.onchange = () => { e.lh = Number(lhSel.value); refresh(); };
    const col = el('label', 'eb-color', bar); col.title = 'Мәтін түсі'; col.innerHTML = '<span>A</span>';
    const ci = el('input', '', col); ci.type = 'color'; ci.value = e.color; ci.oninput = () => { e.color = ci.value; refresh(); };
  }
  if (e.erase) {
    const bgl = el('label', 'eb-color eb-bg', bar); bgl.title = 'Фон түсі (ескі мәтіннің орны)'; bgl.innerHTML = '<span>Фон</span>';
    const bi = el('input', '', bgl); bi.type = 'color'; bi.value = e.bg; bi.oninput = () => { e.bg = bi.value; drawCoverOnly(e); };
  }
  el('span', 'eb-sep', bar);
  btn(e.type === 'text' && e.erase ? '↺ Бастапқы' : 'Жою', e.type === 'text' && e.erase ? 'Өзгерісті алып тастап, бастапқы мәтінді қайтару' : 'Жою', removeActive, 'eb-del');
  btn('✓', 'Дайын (Esc)', deactivate, 'eb-ok');
  syncBar();
  function syncBar() {
    bar.querySelector('.eb-bold')?.classList.toggle('on', !!e.bold);
    bar.querySelector('.eb-italic')?.classList.toggle('on', !!e.italic);
    bar.querySelectorAll('.eb-al').forEach(b => b.classList.toggle('on', b.classList.contains('eb-al-' + e.align)));
  }
}
function drawCoverOnly(e) {
  const c = ov.querySelector(`.ed-cover[data-id="${e.id}"]`); if (c) c.style.background = e.bg;
}

/* ---------- Өзгеріс жасау ---------- */
async function createFromLines(rect, single) {
  const lines = (await getLines(page)).filter(l => {
    const b = lineBox(l);
    return !(rect.x1 < b.x0 || rect.x0 > b.x1 || rect.y1 < b.y0 || rect.y0 > b.y1);
  });
  if (!lines.length) return false;
  lines.sort((p, q) => q.y - p.y || p.x0 - q.x0);
  const sizes = lines.map(l => l.size).sort((a, b) => a - b), size = Math.round(sizes[Math.floor(sizes.length / 2)] * 10) / 10;
  const x0 = Math.min(...lines.map(l => l.x0)), x1 = Math.max(...lines.map(l => l.x1));
  const boxes = lines.map(lineBox);
  const erase = { x0: Math.min(...boxes.map(b => b.x0)), x1: Math.max(...boxes.map(b => b.x1)), y0: Math.min(...boxes.map(b => b.y0)), y1: Math.max(...boxes.map(b => b.y1)) };
  // Жолдарды біріктіру: бір көлденең деңгейдегі бөліктер бір жол болады
  const rows = [];
  for (const l of lines) { const r = rows.find(r => Math.abs(r.y - l.y) < l.size * 0.35); if (r) r.parts.push(l); else rows.push({ y: l.y, parts: [l] }); }
  rows.forEach(r => r.parts.sort((p, q) => p.x0 - q.x0));
  const text = rows.map(r => r.parts.map(p => p.text).join(' ')).join('\n');
  let lh = 1.2;
  if (rows.length > 1) lh = Math.max(0.9, Math.min(3, (rows[0].y - rows[rows.length - 1].y) / (rows.length - 1) / size));
  const pgW = (await pdfDoc.getPage(page)).view[2];
  const w = x1 - x0;
  const tw = single && rows.length === 1 ? Math.max(w + 2, Math.min(pgW - 18 - x0, w * 1.4)) : w + 2;
  const main = lines.reduce((a, b) => (b.text.length > a.text.length ? b : a));
  const colors = sampleColors(rectToCss(erase.x0, erase.y0, erase.x1, erase.y1));
  const before = snapshot();
  const e = {
    id: ED.nextId++, type: 'text', page, x: x0, baseline: rows[0].y, tw, size, lh,
    fam: main.fam, bold: main.bold, italic: main.italic, align: 'left',
    color: colors.fg, bg: colors.bg, text, erase
  };
  ED.edits.push(e);
  ED.active = null; activate(e.id); ED.before = before;
  return true;
}
function createNewText(px, py) {
  const before = snapshot();
  const prev = [...ED.edits].reverse().find(x => x.type === 'text');
  const size = prev ? prev.size : 12;
  const e = {
    id: ED.nextId++, type: 'text', page, x: px, baseline: py - size * 0.35, tw: 220, size, lh: 1.2,
    fam: prev ? prev.fam : 'serif', bold: false, italic: false, align: 'left',
    color: '#000000', bg: '#ffffff', text: '', erase: null
  };
  ED.edits.push(e); activate(e.id); ED.before = before;
}
function createErase(rect) {
  const before = snapshot();
  const colors = sampleColors(rectToCss(rect.x0, rect.y0, rect.x1, rect.y1));
  const e = { id: ED.nextId++, type: 'erase', page, erase: rect, bg: colors.bg };
  ED.edits.push(e); activate(e.id); ED.before = before;
}
async function addImageFile(file) {
  if (!file) return;
  if (!/^image\//.test(file.type)) return toast('Сурет файлын таңдаңыз (PNG, JPG)');
  const url = await new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = no; r.readAsDataURL(file); });
  const img = await new Promise((ok, no) => { const i = new Image(); i.onload = () => ok(i); i.onerror = no; i.src = url; });
  let data, kind;
  if (file.type === 'image/jpeg') { data = url; kind = 'jpg'; }
  else { // PNG емес форматтарды PNG-ге айналдырамыз
    if (file.type === 'image/png') data = url;
    else { const c = document.createElement('canvas'); c.width = img.naturalWidth; c.height = img.naturalHeight; c.getContext('2d').drawImage(img, 0, 0); data = c.toDataURL('image/png'); }
    kind = 'png';
  }
  const imgId = 'img' + ED.nextId++;
  ED.images[imgId] = { url: data, kind };
  const pg = await pdfDoc.getPage(page), [vx0, vy0, vx1, vy1] = pg.view;
  const pw = vx1 - vx0, ph = vy1 - vy0;
  let w = Math.min(pw * 0.4, img.naturalWidth * 0.75), h = w * img.naturalHeight / img.naturalWidth;
  if (h > ph * 0.6) { h = ph * 0.6; w = h * img.naturalWidth / img.naturalHeight; }
  const before = snapshot();
  const e = { id: ED.nextId++, type: 'image', page, img: imgId, x: vx0 + (pw - w) / 2, y: vy0 + (ph - h) / 2, w, h };
  ED.edits.push(e); activate(e.id); ED.before = before;
  updateButtons();
}

/* ---------- Тінтуір ---------- */
function clearHover() { ED.hover?.remove(); ED.hover = null; }
function showBox(cls, r) { const d = el('div', 'ed-el ' + cls, ov); Object.assign(d.style, { left: r.l + 'px', top: r.t + 'px', width: r.w + 'px', height: r.h + 'px' }); return d; }

function onDown(e) {
  if (!ED.on || (e.button !== undefined && e.button !== 0)) return;
  const p = evPoint(e), target = e.target;
  // Тұтқалар
  if (target.dataset && target.dataset.h) {
    e.preventDefault();
    const ed = findEdit(ED.active); if (!ed) return;
    ED.drag = { kind: target.dataset.h, x: p.x, y: p.y, orig: JSON.parse(JSON.stringify(ed)) };
    target.setPointerCapture?.(e.pointerId);
    return;
  }
  // Белсенді мәтіннің ішінде — курсорды браузер өзі басқарады
  if (ED.activeEl && (target === ED.activeEl || ED.activeEl.contains(target))) return;
  // Бар өзгерісті басу
  const pick = target.closest && target.closest('.ed-pick');
  if (pick) {
    e.preventDefault();
    const id = Number(pick.dataset.id), ed = findEdit(id);
    activate(id);
    if (ed && ed.type !== 'text') ED.drag = { kind: 'move', x: p.x, y: p.y, orig: JSON.parse(JSON.stringify(ed)) };
    return;
  }
  // Бос жер: алдымен белсендіні жабамыз
  if (ED.active) { deactivate(); return; }
  if (ED.rot) return toast('Бұрылған бетті өңдеу әзірге қолдау көрсетілмейді');
  if (ED.tool === 'image') { $('edImageInput').click(); return; }
  e.preventDefault();
  ED.drag = { kind: 'area', x: p.x, y: p.y, moved: false };
  clearHover();
}
function onMove(e) {
  if (!ED.on || !window.cssVp) return;
  const p = evPoint(e), d = ED.drag;
  if (d) {
    if (d.kind === 'area') {
      if (Math.hypot(p.x - d.x, p.y - d.y) > 4) d.moved = true;
      if (d.moved) { d.box?.remove(); d.box = showBox(ED.tool === 'erase' ? 'sel-box erase' : 'sel-box', { l: Math.min(d.x, p.x), t: Math.min(d.y, p.y), w: Math.abs(p.x - d.x), h: Math.abs(p.y - d.y) }); }
      return;
    }
    const ed = findEdit(ED.active); if (!ed) return;
    const s = scaleNow(), dx = (p.x - d.x) / s, dy = -(p.y - d.y) / s, o = d.orig;
    if (Math.abs(p.x - d.x) + Math.abs(p.y - d.y) > 2) d.moved = true;
    if (d.kind === 'move') {
      if (ed.type === 'text') { ed.x = o.x + dx; ed.baseline = o.baseline + dy; }
      else if (ed.type === 'image') { ed.x = o.x + dx; ed.y = o.y + dy; }
      else if (ed.type === 'erase') ed.erase = { x0: o.erase.x0 + dx, x1: o.erase.x1 + dx, y0: o.erase.y0 + dy, y1: o.erase.y1 + dy };
    } else if (d.kind === 'resize') {
      if (ed.type === 'text') ed.tw = Math.max(10, o.tw + dx);
      else if (ed.type === 'image') { const w = Math.max(8, o.w + dx), h = w * o.h / o.w; ed.w = w; ed.y = o.y + o.h - h; ed.h = h; }
      else if (ed.type === 'erase') ed.erase = { ...o.erase, x1: Math.max(o.erase.x0 + 4, o.erase.x1 + dx), y0: Math.min(o.erase.y1 - 4, o.erase.y0 + dy) };
    }
    liveUpdate(ed);
    return;
  }
  if (e.target.closest && e.target.closest('.ed-pick,.ed-bar,.ed-handle')) { clearHover(); return; }
  if (!ov.contains(e.target) && e.target !== ov) { clearHover(); return; }
  clearHover();
  if (ED.tool !== 'text' || ED.active) return;
  const [px, py] = toPdf(p.x, p.y), l = lineAt(px, py);
  if (l) { const b = lineBox(l); ED.hover = showBox('hover-box', rectToCss(b.x0, b.y0, b.x1, b.y1)); }
}
function liveUpdate(ed) {
  const node = ov.querySelector(`.ed-pick[data-id="${ed.id}"]`);
  if (ed.type === 'text' && node) styleText(node, ed);
  if (ed.type === 'image' && node) { const r = rectToCss(ed.x, ed.y, ed.x + ed.w, ed.y + ed.h); Object.assign(node.style, { left: r.l + 'px', top: r.t + 'px', width: r.w + 'px', height: r.h + 'px' }); }
  if (ed.erase) {
    const c = ov.querySelector(`.ed-cover[data-id="${ed.id}"]`);
    if (c) { const r = rectToCss(ed.erase.x0, ed.erase.y0, ed.erase.x1, ed.erase.y1); Object.assign(c.style, { left: r.l + 'px', top: r.t + 'px', width: r.w + 'px', height: r.h + 'px' }); }
  }
  placeHandles();
}
async function onUp(e) {
  const d = ED.drag; if (!d) return;
  ED.drag = null;
  if (d.kind !== 'area') { if (ED.activeEl && findEdit(ED.active)?.type === 'text') ED.activeEl.focus(); return; }
  d.box?.remove();
  const p = evPoint(e);
  const a = toPdf(d.x, d.y), b = toPdf(p.x, p.y);
  const rect = { x0: Math.min(a[0], b[0]), x1: Math.max(a[0], b[0]), y0: Math.min(a[1], b[1]), y1: Math.max(a[1], b[1]) };
  if (ED.tool === 'erase') {
    if (!d.moved || rect.x1 - rect.x0 < 3 || rect.y1 - rect.y0 < 3) return toast('Өшіру үшін аймақты сүйреп белгілеңіз');
    return createErase(rect);
  }
  if (ED.tool === 'add') return createNewText(b[0], b[1]);
  // Мәтінді өзгерту құралы
  await getLines(page);
  if (!d.moved) {
    const l = lineAt(b[0], b[1]);
    if (l) return createFromLines(lineBox(l), true);
    return toast('Бұл жерде мәтін жоқ. Жаңа мәтін үшін «＋ Мәтін қосу» құралын таңдаңыз');
  }
  if (!(await createFromLines(rect, false))) toast('Белгіленген аймақта мәтін табылмады. Сканерленген бет болса, «Өшіргіш» пен «Мәтін қосу» құралдарын қолданыңыз');
}
ov.addEventListener('pointerdown', onDown);
window.addEventListener('pointermove', onMove);
window.addEventListener('pointerup', onUp);

/* ---------- Режим, батырмалар ---------- */
function setTool(t) {
  ED.tool = t; deactivate(); clearHover();
  document.querySelectorAll('#edTools [data-tool]').forEach(b => b.classList.toggle('on', b.dataset.tool === t));
  ov.dataset.tool = t;
  const hints = {
    text: 'Өзгерткіңіз келетін жолды <b>басыңыз</b> немесе бірнеше жолды <b>сүйреп белгілеңіз</b> · Ctrl+Z — болдырмау · Ctrl+S — сақтау',
    add: 'Жаңа мәтін жазатын жерді <b>басыңыз</b>',
    erase: 'Өшіретін аймақты <b>сүйреп белгілеңіз</b> (мәтін, сурет, дақ)',
    image: 'Бетті басып, <b>сурет файлын</b> таңдаңыз'
  };
  $('footHint').innerHTML = hints[t];
  if (t === 'image') $('edImageInput').click();
}
function updateButtons() {
  $('editBtn').classList.toggle('hidden', ED.on);
  $('edTools').classList.toggle('hidden', !ED.on);
  const n = ED.edits.length;
  $('saveBtn').textContent = 'Сақтау' + (n ? ` (${n})` : '');
  $('undoBtn').disabled = !ED.undo.length && !ED.active;
  $('redoBtn').disabled = !ED.redo.length;
}
async function setEditMode(on) {
  if (on && pdfEncrypted) {
    // pdf-lib шифрланған PDF-ті аша алмайды: сақтасақ, файл бүлінеді. Сондықтан алдын ала ескертеміз.
    return toast('Бұл PDF шифрланған (қорғалған), сондықтан оны өңдеу мүмкін емес. Кітапты оқуға және мазмұнын жасауға бола береді.', 7000);
  }
  if (on && ED.doc !== pdfDoc) resetForDoc();
  ED.on = on; $('screenReader').classList.toggle('editing', on);
  if (!on) { deactivate(); clearHover(); $('footHint').innerHTML = '<kbd>←</kbd> <kbd>→</kbd> <kbd>Space</kbd> — бет ауыстыру'; }
  updateButtons();
  if (on) { setTool('text'); await fontsReady; await pageChanged(); drawEdits(); }
}
async function pageChanged() {
  ED.shownPage = page;
  try { ED.rot = ((await pdfDoc.getPage(page)).rotate || 0) % 360; } catch { ED.rot = 0; }
  if (ED.on) getLines(page);
}
window.onPageRendered = () => {
  if (ED.doc !== pdfDoc) resetForDoc();
  if (ED.on && ED.shownPage !== page) { deactivate(); pageChanged(); }
  drawEdits();
};
window.canLeaveEditor = () => {
  deactivate();
  if (!ED.edits.length) { if (ED.on) setEditMode(false); return true; }
  if (confirm('Сақталмаған өзгерістер жоғалады. Шығасыз ба?')) { ED.edits = []; ED.undo = []; ED.redo = []; setEditMode(false); return true; }
  return false;
};
// Белсенді өзгеріс болса, бағдарша пернелері бет ауыстырмайды
window.editorBusy = () => ED.on && !!ED.active;

/* ---------- Сақтау ---------- */
const rgbOf = h => { const n = parseInt(h.slice(1), 16); return PDFLib.rgb((n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255); };
function wrapPdf(text, font, size, maxW) {
  const out = [], fits = s => font.widthOfTextAtSize(s, size) <= maxW + 0.5;
  for (const para of text.split('\n')) {
    const words = para.split(/( +)/).filter(s => s !== '');
    let line = '';
    for (const w of words) {
      const test = line + w;
      if (!line || fits(test)) { line = test; continue; }
      if (/^ +$/.test(w)) { out.push(line); line = ''; continue; }
      out.push(line.replace(/ +$/, '')); line = w;
      while (!fits(line) && line.length > 1) { // өте ұзын сөзді бөлеміз
        let k = line.length - 1; while (k > 1 && !fits(line.slice(0, k))) k--;
        out.push(line.slice(0, k)); line = line.slice(k);
      }
    }
    out.push(line);
  }
  return out;
}
const saveName = () => bookTitle + ' (өзгертілген).pdf';
async function pickTarget() {
  if (window.aikitapNative && window.aikitapNative.savePdf) return 'native'; // Electron: терезені writeOut ашады
  if (!window.showSaveFilePicker) return null;
  try { return await showSaveFilePicker({ suggestedName: saveName(), types: [{ description: 'PDF', accept: { 'application/pdf': ['.pdf'] } }] }); }
  catch (e) { return e.name === 'AbortError' ? false : null; }
}
/* Файлды жазады. Қайтарады: сақталған жол (белгілі болса), '' (жүктелді) немесе null (бас тартты) */
async function writeOut(bytes, handle) {
  if (handle === 'native') return await window.aikitapNative.savePdf(bytes, saveName(), window.pdfFilePath || '');
  if (handle) { const w = await handle.createWritable(); await w.write(bytes); await w.close(); return handle.name || ''; }
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
  a.download = saveName(); a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 20000);
  return '';
}
async function buildPdf() {
  const doc = await PDFLib.PDFDocument.load(await getPdfBytes(), { ignoreEncryption: true });
  doc.registerFontkit(fontkit);
  const pages = doc.getPages(), fonts = {}, imgs = {};
  let skipped = 0, covered = 0;
  const byPage = {};
  for (const e of ED.edits) (byPage[e.page] = byPage[e.page] || []).push(e);
  for (const [pn, list] of Object.entries(byPage)) {
    const pg = pages[pn - 1]; if (!pg) continue;
    if (pg.getRotation().angle % 360 !== 0) { skipped += list.length; continue; }
    // 1) Ескі мәтінді PDF ішінен өшіру
    const withErase = list.filter(e => e.erase);
    const counts = withErase.length ? PdfTextRemover.removeTextInRects(doc, pn - 1, withErase.map(e => e.erase)) : [];
    // 2) Фонмен жабу: өшіргіш құралы, немесе мәтін өшірілмеген жер (сканерленген бет т.б.)
    withErase.forEach((e, i) => {
      if (e.type === 'erase' || counts[i] <= 0) {
        if (e.type === 'text' && counts[i] <= 0) covered++;
        const r = e.erase;
        pg.drawRectangle({ x: r.x0, y: r.y0, width: r.x1 - r.x0, height: r.y1 - r.y0, color: rgbOf(e.bg) });
      }
    });
    // 3) Суреттер
    for (const e of list.filter(e => e.type === 'image')) {
      const im = ED.images[e.img]; if (!im) continue;
      if (!imgs[e.img]) {
        const bytes = b64(im.url.split(',')[1]);
        imgs[e.img] = im.kind === 'jpg' ? await doc.embedJpg(bytes) : await doc.embedPng(bytes);
      }
      pg.drawImage(imgs[e.img], { x: e.x, y: e.y, width: e.w, height: e.h });
    }
    // 4) Жаңа мәтін
    for (const e of list.filter(e => e.type === 'text' && e.text.trim())) {
      const key = `${e.fam}|${e.bold}|${e.italic}`;
      if (!fonts[key]) { const fb = await fontBytes(e.fam, e.bold, e.italic); fonts[key] = { ...fb, font: await doc.embedFont(fb.bytes, { subset: true }) }; }
      const F = fonts[key], color = rgbOf(e.color);
      wrapPdf(e.text, F.font, e.size, e.tw).forEach((ln, i) => {
        if (!ln) return;
        const lw = F.font.widthOfTextAtSize(ln, e.size);
        const x = e.align === 'center' ? e.x + (e.tw - lw) / 2 : e.align === 'right' ? e.x + e.tw - lw : e.x;
        const y = e.baseline - i * e.lh * e.size;
        const opt = { x, y, size: e.size, font: F.font, color };
        if (F.synthItalic) opt.ySkew = PDFLib.degrees(12);
        if (F.synthBold) { // жасанды жуан: әріптің контурын да бояймыз (мәтін бір рет қана жазылады)
          pg.pushOperators(PDFLib.pushGraphicsState(), PDFLib.setTextRenderingMode(PDFLib.TextRenderingMode.FillAndOutline),
            PDFLib.setLineWidth(e.size * 0.035), PDFLib.setStrokingColor(color));
          pg.drawText(ln, opt);
          pg.pushOperators(PDFLib.popGraphicsState());
        } else pg.drawText(ln, opt);
      });
    }
  }
  return { bytes: await doc.save(), skipped, covered };
}
async function saveEdits() {
  deactivate();
  if (!ED.edits.length) return toast('Әлі өзгеріс жасалмады');
  const handle = await pickTarget(); if (handle === false) return;
  loading(true, 'PDF сақталуда…');
  try {
    await fontsReady;
    const { bytes, skipped, covered } = await buildPdf();
    loading(false);
    const where = await writeOut(bytes, handle);
    if (where === null) return toast('Сақтау тоқтатылды. Өзгерістер әлі де осында тұр.');
    loading(true, 'Жаңа нұсқа ашылуда…');
    const wasGenerating = $('regenBtn').disabled;
    pdfSource = new Blob([bytes], { type: 'application/pdf' });
    pdfDoc = await pdfjsLib.getDocument({ data: bytes, isEvalSupported: false }).promise;
    if (where) { window.pdfFilePath = where; bookTitle = where.split(/[\\/]/).pop().replace(/\.pdf$/i, ''); $('bookName').textContent = bookTitle; }
    resetForDoc();
    await renderPage();
    if (wasGenerating || !tocItems.length) buildToc(false); // мазмұн жасалып жатса — жаңа нұсқамен жалғастырамыз
    let msg = where ? 'Сақталды ✓ ' + where : 'Сақталды ✓';
    if (skipped) msg += ` · ${skipped} өзгеріс бұрылған бетте болғандықтан өткізілді`;
    if (covered) msg += ` · ${covered} жерде мәтін сурет болғандықтан фонмен жабылды`;
    toast(msg);
    updateButtons();
  } catch (err) { console.error(err); toast('Сақтау қатесі: ' + String(err.message).slice(0, 120)); }
  finally { loading(false); }
}

/* ---------- Батырмалар мен пернелер ---------- */
$('editBtn').onclick = () => { if (pdfDoc) setEditMode(true); };
$('exitEditBtn').onclick = () => window.canLeaveEditor();
$('saveBtn').onclick = saveEdits;
$('undoBtn').onclick = undo;
$('redoBtn').onclick = redo;
document.querySelectorAll('#edTools [data-tool]').forEach(b => b.addEventListener('click', () => setTool(b.dataset.tool)));
$('edImageInput').addEventListener('change', e => { const f = e.target.files[0]; e.target.value = ''; addImageFile(f).catch(err => toast('Сурет ашылмады: ' + err.message)); });

window.addEventListener('keydown', e => {
  if ($('screenReader').classList.contains('hidden') || !ED.on) return;
  const ctrl = e.ctrlKey || e.metaKey, typing = isTypingTarget(e.target);
  if (ctrl && e.code === 'KeyS') { e.preventDefault(); saveEdits(); return; }
  if (ctrl && !typing && (e.code === 'KeyZ' || e.code === 'KeyY')) {
    e.preventDefault(); (e.code === 'KeyY' || e.shiftKey) ? redo() : undo(); return;
  }
  if (e.key === 'Escape') { e.preventDefault(); deactivate(); return; }
  const act = findEdit(ED.active);
  if (act && !typing) {
    if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); removeActive(); return; }
    const step = e.shiftKey ? 10 : 1, mv = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] }[e.key];
    if (mv) {
      e.preventDefault();
      if (act.type === 'image') { act.x += mv[0]; act.y += mv[1]; }
      else if (act.type === 'erase') act.erase = { x0: act.erase.x0 + mv[0], x1: act.erase.x1 + mv[0], y0: act.erase.y0 + mv[1], y1: act.erase.y1 + mv[1] };
      liveUpdate(act);
    }
  }
});

/* Сақталмаған өзгерістермен терезені жабуға тырысса — ескертеміз (Electron-да main.js сұрайды) */
window.addEventListener('beforeunload', e => {
  if (ED.active) deactivate();
  if (ED.on && ED.edits.length) { e.preventDefault(); e.returnValue = ''; }
});
