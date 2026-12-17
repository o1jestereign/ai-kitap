'use strict';
/* ===== PDF бетінен мәтінді ШЫНЫМЕН өшіру =====
 * Беттің мазмұн ағынын (content stream) талдап, берілген тіктөртбұрыштардың ішіне түсетін
 * әріптерді жояды. Жойылған әріптің орнына дәл сол енге тең бос ығысу (TJ саны) қойылады,
 * сондықтан жолдағы қалған мәтін орнынан жылжымайды.
 * Сәтсіз болса (бүлінген/ерекше PDF) — ештеңе өзгертпей, -1 қайтарады; сонда редактор
 * мәтінді тек фон түсті тіктөртбұрышпен жабады (бұрынғы әдіс). */
(function () {
  const { PDFName, PDFArray, PDFDict, PDFNumber, PDFRawStream } = PDFLib;

  const WS = new Set([0, 9, 10, 12, 13, 32]);
  const DELIM = new Set([40, 41, 60, 62, 91, 93, 123, 125, 47, 37]);
  const latin = (b, s, e) => { let r = ''; for (let i = s; i < e; i++) r += String.fromCharCode(b[i]); return r; };

  /* --- 1. Токендерге бөлу --- */
  function tokenize(b) {
    const toks = []; const n = b.length; let i = 0;
    while (i < n) {
      const c = b[i];
      if (WS.has(c)) { i++; continue; }
      if (c === 37) { while (i < n && b[i] !== 10 && b[i] !== 13) i++; continue; } // % түсініктеме
      const s = i;
      if (c === 40) { // (литерал жол)
        let depth = 1; i++; const out = [];
        while (i < n) {
          let ch = b[i];
          if (ch === 92) {
            i++; ch = b[i];
            if (ch === 110) out.push(10); else if (ch === 114) out.push(13); else if (ch === 116) out.push(9);
            else if (ch === 98) out.push(8); else if (ch === 102) out.push(12);
            else if (ch === 13) { if (b[i + 1] === 10) i++; }
            else if (ch === 10) { /* жол жалғасы */ }
            else if (ch >= 48 && ch <= 55) {
              let v = ch - 48;
              for (let k = 0; k < 2 && b[i + 1] >= 48 && b[i + 1] <= 55; k++) { i++; v = v * 8 + b[i] - 48; }
              out.push(v & 255);
            } else out.push(ch);
            i++; continue;
          }
          if (ch === 40) depth++;
          else if (ch === 41) { depth--; if (depth === 0) { i++; break; } }
          out.push(ch); i++;
        }
        toks.push({ t: 'str', v: Uint8Array.from(out), s, e: i }); continue;
      }
      if (c === 60) {
        if (b[i + 1] === 60) { toks.push({ t: '<<', s, e: i + 2 }); i += 2; continue; }
        i++; let hex = '';
        while (i < n && b[i] !== 62) { if (!WS.has(b[i])) hex += String.fromCharCode(b[i]); i++; }
        i++; if (hex.length % 2) hex += '0';
        const v = new Uint8Array(hex.length / 2);
        for (let k = 0; k < v.length; k++) v[k] = parseInt(hex.substr(k * 2, 2), 16) || 0;
        toks.push({ t: 'str', v, s, e: i }); continue;
      }
      if (c === 62 && b[i + 1] === 62) { toks.push({ t: '>>', s, e: i + 2 }); i += 2; continue; }
      if (c === 91 || c === 93) { toks.push({ t: c === 91 ? '[' : ']', s, e: i + 1 }); i++; continue; }
      if (c === 47) {
        i++; while (i < n && !WS.has(b[i]) && !DELIM.has(b[i])) i++;
        toks.push({ t: 'name', v: latin(b, s + 1, i), s, e: i }); continue;
      }
      while (i < n && !WS.has(b[i]) && !DELIM.has(b[i])) i++;
      if (i === s) { i++; continue; } // жалғыз ) > { } сияқты қоқыс
      const word = latin(b, s, i);
      if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(word)) toks.push({ t: 'num', v: parseFloat(word), s, e: i });
      else if (word === 'true' || word === 'false' || word === 'null') toks.push({ t: 'kw', v: word, s, e: i });
      else {
        toks.push({ t: 'op', v: word, s, e: i });
        if (word === 'ID') { // кірістірілген сурет: бинарлы деректі EI-ге дейін өткіземіз
          let j = i + 1;
          while (j < n - 1) {
            if (b[j] === 69 && b[j + 1] === 73 && WS.has(b[j - 1]) && (j + 2 >= n || WS.has(b[j + 2]))) break;
            j++;
          }
          toks.push({ t: 'op', v: 'EI', s: j, e: Math.min(n, j + 2) }); i = j + 2;
        }
      }
    }
    return toks;
  }

  /* --- 2. Операторларға топтау --- */
  function parseOps(toks) {
    const ops = []; const stack = []; let args = [], start = -1;
    for (const t of toks) {
      if (start < 0) start = t.s;
      if (t.t === '[' || t.t === '<<') { stack.push(args); args = []; continue; }
      if (t.t === ']' || t.t === '>>') {
        const inner = args; args = stack.pop() || [];
        args.push({ t: t.t === ']' ? 'arr' : 'dict', v: inner }); continue;
      }
      if (t.t === 'op') {
        if (stack.length) { stack.length = 0; } // бұзылған құрылым — қалпына келтіреміз
        ops.push({ op: t.v, args, s: start, e: t.e }); args = []; start = -1; continue;
      }
      args.push(t);
    }
    return ops;
  }

  /* --- 3. Қаріп ендері --- */
  const num = (x, d) => (x instanceof PDFNumber ? x.asNumber() : d);
  function fontMetrics(fontsDict, name, ctx) {
    const dict = fontsDict && fontsDict.lookup(PDFName.of(name));
    if (!(dict instanceof PDFDict)) return null;
    const sub = String(dict.lookup(PDFName.of('Subtype')) || '');
    if (sub === '/Type0') {
      const enc = dict.lookup(PDFName.of('Encoding'));
      const identity = enc instanceof PDFName && /Identity-[HV]/.test(String(enc));
      const desc = dict.lookup(PDFName.of('DescendantFonts'));
      const d0 = desc instanceof PDFArray ? desc.lookup(0) : null;
      const dw = d0 instanceof PDFDict ? num(d0.lookup(PDFName.of('DW')), 1000) : 1000;
      const wmap = new Map();
      const W = d0 instanceof PDFDict ? d0.lookup(PDFName.of('W')) : null;
      if (W instanceof PDFArray) {
        const a = W.asArray().map(x => ctx.lookup(x));
        for (let i = 0; i < a.length;) {
          const first = num(a[i], NaN);
          if (a[i + 1] instanceof PDFArray) {
            a[i + 1].asArray().forEach((w, k) => wmap.set(first + k, num(ctx.lookup(w), dw))); i += 2;
          } else {
            const last = num(a[i + 1], NaN), w = num(a[i + 2], dw);
            if (!isNaN(first) && !isNaN(last) && last - first < 70000) for (let c = first; c <= last; c++) wmap.set(c, w);
            i += 3;
          }
        }
      }
      return { two: true, scale: 0.001, width: code => (identity && wmap.has(code) ? wmap.get(code) : dw) };
    }
    const first = num(dict.lookup(PDFName.of('FirstChar')), 0);
    const fd = dict.lookup(PDFName.of('FontDescriptor'));
    const missing = fd instanceof PDFDict ? num(fd.lookup(PDFName.of('MissingWidth')), 0) : 0;
    const Wa = dict.lookup(PDFName.of('Widths'));
    const widths = Wa instanceof PDFArray ? Wa.asArray().map(x => num(ctx.lookup(x), missing)) : null;
    let scale = 0.001;
    if (sub === '/Type3') {
      const fm = dict.lookup(PDFName.of('FontMatrix'));
      scale = fm instanceof PDFArray ? num(fm.lookup(0), 0.001) : 0.001;
    }
    if (!widths) return { two: false, scale: 0.001, width: stdWidths(dict.lookup(PDFName.of('BaseFont'))) }; // стандарт 14 қаріп
    return { two: false, scale, width: code => { const w = widths[code - first]; return w === undefined ? missing : w; } };
  }

  /* Widths жазылмаған стандарт қаріптер (Helvetica, Times, Courier): ендерін pdf-lib-тен аламыз */
  let cp1252 = null;
  function stdWidths(baseFont) {
    const n = String(baseFont || '').replace(/^\/?([A-Z]{6}\+)?/, '');
    const bold = /bold|black|heavy/i.test(n), italic = /italic|oblique/i.test(n);
    let name;
    if (/symbol/i.test(n)) name = 'Symbol';
    else if (/zapf|dingbat/i.test(n)) name = 'ZapfDingbats';
    else if (/times/i.test(n)) name = bold && italic ? 'Times-BoldItalic' : bold ? 'Times-Bold' : italic ? 'Times-Italic' : 'Times-Roman';
    else {
      const fam = /courier/i.test(n) ? 'Courier' : 'Helvetica';
      name = fam + (bold && italic ? '-BoldOblique' : bold ? '-Bold' : italic ? '-Oblique' : '');
    }
    let E = null;
    try { E = PDFLib.StandardFontEmbedder.for(name); } catch { }
    if (!E) return () => 500;
    if (!cp1252) { try { cp1252 = new TextDecoder('windows-1252'); } catch { cp1252 = { decode: b => String.fromCharCode(b[0]) }; } }
    const cache = {};
    return code => {
      if (code in cache) return cache[code];
      let w = 500;
      try { w = E.widthOfTextAtSize(cp1252.decode(new Uint8Array([code])), 1000); } catch { }
      return (cache[code] = w);
    };
  }

  /* --- 4. Матрицалар --- */
  const mul = (m, n) => [m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3], m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3], m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5]];
  const apply = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
  const fmt = v => { const s = (Math.round(v * 1000) / 1000).toString(); return s === '-0' ? '0' : s; };
  const hex = bytes => { let s = '<'; for (const x of bytes) s += (x < 16 ? '0' : '') + x.toString(16); return s + '>'; };

  /* --- 5. Негізгі функция --- */
  function rewrite(bytes, fontsDict, ctx, rects, counts) {
    const ops = parseOps(tokenize(bytes));
    const I = [1, 0, 0, 1, 0, 0];
    let gs = { ctm: I, Tc: 0, Tw: 0, Th: 1, TL: 0, font: null, fs: 0, rise: 0 };
    const gstack = []; let Tm = I, Tlm = I;
    const fontCache = {};
    const replacements = []; // {s, e, text}

    const nextLine = () => { Tlm = mul([1, 0, 0, 1, 0, -gs.TL], Tlm); Tm = Tlm; };

    // Мәтін көрсету операциясы: әр әріпті тексеріп, керек болса жаңа TJ құрады
    function show(elems) {
      const fm = gs.font, fs = gs.fs, Th = gs.Th;
      const parts = []; let curX = 0, changed = false;
      const pushStr = b => { const last = parts[parts.length - 1]; if (last && last.k === 's') last.b.push(...b); else parts.push({ k: 's', b: [...b] }); };
      const pushNum = v => { const last = parts[parts.length - 1]; if (last && last.k === 'n') last.v += v; else parts.push({ k: 'n', v }); };
      for (const el of elems) {
        if (el.t === 'num') { curX -= el.v / 1000 * fs * Th; pushNum(el.v); continue; }
        if (el.t !== 'str') continue;
        const b = el.v, step = fm && fm.two ? 2 : 1;
        for (let i = 0; i + step - 1 < b.length; i += step) {
          const code = step === 2 ? (b[i] << 8) | b[i + 1] : b[i];
          const w0 = fm ? fm.width(code) * fm.scale : 0.5;
          const isSpace = step === 1 && code === 32;
          const advText = w0 * fs + gs.Tc + (isSpace ? gs.Tw : 0); // Th-ге дейін
          const cx = curX + w0 * fs * Th / 2, cy = gs.rise + 0.3 * fs;
          const [ux, uy] = apply(gs.ctm, ...apply(Tm, cx, cy));
          let hit = -1;
          if (fm && fs) for (let r = 0; r < rects.length; r++) {
            const R = rects[r]; if (ux >= R.x0 && ux <= R.x1 && uy >= R.y0 && uy <= R.y1) { hit = r; break; }
          }
          if (hit >= 0) { counts[hit]++; changed = true; pushNum(-advText / fs * 1000); }
          else pushStr(step === 2 ? [b[i], b[i + 1]] : [b[i]]);
          curX += advText * Th;
        }
      }
      Tm = mul([1, 0, 0, 1, curX, 0], Tm);
      if (!changed) return null;
      return '[' + parts.map(p => (p.k === 's' ? hex(p.b) : fmt(p.v))).join(' ') + '] TJ';
    }

    for (const o of ops) {
      const a = o.args, nv = k => (a[k] && a[k].t === 'num' ? a[k].v : 0);
      switch (o.op) {
        case 'q': gstack.push({ ...gs }); break;
        case 'Q': if (gstack.length) gs = gstack.pop(); break;
        case 'cm': if (a.length >= 6) gs.ctm = mul([nv(0), nv(1), nv(2), nv(3), nv(4), nv(5)], gs.ctm); break;
        case 'BT': Tm = Tlm = I; break;
        case 'Tc': gs.Tc = nv(0); break;
        case 'Tw': gs.Tw = nv(0); break;
        case 'Tz': gs.Th = nv(0) / 100; break;
        case 'TL': gs.TL = nv(0); break;
        case 'Ts': gs.rise = nv(0); break;
        case 'Tf': {
          const nm = a[0] && a[0].t === 'name' ? a[0].v : '';
          if (!(nm in fontCache)) { try { fontCache[nm] = fontMetrics(fontsDict, nm, ctx); } catch { fontCache[nm] = null; } }
          gs.font = fontCache[nm]; gs.fs = nv(1); break;
        }
        case 'Td': Tlm = mul([1, 0, 0, 1, nv(0), nv(1)], Tlm); Tm = Tlm; break;
        case 'TD': gs.TL = -nv(1); Tlm = mul([1, 0, 0, 1, nv(0), nv(1)], Tlm); Tm = Tlm; break;
        case 'Tm': Tlm = Tm = [nv(0), nv(1), nv(2), nv(3), nv(4), nv(5)]; break;
        case 'T*': nextLine(); break;
        case 'Tj': { const r = show(a.filter(x => x.t === 'str')); if (r) replacements.push({ s: o.s, e: o.e, text: r }); break; }
        case 'TJ': { const arr = a.find(x => x.t === 'arr'); const r = show(arr ? arr.v : []); if (r) replacements.push({ s: o.s, e: o.e, text: r }); break; }
        case "'": { nextLine(); const r = show(a.filter(x => x.t === 'str')); if (r) replacements.push({ s: o.s, e: o.e, text: 'T* ' + r }); break; }
        case '"': {
          const aw = nv(0), ac = nv(1); gs.Tw = aw; gs.Tc = ac; nextLine();
          const r = show(a.filter(x => x.t === 'str'));
          if (r) replacements.push({ s: o.s, e: o.e, text: `${fmt(aw)} Tw ${fmt(ac)} Tc T* ${r}` });
          break;
        }
      }
    }
    if (!replacements.length) return null;
    // Түпнұсқа байттарды сақтап, тек өзгерген операцияларды ауыстырамыз
    const chunks = []; let pos = 0;
    for (const r of replacements) {
      chunks.push(bytes.subarray(pos, r.s));
      chunks.push(Uint8Array.from(r.text, ch => ch.charCodeAt(0)));
      pos = r.e;
    }
    chunks.push(bytes.subarray(pos));
    return concat(chunks);
  }

  function concat(list) {
    const len = list.reduce((s, x) => s + x.length, 0), out = new Uint8Array(len); let o = 0;
    for (const x of list) { out.set(x, o); o += x.length; }
    return out;
  }
  function streamBytes(s) {
    if (s instanceof PDFRawStream) return PDFLib.decodePDFRawStream(s).decode();
    if (s && typeof s.getUnencodedContents === 'function') return s.getUnencodedContents();
    throw new Error('Белгісіз ағын түрі');
  }

  /**
   * @param doc  pdf-lib PDFDocument
   * @param pageIndex 0-ден басталатын бет индексі
   * @param rects [{x0,y0,x1,y1}] PDF пайдаланушы кеңістігінде
   * @returns әр тіктөртбұрыштан өшірілген әріп саны (қате болса -1)
   */
  function removeTextInRects(doc, pageIndex, rects) {
    const counts = rects.map(() => 0);
    try {
      const page = doc.getPage(pageIndex), node = page.node, ctx = doc.context;
      const contents = node.lookup(PDFName.of('Contents'));
      const streams = contents instanceof PDFArray ? contents.asArray().map(r => ctx.lookup(r)) : [contents];
      const parts = [];
      for (const s of streams) { if (!s) continue; parts.push(streamBytes(s), new Uint8Array([10])); }
      if (!parts.length) return counts;
      const res = node.Resources();
      const fontsDict = res ? res.lookup(PDFName.of('Font')) : null;
      const out = rewrite(concat(parts), fontsDict instanceof PDFDict ? fontsDict : null, ctx, rects, counts);
      if (out) node.set(PDFName.of('Contents'), ctx.register(ctx.flateStream(out)));
      return counts;
    } catch (e) {
      console.warn('Мәтінді өшіру мүмкін болмады, тек жабамыз:', e);
      return rects.map(() => -1);
    }
  }

  window.PdfTextRemover = { removeTextInRects, _tokenize: tokenize, _parseOps: parseOps };
})();
