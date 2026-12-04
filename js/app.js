/* Leitor de PDF Acessível — roda 100% local (PDF.js + vozes do sistema). */
'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  const viewer = $('viewer'), textView = $('textView'), pdfView = $('pdfView');
  const synth = window.speechSynthesis;

  if (!window.pdfjsLib) { alert('Não foi possível carregar a biblioteca PDF.js (pasta lib).'); return; }
  pdfjsLib.GlobalWorkerOptions.workerSrc = 'lib/pdf.worker.min.js';

  // ------------------------------------------------------------------ armazenamento
  const store = {
    get(k) { try { return localStorage.getItem('leitorPdf.' + k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem('leitorPdf.' + k, v); } catch { /* sem armazenamento */ } },
  };

  // ------------------------------------------------------------------ configurações
  const DEFAULTS = {
    theme: 'light', invert: false, pdfDark: false, grayscale: false,
    fontSize: 28, fontFamily: 'Verdana, Geneva, sans-serif', lineHeight: 1.7,
    letterSpacing: 0.02, wordSpacing: 0.1, maxWidth: 60,
    zoom: 1.5, view: 'text',
    sync: {}, voice: 'auto', voiceVersion: 2, allVoices: false, rate: 1, pitch: 1, volume: 1, follow: true, hlSentence: true,
    lens: false, lensZoom: 2.5, lensSize: 320, lensShape: 'circle', lensMode: 'mouse',
    ruler: false, rulerHeight: 90,
  };
  const THEMES = ['light', 'dark', 'sepia', 'contrast', 'contrast-white'];
  const THEME_NAMES = { light: 'Claro', dark: 'Escuro', sepia: 'Sépia', contrast: 'Alto contraste amarelo', 'contrast-white': 'Alto contraste preto e branco' };
  let S;
  try { S = Object.assign({}, DEFAULTS, JSON.parse(store.get('settings') || '{}')); } catch { S = Object.assign({}, DEFAULTS); }
  if (S.voiceVersion !== 2) { S.voice = 'auto'; S.voiceVersion = 2; } // versões antigas: passa a usar "Automática"
  const saveSettings = () => store.set('settings', JSON.stringify(S));

  // id do controle -> tipo
  const BIND = {
    theme: 'select', invert: 'check', pdfDark: 'check', grayscale: 'check',
    fontSize: 'num', fontFamily: 'select', lineHeight: 'num', letterSpacing: 'num', wordSpacing: 'num', maxWidth: 'num',
    zoom: 'num', pitch: 'num', volume: 'num', follow: 'check', hlSentence: 'check', allVoices: 'check',
    lensZoom: 'num', lensSize: 'num', lensShape: 'select', lensMode: 'select', rulerHeight: 'num',
  };
  const FMT = {
    fontSize: (v) => v + 'px', lineHeight: (v) => v.toFixed(1), letterSpacing: (v) => v.toFixed(2),
    wordSpacing: (v) => v.toFixed(2), maxWidth: (v) => v + ' car.', zoom: (v) => Math.round(v * 100) + '%',
    rate: (v) => v.toFixed(1) + 'x', pitch: (v) => v.toFixed(1), volume: (v) => Math.round(v * 100) + '%',
    lensZoom: (v) => v + 'x', lensSize: (v) => v + 'px', rulerHeight: (v) => v + 'px',
  };

  // ------------------------------------------------------------------ estado
  const doc = { pdf: null, name: '', key: '', text: '', pages: [], words: [], sentences: [] };
  const R = {
    playing: false, gen: 0, cur: -1, sent: -1, utter: null,
    curEls: [], sentEls: [], restartTimer: 0, userScrollAt: 0, saveTimer: 0,
    estTimer: 0, watchTimer: 0, voiceUsed: null,
  };

  // ------------------------------------------------------------------ utilidades
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  function upperBound(arr, val, get) { // primeiro índice com get(x) > val
    let lo = 0, hi = arr.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (get(arr[m]) <= val) lo = m + 1; else hi = m; }
    return lo;
  }
  const wordText = (i) => doc.text.slice(doc.words[i].s, doc.words[i].e);
  const wordAtOffset = (off) => Math.max(0, upperBound(doc.words, off, (w) => w.s) - 1);
  const sentenceOfWord = (wi) => Math.max(0, upperBound(doc.sentences, wi, (s) => s.w0) - 1);

  function say(msg) {
    $('statusText').textContent = msg;
    const live = $('status'); live.textContent = ''; setTimeout(() => { live.textContent = msg; }, 30);
  }
  function showLoading(t) { $('loadingText').textContent = t; $('loading').hidden = false; }
  function hideLoading() { $('loading').hidden = true; }

  // ================================================================== ABRIR PDF
  async function openFile(file) {
    if (!file) return;
    if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') { say('O arquivo escolhido não é um PDF.'); return; }
    stop(true);
    showLoading('Abrindo ' + file.name + '…');
    try {
      const data = new Uint8Array(await file.arrayBuffer());
      if (doc.pdf) { try { await doc.pdf.destroy(); } catch { /* ignora */ } }
      const task = pdfjsLib.getDocument({ data, isEvalSupported: false });
      task.onPassword = (cb, reason) => {
        const pw = prompt(reason === 2 ? 'Senha incorreta. Digite novamente:' : 'Este PDF está protegido. Digite a senha:');
        if (pw === null) task.destroy(); else cb(pw);
      };
      const pdf = await task.promise;
      Object.assign(doc, { pdf, name: file.name, key: 'pos:' + file.name + ':' + file.size, text: '', pages: [], words: [], sentences: [] });

      let text = '';
      for (let n = 1; n <= pdf.numPages; n++) {
        $('loadingText').textContent = `Lendo texto… página ${n} de ${pdf.numPages}`;
        const page = await pdf.getPage(n);
        const vp = page.getViewport({ scale: 1 });
        const tc = await page.getTextContent();
        const built = buildPageText(tc.items);
        doc.pages.push({
          idx: n - 1, num: n, base: text.length, len: built.text.length, segs: built.segs,
          W: vp.width, H: vp.height, vt: vp.transform, firstWord: 0, lastWord: 0,
        });
        text += built.text + '\n\n';
        page.cleanup();
        if (n % 4 === 0) await new Promise((r) => setTimeout(r));
      }
      doc.text = text;
      indexWords();
      indexSentences();
      buildViews();
      R.cur = -1; R.sent = -1;

      $('pageTotal').textContent = '/ ' + pdf.numPages;
      $('pageInput').max = pdf.numPages;
      document.title = file.name + ' — Leitor de PDF';

      let msg = `Documento aberto: ${file.name}, ${pdf.numPages} página${pdf.numPages > 1 ? 's' : ''}.`;
      const emptyPages = doc.pages.filter((p) => p.firstWord === p.lastWord).length;
      if (!doc.words.length) {
        msg += ' Este PDF não tem texto selecionável (parece ser imagem digitalizada), por isso não pode ser narrado. Use o modo PDF e a lupa para visualizá-lo.';
        setView('pdf');
      } else if (emptyPages) {
        msg += ` ${emptyPages} página(s) sem texto (imagem).`;
      }
      const saved = parseInt(store.get(doc.key), 10);
      if (saved > 0 && saved < doc.words.length) {
        R.sent = -1; setSentence(sentenceOfWord(saved)); setWord(saved, true);
        msg += ` Continuando da página ${doc.words[saved].p + 1}.`;
      } else {
        viewer.scrollTop = 0;
      }
      say(msg + ' Pressione Espaço para ler.');
      viewer.focus();
    } catch (err) {
      console.error(err);
      say('Não foi possível abrir o PDF: ' + (err && err.message ? err.message : err));
    } finally {
      hideLoading();
    }
  }

  /** Monta o texto de uma página a partir dos itens do PDF.js, guardando onde cada item começa. */
  function buildPageText(items) {
    let t = '';
    const segs = [];
    let prev = null, eol = false;
    for (const it of items) {
      if (typeof it.str !== 'string') continue;
      const str = it.str.replace(/\u0000/g, '');
      if (!str) { if (it.hasEOL) eol = true; continue; }
      const tr = it.transform;
      const x = tr[4], y = tr[5];
      const h = Math.hypot(tr[2], tr[3]) || it.height || 10;
      if (prev) {
        const dy = prev.y - y; // > 0 = desceu
        const sameLine = Math.abs(dy) < Math.min(h, prev.h) * 0.5;
        if (eol || !sameLine) {
          const para = dy > Math.max(h, prev.h) * 1.9 || dy < -prev.h * 0.5 || x < prev.x0 - 2 * h && dy > 1.5 * h;
          t += para ? '\n\n' : '\n';
        } else if (!/\s$/.test(t) && !/^\s/.test(str) && x - prev.x2 > h * 0.15) {
          t += ' ';
        }
      }
      const s = t.length;
      t += str;
      segs.push({ s, e: t.length, tr, w: it.width, h });
      prev = { x0: x, x2: x + it.width, y, h };
      eol = !!it.hasEOL;
    }
    return { text: t, segs };
  }

  function indexWords() {
    const words = [];
    const re = /\S+/g;
    for (const p of doc.pages) {
      p.firstWord = words.length;
      const pt = doc.text.slice(p.base, p.base + p.len);
      let m;
      re.lastIndex = 0;
      while ((m = re.exec(pt))) words.push({ s: p.base + m.index, e: p.base + m.index + m[0].length, p: p.idx });
      p.lastWord = words.length;
    }
    doc.words = words;
  }

  const ABBR = new Set(('sr sra srta srs dr dra drs dras prof profa profs eng av art arts n nº no nos p pp pág págs ex fig figs vol ' +
    'cap obs tel cia ltda ed min máx mín aprox jan fev mar abr jun jul ago set out nov dez st mr mrs ms vs e.g i.e al sec séc').split(' '));

  function indexSentences() {
    const W = doc.words, out = [];
    let w0 = 0;
    for (let i = 0; i < W.length; i++) {
      const last = i === W.length - 1;
      let end = last;
      if (!last) {
        const t = wordText(i), nt = wordText(i + 1);
        const gap = doc.text.slice(W[i].e, W[i + 1].s);
        if (W[i + 1].p !== W[i].p || gap.includes('\n\n')) end = true;
        else if (/[.!?…]+["'”’»)\]]*$/.test(t)) {
          const core = t.replace(/["'”’»)\]]+$/, '').replace(/^[("'“‘«[]+/, '');
          const strong = /[!?…]$/.test(core);
          const abbr = !strong && (/^\p{Lu}\.$/u.test(core) || ABBR.has(core.slice(0, -1).toLowerCase()));
          end = strong || (!abbr && !/^[a-zà-ÿ]/.test(nt));
        } else if (i - w0 >= 30 && /[,;:]$/.test(t)) end = true;
        else if (i - w0 >= 60) end = true;
      }
      if (end) { out.push({ w0, w1: i }); w0 = i + 1; }
    }
    doc.sentences = out;
  }

  /** Palavra hifenizada no fim da linha ("pala-" + "vra"). */
  function hyphenJoin(i) {
    const W = doc.words;
    if (i + 1 >= W.length || W[i + 1].p !== W[i].p) return false;
    return /\p{L}-$/u.test(wordText(i)) && /^\p{Ll}/u.test(wordText(i + 1)) && doc.text.slice(W[i].e, W[i + 1].s).includes('\n');
  }

  // ================================================================== VISUALIZAÇÕES
  const textObserver = new IntersectionObserver((entries) => {
    for (const e of entries) if (e.isIntersecting) renderTextPage(doc.pages[+e.target.dataset.p]);
  }, { root: viewer, rootMargin: '1500px 0px' });

  const pdfObserver = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const p = doc.pages[+e.target.dataset.p];
      if (!p) continue;
      if (e.isIntersecting) renderPdfPage(p); else releasePdfPage(p);
    }
  }, { root: viewer, rootMargin: '1200px 0px' });

  function buildViews() {
    textObserver.disconnect(); pdfObserver.disconnect();
    textView.textContent = ''; pdfView.textContent = '';
    R.curEls = []; R.sentEls = [];
    const tf = document.createDocumentFragment(), pf = document.createDocumentFragment();
    for (const p of doc.pages) {
      const te = document.createElement('section');
      te.className = 'text-page'; te.dataset.p = p.idx;
      te.setAttribute('aria-label', 'Página ' + p.num);
      p.textEl = te; p.textRendered = false; p.wordEls = null;
      tf.appendChild(te);

      const pe = document.createElement('div');
      pe.className = 'pdf-page'; pe.dataset.p = p.idx;
      pe.style.width = p.W * S.zoom + 'px'; pe.style.height = p.H * S.zoom + 'px';
      pe.setAttribute('aria-label', 'Página ' + p.num);
      const num = document.createElement('span'); num.className = 'page-num'; num.textContent = 'Página ' + p.num;
      const cv = document.createElement('canvas'); cv.width = 0; cv.height = 0;
      pe.append(cv, num);
      p.pdfEl = pe; p.canvas = cv; p.rendered = false; p.rendering = false; p.token = 0; p.task = null;
      pf.appendChild(pe);
    }
    textView.appendChild(tf); pdfView.appendChild(pf);
    estimateTextHeights();
    for (const p of doc.pages) { textObserver.observe(p.textEl); pdfObserver.observe(p.pdfEl); }
    $('welcome').hidden = true;
    applyView();
  }

  function estimateTextHeights() {
    const avail = Math.max(200, Math.min(viewer.clientWidth - 112, S.maxWidth * S.fontSize * 0.6));
    const cpl = Math.max(10, avail / (S.fontSize * 0.58));
    for (const p of doc.pages) {
      if (p.textRendered) continue;
      const lines = p.len / cpl + (p.len ? 2 : 0);
      p.textEl.style.minHeight = Math.max(200, 100 + lines * S.fontSize * S.lineHeight) + 'px';
    }
  }

  function renderTextPage(p) {
    if (!p || p.textRendered) return;
    p.textRendered = true;
    const el = p.textEl;
    el.style.minHeight = '';
    el.textContent = '';
    const label = document.createElement('div');
    label.className = 'page-label'; label.textContent = 'Página ' + p.num; label.setAttribute('aria-hidden', 'true');
    el.appendChild(label);
    if (p.firstWord === p.lastWord) {
      const e = document.createElement('p'); e.className = 'empty';
      e.textContent = 'Página sem texto (provavelmente uma imagem ou digitalização). Veja-a no modo PDF.';
      el.appendChild(e);
      p.wordEls = [];
      return;
    }
    const W = doc.words;
    let para = document.createElement('p');
    el.appendChild(para);
    p.wordEls = new Array(p.lastWord - p.firstWord);
    for (let i = p.firstWord; i < p.lastWord; i++) {
      if (i > p.firstWord) {
        const gap = doc.text.slice(W[i - 1].e, W[i].s);
        if (gap.includes('\n\n')) { para = document.createElement('p'); el.appendChild(para); }
        else if (!hyphenJoin(i - 1)) para.appendChild(document.createTextNode(' '));
      }
      const sp = document.createElement('span');
      sp.className = 'w'; sp.dataset.i = i; sp.textContent = doc.text.slice(W[i].s, W[i].e);
      para.appendChild(sp);
      p.wordEls[i - p.firstWord] = sp;
    }
    // reaplica destaques que caem nesta página
    if (S.view === 'text') {
      if (R.sent >= 0 && S.hlSentence) {
        const s = doc.sentences[R.sent];
        for (let i = Math.max(s.w0, p.firstWord); i <= Math.min(s.w1, p.lastWord - 1); i++) {
          p.wordEls[i - p.firstWord].classList.add('sent'); R.sentEls.push(p.wordEls[i - p.firstWord]);
        }
      }
      if (R.cur >= p.firstWord && R.cur < p.lastWord) {
        const c = p.wordEls[R.cur - p.firstWord]; c.classList.add('cur'); R.curEls.push(c);
      }
    }
  }

  function wordEl(i) {
    const p = doc.pages[doc.words[i].p];
    renderTextPage(p);
    return p.wordEls[i - p.firstWord];
  }

  // ---------- modo PDF
  async function renderPdfPage(p) {
    if (p.rendered || p.rendering || !doc.pdf) return;
    p.rendering = true;
    const token = ++p.token;
    const pdf = doc.pdf;
    try {
      const page = await pdf.getPage(p.num);
      let scale = S.zoom * Math.min(window.devicePixelRatio || 1, 2) * 1.5; // resolução extra para a lupa
      const maxPx = 14e6;
      if (p.W * p.H * scale * scale > maxPx) scale = Math.sqrt(maxPx / (p.W * p.H));
      const vp = page.getViewport({ scale });
      const cv = document.createElement('canvas');
      cv.width = Math.floor(vp.width); cv.height = Math.floor(vp.height);
      p.task = page.render({ canvasContext: cv.getContext('2d'), viewport: vp });
      await p.task.promise;
      if (token !== p.token || pdf !== doc.pdf) return;
      p.canvas.replaceWith(cv); p.canvas = cv; p.rendered = true;
      if (L.page === p.pdfEl) requestOverlay(true);
    } catch (e) {
      if (!e || e.name !== 'RenderingCancelledException') console.warn('Falha ao desenhar página', p.num, e);
    } finally {
      if (token === p.token) { p.rendering = false; p.task = null; }
    }
  }

  function releasePdfPage(p) {
    if (p.task) { try { p.task.cancel(); } catch { /* ignora */ } }
    p.token++; p.rendering = false; p.task = null;
    if (p.rendered) { p.canvas.width = 0; p.canvas.height = 0; p.rendered = false; }
  }

  function relayoutPdf() {
    if (!doc.pdf) return;
    const a = captureAnchor();
    for (const p of doc.pages) {
      if (p.task) { try { p.task.cancel(); } catch { /* ignora */ } }
      p.token++; p.rendering = false; p.task = null; p.rendered = false;
      p.pdfEl.style.width = p.W * S.zoom + 'px'; p.pdfEl.style.height = p.H * S.zoom + 'px';
    }
    restoreAnchor(a);
    pdfObserver.disconnect();
    for (const p of doc.pages) pdfObserver.observe(p.pdfEl);
  }

  /** Retângulos (coordenadas da página em escala 1, origem no topo) que cobrem [gs, ge) do texto. */
  function rectsFor(p, gs, ge) {
    const s = gs - p.base, e = ge - p.base, out = [];
    let k = upperBound(p.segs, s, (g) => g.e - 1);
    for (; k < p.segs.length && p.segs[k].s < e; k++) {
      const g = p.segs[k];
      const len = g.e - g.s || 1;
      const a = Math.max(s, g.s) - g.s, b = Math.min(e, g.e) - g.s;
      if (b <= a) continue;
      const r = segRect(p, g);
      out.push({ x: r.x + r.w * a / len, y: r.y, w: r.w * (b - a) / len, h: r.h });
    }
    // une retângulos da mesma linha
    const merged = [];
    for (const r of out) {
      const m = merged.find((q) => Math.abs(q.y - r.y) < Math.min(q.h, r.h) * 0.5 && r.x - (q.x + q.w) < r.h * 3 && q.x - (r.x + r.w) < r.h * 3);
      if (m) {
        const x1 = Math.min(m.x, r.x), y1 = Math.min(m.y, r.y);
        m.w = Math.max(m.x + m.w, r.x + r.w) - x1; m.h = Math.max(m.y + m.h, r.y + r.h) - y1; m.x = x1; m.y = y1;
      } else merged.push({ ...r });
    }
    return merged;
  }

  function segRect(p, g) {
    const tx = pdfjsLib.Util.transform(p.vt, g.tr);
    const fh = Math.hypot(tx[2], tx[3]) || g.h;
    return { x: tx[4], y: tx[5] - fh * 0.92, w: g.w, h: fh * 1.2 };
  }

  function addHl(p, rects, cls) {
    const els = [];
    for (const r of rects) {
      const d = document.createElement('div');
      d.className = 'hl ' + cls;
      d.style.left = (r.x - 1) / p.W * 100 + '%';
      d.style.top = r.y / p.H * 100 + '%';
      d.style.width = (r.w + 2) / p.W * 100 + '%';
      d.style.height = r.h / p.H * 100 + '%';
      p.pdfEl.appendChild(d);
      els.push(d);
    }
    return els;
  }

  // ================================================================== DESTAQUES
  function clearWordHl() {
    for (const el of R.curEls) { if (el.classList.contains('hl')) el.remove(); else el.classList.remove('cur'); }
    R.curEls = [];
  }
  function clearSentenceHl() {
    for (const el of R.sentEls) { if (el.classList.contains('hl')) el.remove(); else el.classList.remove('sent'); }
    R.sentEls = [];
  }

  function drawWordHl() {
    const i = R.cur;
    if (i < 0 || i >= doc.words.length) return;
    if (S.view === 'text') {
      const el = wordEl(i);
      if (el) { el.classList.add('cur'); R.curEls.push(el); }
    } else {
      const w = doc.words[i], p = doc.pages[w.p];
      R.curEls.push(...addHl(p, rectsFor(p, w.s, w.e), 'cur'));
    }
  }

  function drawSentenceHl() {
    if (!S.hlSentence || R.sent < 0 || !doc.sentences.length) return;
    const s = doc.sentences[R.sent];
    if (S.view === 'text') {
      for (let i = s.w0; i <= s.w1; i++) { const el = wordEl(i); if (el) { el.classList.add('sent'); R.sentEls.push(el); } }
    } else {
      const W = doc.words;
      for (let pi = W[s.w0].p; pi <= W[s.w1].p; pi++) {
        const p = doc.pages[pi];
        const a = Math.max(s.w0, p.firstWord), b = Math.min(s.w1, p.lastWord - 1);
        if (b < a) continue;
        R.sentEls.push(...addHl(p, rectsFor(p, W[a].s, W[b].e), 'sent'));
      }
    }
  }

  function setSentence(si) {
    if (si === R.sent) return;
    clearSentenceHl(); R.sent = si; drawSentenceHl();
    requestOverlay(true);
  }

  let wordRaf = 0;
  function setWord(i, forceScroll) {
    // a troca do destaque é imediata; rolagem, lupa e régua ficam para o próximo quadro
    clearWordHl(); R.cur = i; drawWordHl();
    if (forceScroll) { followScroll(true); }
    else if (!wordRaf) {
      wordRaf = requestAnimationFrame(() => {
        wordRaf = 0;
        if (R.cur < 0) return;
        followScroll(false);
        if (document.activeElement !== $('pageInput')) $('pageInput').value = doc.words[R.cur].p + 1;
        requestOverlay(true);
      });
    }
    if (forceScroll) {
      if (document.activeElement !== $('pageInput')) $('pageInput').value = doc.words[i].p + 1;
      requestOverlay(true);
    }
    clearTimeout(R.saveTimer);
    R.saveTimer = setTimeout(() => store.set(doc.key, String(R.cur)), 1500);
  }

  function refreshHighlights() {
    clearWordHl(); clearSentenceHl();
    drawSentenceHl(); drawWordHl();
    requestOverlay(true);
  }

  function followScroll(force) {
    if (!force && (!S.follow || Date.now() - R.userScrollAt < 4000)) return;
    const el = R.curEls[0];
    if (!el) return;
    const r = el.getBoundingClientRect(), vr = viewer.getBoundingClientRect();
    const opts = { behavior: force ? 'auto' : 'smooth' };
    let move = false;
    if (force || r.top < vr.top + vr.height * 0.12 || r.bottom > vr.top + vr.height * 0.7) {
      opts.top = viewer.scrollTop + (r.top - vr.top) - vr.height * 0.35; move = true;
    }
    if (r.left < vr.left + 20 || r.right > vr.right - 20) {
      opts.left = viewer.scrollLeft + (r.left - vr.left) - vr.width * 0.3; move = true;
    }
    if (move) viewer.scrollTo(opts);
  }

  // ================================================================== NARRAÇÃO
  let voices = [];
  const failedOnline = new Set(); // vozes online que falharam nesta sessão (sem conexão)
  const isPtBR = (v) => /^pt[-_]BR/i.test(v.lang);
  const isOnlineVoice = (v) => !v.localService;
  const isOnline = () => navigator.onLine !== false;
  // qualidade: vozes neurais "Natural" > outras online > vozes do computador
  const quality = (v) => (/natural|neural/i.test(v.name) ? 3 : isOnlineVoice(v) ? 2 : 1);
  const shortName = (v) => v.name.replace(/^Microsoft\s+/i, '').replace(/\s*-\s*(Portuguese|Português).*$/i, '').trim();
  // correção de atraso da marcação (%), guardada por voz; velocidade de fala aprendida por voz
  const SYNC_DEFAULT = 6;
  const speedCal = {};
  const syncFor = (v) => {
    const x = S.sync && S.sync[v ? v.voiceURI : 'default'];
    return typeof x === 'number' ? x : SYNC_DEFAULT;
  };
  function setSync(val) {
    const v = effectiveVoice();
    S.sync = Object.assign({}, S.sync, { [v ? v.voiceURI : 'default']: clamp(val, 0, 25) });
    updateSyncUi();
    saveSettings();
    restartIfPlaying();
  }
  function updateSyncUi() {
    const v = syncFor(effectiveVoice());
    if (document.activeElement !== $('sync')) $('sync').value = v;
    $('syncOut').textContent = v + '%';
  }
  const voiceUsable = (v) => !isOnlineVoice(v) || (isOnline() && !failedOnline.has(v.voiceURI));

  /** Vozes exibidas no menu: português do Brasil (ou português, ou todas, se não houver). */
  function visibleVoices() {
    if (S.allVoices) return voices;
    let list = voices.filter(isPtBR);
    if (!list.length) list = voices.filter((v) => /^pt/i.test(v.lang));
    return list.length ? list : voices;
  }

  function bestVoice() {
    const cand = visibleVoices().filter(voiceUsable);
    const pt = cand.filter(isPtBR);
    const pool = pt.length ? pt : cand;
    return pool.slice().sort((a, b) => quality(b) - quality(a))[0] || null;
  }

  /** Voz que será realmente usada (com troca automática para offline se a internet faltar). */
  function effectiveVoice() {
    if (S.voice !== 'auto') {
      const pref = voices.find((v) => v.voiceURI === S.voice);
      if (pref && voiceUsable(pref)) return pref;
    }
    return bestVoice();
  }

  function loadVoices() {
    if (!synth) return;
    voices = synth.getVoices().slice();
    voices.sort((a, b) => quality(b) - quality(a) || a.name.localeCompare(b.name));
    refreshVoiceUi();
  }

  function fillVoiceSelect(sel) {
    const eff = effectiveVoice();
    sel.textContent = '';
    const auto = document.createElement('option');
    auto.value = 'auto';
    auto.textContent = '✨ Automática' + (eff ? ' — ' + shortName(eff) : '');
    sel.appendChild(auto);
    const list = visibleVoices();
    const groups = [
      [list.filter((v) => !isOnlineVoice(v)), '💻 Neste computador (sem internet)'],
      [list.filter(isOnlineVoice), isOnline() ? '🌐 Online — mais realistas' : '🌐 Online — indisponíveis sem internet'],
    ];
    for (const [vs, label] of groups) {
      if (!vs.length) continue;
      const og = document.createElement('optgroup');
      og.label = label;
      for (const v of vs) {
        const o = document.createElement('option');
        o.value = v.voiceURI;
        o.textContent = shortName(v) + (S.allVoices || !isPtBR(v) ? ` (${v.lang})` : '') + (quality(v) === 3 ? ' ★' : '');
        if (!voiceUsable(v)) { o.disabled = true; o.textContent += ' — sem conexão'; }
        og.appendChild(o);
      }
      sel.appendChild(og);
    }
    sel.value = [...sel.options].some((o) => o.value === S.voice) ? S.voice : 'auto';
  }

  function refreshVoiceUi() {
    fillVoiceSelect($('voiceTop'));
    fillVoiceSelect($('voice'));
    const eff = effectiveVoice();
    updateSyncUi();
    const badge = $('netBadge');
    badge.className = 'net-badge ' + (isOnline() ? 'online' : 'offline');
    badge.textContent = isOnline() ? '🌐 Online' : '💻 Offline';
    badge.title = isOnline() ? 'Conectado: vozes online disponíveis' : 'Sem internet: usando vozes do computador';

    const warn = $('voiceWarn');
    const pref = S.voice !== 'auto' && voices.find((v) => v.voiceURI === S.voice);
    if (pref && eff !== pref) {
      warn.textContent = `⚠ A voz "${shortName(pref)}" precisa de internet. Usando "${eff ? shortName(eff) : '—'}" até a conexão voltar.`;
      warn.hidden = false;
    } else if (isOnline() && !visibleVoices().some(isOnlineVoice)) {
      warn.textContent = 'Nenhuma voz online encontrada neste navegador. Abra o leitor no Microsoft Edge para ter as vozes "Natural", mais realistas.';
      warn.hidden = false;
    } else warn.hidden = true;

    $('voiceInfo').textContent = eff
      ? `🗣 ${shortName(eff)} ${isOnlineVoice(eff) ? '(online)' : '(offline)'}`
      : (synth ? 'Nenhuma voz encontrada' : 'Navegador sem suporte a voz');
  }

  /** Se a voz efetiva mudou (ex.: internet caiu ou voltou), retoma a leitura com a nova voz. */
  function voiceMaybeChanged() {
    refreshVoiceUi();
    const eff = effectiveVoice();
    if (R.playing && R.voiceUsed && eff && eff.voiceURI !== R.voiceUsed) speakFromWord(R.cur);
  }

  function onlineVoiceFailed(uri) {
    failedOnline.add(uri);
    const eff = effectiveVoice();
    say(eff ? `Voz online indisponível. Continuando com "${shortName(eff)}" (sem internet).` : 'Nenhuma voz disponível.');
    refreshVoiceUi();
    if (R.playing && eff) speakFromWord(R.cur); else pause(true);
  }

  function makeUtterance(text) {
    const u = new SpeechSynthesisUtterance(text);
    const v = effectiveVoice();
    if (v) { u.voice = v; u.lang = v.lang; } else u.lang = 'pt-BR';
    u.rate = S.rate; u.pitch = S.pitch; u.volume = S.volume;
    R.voiceUsed = v ? v.voiceURI : null;
    return u;
  }

  function clearSpeechTimers() { clearTimeout(R.estTimer); clearTimeout(R.watchTimer); }

  function speakFromWord(i) {
    if (!synth) { say('Este navegador não tem síntese de voz. Use o Microsoft Edge ou o Google Chrome.'); return; }
    if (!doc.words.length) return;
    i = clamp(i, 0, doc.words.length - 1);
    R.gen++; synth.cancel(); clearSpeechTimers();
    R.playing = true; updatePlayBtn();
    const si = sentenceOfWord(i);
    setSentence(si); setWord(i);
    const g = R.gen;
    setTimeout(() => { if (g === R.gen && R.playing) speakSentence(si, i); }, 80);
  }

  function speakSentence(si, fromWord) {
    if (si >= doc.sentences.length) { finished(); return; }
    const sen = doc.sentences[si];
    const w0 = fromWord !== undefined ? Math.max(fromWord, sen.w0) : sen.w0;
    const voice = effectiveVoice();
    const online = !!voice && isOnlineVoice(voice);
    // vozes online podem parar em falas longas: divide em blocos de até 25 palavras
    const w1 = online ? Math.min(sen.w1, w0 + 24) : sen.w1;
    let txt = '';
    const starts = [], idx = [];
    for (let i = w0; i <= w1; i++) {
      let w = wordText(i);
      const join = i < w1 && hyphenJoin(i);
      if (join) w = w.slice(0, -1);
      starts.push(txt.length); idx.push(i);
      txt += w + (join ? '' : ' ');
    }
    // símbolos que as vozes leem mal viram espaço (mesmo tamanho, índices preservados)
    txt = txt.replace(/[•▪●■□◦▶►_|~]/g, ' ');
    const g = R.gen;
    const next = () => (w1 < sen.w1 ? speakSentence(si, w1 + 1) : speakSentence(si + 1));
    if (!txt.trim()) { next(); return; }
    const u = makeUtterance(txt);
    let started = false, gotBoundary = false, t0 = 0, lastK = -1;
    const calKey = (voice ? voice.voiceURI : 'default') + '@' + S.rate;
    const cps = speedCal[calKey] || 14 * S.rate; // caracteres por segundo (aprendido a cada frase)
    const corr = 1 + syncFor(voice) / 100;       // correção de atraso escolhida para esta voz

    // mostra a palavra que contém o caractere c (nunca volta para trás dentro da fala)
    const markChar = (c) => {
      const k = clamp(upperBound(starts, c, (x) => x) - 1, 0, idx.length - 1);
      if (k <= lastK) return;
      lastK = k;
      if (idx[k] !== R.cur) setWord(idx[k]);
    };

    // Vozes que não informam a palavra atual (ex.: Google no Chrome): estima pelo tempo.
    const estimate = () => {
      if (g !== R.gen || gotBoundary) return;
      markChar((performance.now() - t0) / 1000 * cps * corr);
      R.estTimer = setTimeout(estimate, 50);
    };

    u.onstart = () => {
      if (g !== R.gen) return;
      started = true; clearTimeout(R.watchTimer);
      t0 = performance.now();
      setSentence(si); lastK = 0; if (R.cur !== w0) setWord(w0);
      R.estTimer = setTimeout(estimate, 400);
    };
    u.onboundary = (e) => {
      if (g !== R.gen || (e.name && e.name !== 'word')) return;
      gotBoundary = true; clearTimeout(R.estTimer);
      // a correção adianta a marcação proporcionalmente ao avanço na frase,
      // compensando vozes cujos eventos chegam cada vez mais atrasados
      markChar(e.charIndex === 0 ? 0 : e.charIndex * corr + 0.5);
    };
    u.onend = () => {
      if (g !== R.gen) return;
      const dur = (performance.now() - t0) / 1000;
      if (started && dur > 0.8 && txt.length > 20) {
        const measured = txt.trim().length / dur;
        speedCal[calKey] = speedCal[calKey] ? speedCal[calKey] * 0.7 + measured * 0.3 : measured;
      }
      if (R.playing) { clearSpeechTimers(); next(); }
    };
    u.onerror = (e) => {
      if (g !== R.gen || e.error === 'interrupted' || e.error === 'canceled') return;
      console.warn('Erro de voz:', e.error);
      clearSpeechTimers();
      if (online) onlineVoiceFailed(voice.voiceURI);
      else if (R.playing) next();
    };
    // voz online que não começa em 6 s (internet instável): troca para a voz do computador
    if (online) {
      R.watchTimer = setTimeout(() => {
        if (g === R.gen && R.playing && !started) { synth.cancel(); onlineVoiceFailed(voice.voiceURI); }
      }, 6000);
    }
    R.utter = u; // evita que o navegador descarte o objeto antes do fim
    synth.resume();
    synth.speak(u);
  }

  function finished() {
    R.playing = false; R.gen++; clearSpeechTimers(); updatePlayBtn();
    say('Fim do documento.');
  }

  function play() {
    if (!doc.pdf) { $('fileInput').click(); return; }
    if (!doc.words.length) { say('Este PDF não tem texto para ler (é uma imagem digitalizada).'); return; }
    // começa pela seleção do usuário, se houver
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.anchorNode) {
      const node = sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement;
      const w = node && node.closest && node.closest('.w');
      if (w) { sel.removeAllRanges(); speakFromWord(+w.dataset.i); return; }
    }
    let start = R.cur;
    const cp = currentPageIndex();
    if (start < 0 || Math.abs(doc.words[start].p - cp) > 1) start = firstVisibleWord();
    speakFromWord(start);
    say('Lendo');
  }

  function pause(silent) {
    R.playing = false; R.gen++; clearSpeechTimers();
    if (synth) synth.cancel();
    updatePlayBtn();
    if (!silent) say('Pausado');
  }

  function stop(silent) {
    pause(true);
    clearWordHl(); clearSentenceHl();
    R.cur = -1; R.sent = -1;
    requestOverlay(true);
    if (!silent) say('Leitura parada');
  }

  function togglePlay() { if (R.playing) pause(); else play(); }

  function jumpToWord(i) {
    if (R.playing) speakFromWord(i);
    else { setSentence(sentenceOfWord(i)); setWord(i); }
  }

  function moveSentence(dir) {
    if (!doc.sentences.length) return;
    const base = R.cur >= 0 ? R.cur : firstVisibleWord();
    let si = sentenceOfWord(base);
    if (dir < 0 && R.cur > doc.sentences[si].w0 + 1) { /* volta ao início da frase atual */ }
    else si = clamp(si + dir, 0, doc.sentences.length - 1);
    R.userScrollAt = 0;
    jumpToWord(doc.sentences[si].w0);
  }

  function restartIfPlaying() {
    if (!R.playing) return;
    clearTimeout(R.restartTimer);
    R.restartTimer = setTimeout(() => { if (R.playing) speakFromWord(R.cur); }, 300);
  }

  function updatePlayBtn() {
    const b = $('btnPlay');
    b.innerHTML = R.playing ? '⏸ <span>Pausar</span>' : '▶ <span>Ler</span>';
    b.setAttribute('aria-label', R.playing ? 'Pausar' : 'Ler');
  }

  // ================================================================== NAVEGAÇÃO
  const pageEl = (p) => (S.view === 'text' ? p.textEl : p.pdfEl);

  function currentPageIndex() {
    if (!doc.pages.length) return 0;
    const y = viewer.scrollTop + viewer.clientHeight * 0.25;
    return clamp(upperBound(doc.pages, y, (p) => pageEl(p).offsetTop) - 1, 0, doc.pages.length - 1);
  }

  function firstVisibleWord() {
    const p = doc.pages[currentPageIndex()];
    if (!p) return 0;
    if (p.firstWord === p.lastWord) {
      const next = doc.pages.slice(p.idx).find((q) => q.lastWord > q.firstWord);
      return next ? next.firstWord : 0;
    }
    const top = viewer.getBoundingClientRect().top + 8;
    if (S.view === 'text') {
      renderTextPage(p);
      const k = p.wordEls.findIndex((el) => el.getBoundingClientRect().bottom > top);
      return p.firstWord + Math.max(0, k);
    }
    const pr = p.pdfEl.getBoundingClientRect();
    const scale = pr.height / p.H;
    for (let i = p.firstWord; i < p.lastWord; i++) {
      const r = rectsFor(p, doc.words[i].s, doc.words[i].e)[0];
      if (r && pr.top + (r.y + r.h) * scale > top) return i;
    }
    return p.firstWord;
  }

  function goToPage(n) {
    if (!doc.pages.length) return;
    const p = doc.pages[clamp(n, 1, doc.pages.length) - 1];
    if (S.view === 'text') renderTextPage(p);
    R.userScrollAt = Date.now();
    viewer.scrollTo({ top: pageEl(p).offsetTop - 12 });
    $('pageInput').value = p.num;
    say('Página ' + p.num);
  }

  function captureAnchor() {
    if (!doc.pages.length) return null;
    const p = doc.pages[currentPageIndex()];
    const el = pageEl(p);
    return { p, frac: (viewer.scrollTop - el.offsetTop) / Math.max(1, el.offsetHeight) };
  }
  function restoreAnchor(a) {
    if (!a) return;
    const el = pageEl(a.p);
    viewer.scrollTop = el.offsetTop + a.frac * el.offsetHeight;
  }

  function setView(v) {
    if (v === S.view && !textView.hidden !== !pdfView.hidden) return;
    const cp = doc.pages.length ? currentPageIndex() : 0;
    S.view = v; saveSettings();
    applyView();
    if (doc.pages.length) {
      clearWordHl(); clearSentenceHl();
      const p = doc.pages[cp];
      if (v === 'text') renderTextPage(p);
      viewer.scrollTop = pageEl(p).offsetTop - 12;
      drawSentenceHl(); drawWordHl();
      if (R.cur >= 0 && doc.words[R.cur].p === cp) followScroll(true);
    }
    say(v === 'text' ? 'Modo texto' : 'Modo PDF');
  }

  function applyView() {
    const has = !!doc.pdf;
    textView.hidden = !has || S.view !== 'text';
    pdfView.hidden = !has || S.view !== 'pdf';
    $('viewText').classList.toggle('active', S.view === 'text');
    $('viewPdf').classList.toggle('active', S.view === 'pdf');
    $('viewText').setAttribute('aria-checked', S.view === 'text');
    $('viewPdf').setAttribute('aria-checked', S.view === 'pdf');
    requestOverlay(true);
  }

  // ================================================================== LUPA E RÉGUA
  const lens = $('lens'), lensInner = $('lensInner');
  const L = { mouse: { x: -1, y: -1 }, page: null, dirty: true, raf: 0 };

  function requestOverlay(dirty) {
    if (dirty) L.dirty = true;
    if (!L.raf) L.raf = requestAnimationFrame(() => { L.raf = 0; updateLens(); updateRuler(); });
  }

  function currentWordBox() {
    const el = R.curEls[0];
    if (!el || !el.isConnected) return null;
    const r = el.getBoundingClientRect();
    if (!r.width && !r.height) return null;
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, el };
  }

  function updateLens() {
    if (!S.lens || !doc.pdf) { lens.hidden = true; return; }
    const vr = viewer.getBoundingClientRect();
    let ax, ay, pe;
    if (S.lensMode === 'narration') {
      const b = currentWordBox();
      if (!b) { lens.hidden = true; return; }
      ax = b.x; ay = b.y; pe = b.el.closest('.text-page, .pdf-page');
    } else {
      ax = L.mouse.x; ay = L.mouse.y;
      if (ax < vr.left || ax > vr.right || ay < vr.top || ay > vr.bottom) { lens.hidden = true; return; }
      pe = document.elementsFromPoint(ax, ay).map((e) => e.closest && e.closest('#viewer .text-page, #viewer .pdf-page')).find(Boolean);
    }
    if (!pe) { lens.hidden = true; return; }

    const sz = S.lensSize;
    let lw, lh;
    if (S.lensShape === 'circle') { lw = lh = sz; }
    else if (S.lensShape === 'rect') { lw = sz * 1.5; lh = sz; }
    else { lw = Math.min(window.innerWidth - 24, sz * 3); lh = Math.max(90, sz * 0.45); }
    lens.className = S.lensShape;
    lens.style.width = lw + 'px'; lens.style.height = lh + 'px';

    let lx, ly;
    if (S.lensMode === 'narration') {
      lx = vr.left + (vr.width - lw) / 2;
      ly = vr.bottom - lh - 16;
      if (ay > ly - 30) ly = vr.top + 16; // não cobre a palavra lida
    } else { lx = ax - lw / 2; ly = ay - lh / 2; }
    lx = clamp(lx, 4, window.innerWidth - lw - 4); ly = clamp(ly, 4, window.innerHeight - lh - 4);
    lens.style.left = lx + 'px'; lens.style.top = ly + 'px';

    const pr = pe.getBoundingClientRect();
    if (L.dirty || L.page !== pe) {
      lensInner.textContent = '';
      const c = pe.cloneNode(true);
      c.style.width = pr.width + 'px'; c.style.height = pr.height + 'px';
      c.style.maxWidth = 'none'; c.style.minHeight = '0';
      if (pe.classList.contains('pdf-page')) {
        const oc = pe.querySelector('canvas'), cc = c.querySelector('canvas');
        if (oc && cc && oc.width) { cc.width = oc.width; cc.height = oc.height; cc.getContext('2d').drawImage(oc, 0, 0); }
      }
      lensInner.appendChild(c);
      L.page = pe; L.dirty = false;
    }
    const z = S.lensZoom, cw = lw - 8, ch = lh - 8;
    lensInner.style.transform = `translate(${cw / 2 - (ax - pr.left) * z}px, ${ch / 2 - (ay - pr.top) * z}px) scale(${z})`;
    lens.hidden = false;
  }

  function updateRuler() {
    const top = $('rulerTop'), bot = $('rulerBottom');
    if (!S.ruler || !doc.pdf) { top.hidden = bot.hidden = true; return; }
    const vr = viewer.getBoundingClientRect();
    let y;
    const b = R.playing ? currentWordBox() : null;
    if (b) y = b.y;
    else if (L.mouse.y >= 0) y = L.mouse.y;
    else y = vr.top + vr.height / 2;
    const h = S.rulerHeight;
    const t1 = clamp(y - h / 2, vr.top, vr.bottom), t2 = clamp(y + h / 2, vr.top, vr.bottom);
    top.style.top = vr.top + 'px'; top.style.height = t1 - vr.top + 'px';
    bot.style.top = t2 + 'px'; bot.style.height = vr.bottom - t2 + 'px'; bot.style.bottom = 'auto';
    top.hidden = bot.hidden = false;
  }

  // ================================================================== CONFIGURAÇÕES
  function applySettings(changed) {
    const b = document.body;
    b.className = 'theme-' + S.theme;
    b.classList.toggle('invert', S.invert);
    b.classList.toggle('pdf-dark', S.pdfDark);
    b.classList.toggle('grayscale', S.grayscale);
    const st = document.documentElement.style;
    st.setProperty('--font-size', S.fontSize + 'px');
    st.setProperty('--font-family', S.fontFamily);
    st.setProperty('--line-height', S.lineHeight);
    st.setProperty('--letter-spacing', S.letterSpacing + 'em');
    st.setProperty('--word-spacing', S.wordSpacing + 'em');
    st.setProperty('--max-width', S.maxWidth + 'ch');

    for (const [k, type] of Object.entries(BIND)) {
      const el = $(k);
      if (!el) continue;
      if (type === 'check') el.checked = !!S[k]; else if (document.activeElement !== el) el.value = S[k];
      const out = $(k + 'Out');
      if (out && FMT[k]) out.textContent = FMT[k](+S[k]);
    }
    $('rate').value = S.rate; $('rate2').value = S.rate;
    $('rateOut').textContent = $('rateOut2').textContent = FMT.rate(S.rate);
    $('btnLens').setAttribute('aria-pressed', S.lens);
    $('btnRuler').setAttribute('aria-pressed', S.ruler);
    $('btnInvert').setAttribute('aria-pressed', S.invert);

    if (changed === 'zoom') relayoutPdf();
    if (changed === 'hlSentence') refreshHighlights();
    if (changed === 'allVoices') refreshVoiceUi();
    if (['rate', 'pitch', 'volume', 'voice'].includes(changed)) restartIfPlaying();
    if (['fontSize', 'lineHeight', 'maxWidth', 'fontFamily', 'letterSpacing', 'wordSpacing'].includes(changed) && doc.pdf) estimateTextHeights();
    requestOverlay(true);
    saveSettings();
  }

  /** Muda uma configuração mantendo a posição de leitura na tela. */
  function setSetting(k, v) {
    const anchorKeys = ['fontSize', 'lineHeight', 'maxWidth', 'fontFamily', 'letterSpacing', 'wordSpacing'];
    const a = anchorKeys.includes(k) && S.view === 'text' ? captureAnchor() : null;
    S[k] = v;
    applySettings(k);
    if (a) {
      restoreAnchor(a);
      if (R.cur >= 0 && doc.words[R.cur].p === a.p.idx) followScroll(true);
    }
  }

  function bindSettings() {
    for (const [k, type] of Object.entries(BIND)) {
      const el = $(k);
      if (!el) continue;
      el.addEventListener(type === 'num' ? 'input' : 'change', () => {
        setSetting(k, type === 'check' ? el.checked : type === 'num' ? parseFloat(el.value) : el.value);
      });
    }
    for (const id of ['rate', 'rate2']) $(id).addEventListener('input', (e) => setSetting('rate', parseFloat(e.target.value)));
    $('sync').addEventListener('input', (e) => setSync(parseInt(e.target.value, 10)));
    for (const id of ['voice', 'voiceTop']) {
      $(id).addEventListener('change', (e) => {
        S.voice = e.target.value;
        refreshVoiceUi();
        applySettings('voice');
        const eff = effectiveVoice();
        say('Voz: ' + (S.voice === 'auto' ? 'automática, ' : '') + (eff ? shortName(eff) : 'nenhuma'));
      });
    }
  }

  // ---------- botões − / + dos controles deslizantes
  const SLIDER_KEY = { rate2: 'rate' }; // controles que alteram a mesma configuração
  const SLIDER_NAME = { rate: 'Velocidade', rate2: 'Velocidade' };

  function stepSlider(id, dir) {
    const el = $(id);
    if (!el) return;
    if (id === 'sync') {
      setSync(syncFor(effectiveVoice()) + dir);
      say('Correção de atraso: ' + syncFor(effectiveVoice()) + '%');
      return;
    }
    const key = SLIDER_KEY[id] || id;
    const step = parseFloat(el.step) || 1;
    const dec = (String(el.step).split('.')[1] || '').length;
    const v = clamp(+(parseFloat(S[key]) + dir * step).toFixed(dec), parseFloat(el.min), parseFloat(el.max));
    setSetting(key, v);
    const name = SLIDER_NAME[id] || 'Valor';
    say(`${name}: ${FMT[key] ? FMT[key](v) : v}` +
      (v <= parseFloat(el.min) ? ' (mínimo)' : v >= parseFloat(el.max) ? ' (máximo)' : ''));
  }

  /** Nos Ajustes, cada controle deslizante ganha botões − e + (sem precisar arrastar). */
  function addSliderButtons() {
    for (const input of document.querySelectorAll('#settings input[type=range]')) {
      const label = input.closest('label');
      const name = label ? [...label.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(' ').trim() : input.id;
      SLIDER_NAME[input.id] = name;
      input.setAttribute('aria-label', name);
      // troca <label> por <div>: botão dentro de label seria acionado ao clicar no texto
      if (label) {
        const div = document.createElement('div');
        div.className = 'field';
        while (label.firstChild) div.appendChild(label.firstChild);
        label.replaceWith(div);
      }
      const row = document.createElement('div');
      row.className = 'slider-row';
      input.replaceWith(row);
      const mk = (dir) => {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'step-btn';
        b.dataset.target = input.id; b.dataset.dir = dir;
        b.textContent = dir < 0 ? '−' : '+';
        b.setAttribute('aria-label', (dir < 0 ? 'Diminuir ' : 'Aumentar ') + name.toLowerCase());
        b.title = b.getAttribute('aria-label');
        return b;
      };
      row.append(mk(-1), input, mk(1));
    }
    document.addEventListener('click', (e) => {
      const b = e.target.closest('.step-btn');
      if (b) stepSlider(b.dataset.target, +b.dataset.dir);
    });
  }

  function changeSize(dir) {
    if (S.view === 'text') {
      setSetting('fontSize', clamp(S.fontSize + dir * 2, 12, 96));
      say('Fonte ' + S.fontSize);
    } else {
      setSetting('zoom', clamp(S.zoom + dir * 0.25, 0.5, 4));
      say('Zoom ' + Math.round(S.zoom * 100) + '%');
    }
  }

  function toggleSettings(force) {
    const panel = $('settings');
    const open = force !== undefined ? force : panel.hidden;
    panel.hidden = !open;
    $('btnSettings').setAttribute('aria-expanded', open);
    if (open) $('btnCloseSettings').focus(); else $('btnSettings').focus();
  }

  // ================================================================== EVENTOS
  function bindUi() {
    $('btnOpen').onclick = () => $('fileInput').click();
    $('fileInput').onchange = (e) => { openFile(e.target.files[0]); e.target.value = ''; };
    $('btnPlay').onclick = togglePlay;
    $('btnStop').onclick = () => stop();
    $('btnPrev').onclick = () => moveSentence(-1);
    $('btnNext').onclick = () => moveSentence(1);
    $('viewText').onclick = () => setView('text');
    $('viewPdf').onclick = () => setView('pdf');
    $('btnFontUp').onclick = () => changeSize(1);
    $('btnFontDown').onclick = () => changeSize(-1);
    $('btnLens').onclick = () => { setSetting('lens', !S.lens); say(S.lens ? 'Lupa ligada' : 'Lupa desligada'); };
    $('btnRuler').onclick = () => { setSetting('ruler', !S.ruler); say(S.ruler ? 'Régua ligada' : 'Régua desligada'); };
    $('btnInvert').onclick = () => { setSetting('invert', !S.invert); say(S.invert ? 'Cores invertidas' : 'Cores normais'); };
    $('btnTheme').onclick = () => {
      const t = THEMES[(THEMES.indexOf(S.theme) + 1) % THEMES.length];
      setSetting('theme', t); say('Tema ' + THEME_NAMES[t]);
    };
    $('btnSettings').onclick = () => toggleSettings();
    $('btnCloseSettings').onclick = () => toggleSettings(false);
    $('btnHelp').onclick = () => $('helpDialog').showModal();
    $('btnReset').onclick = () => {
      if (!confirm('Restaurar todas as configurações para o padrão?')) return;
      const view = S.view;
      S = Object.assign({}, DEFAULTS, { view, voice: S.voice });
      applySettings('zoom'); refreshHighlights();
      say('Configurações restauradas');
    };
    $('btnTestVoice').onclick = () => {
      if (!synth) return;
      pause(true);
      synth.speak(makeUtterance('Olá! Esta é a voz que vai ler os seus documentos.'));
    };
    $('pageInput').addEventListener('change', (e) => goToPage(parseInt(e.target.value, 10) || 1));

    // clique numa palavra = ler a partir dela
    textView.addEventListener('click', (e) => {
      const w = e.target.closest('.w');
      if (!w) return;
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed) return;
      jumpToWord(+w.dataset.i);
    });
    pdfView.addEventListener('click', (e) => {
      const pe = e.target.closest('.pdf-page');
      if (!pe) return;
      const p = doc.pages[+pe.dataset.p];
      if (!p || !p.segs.length) return;
      const r = pe.getBoundingClientRect();
      const x = (e.clientX - r.left) / r.width * p.W, y = (e.clientY - r.top) / r.height * p.H;
      let best = null, bd = Infinity;
      for (const g of p.segs) {
        const q = segRect(p, g);
        const dx = x < q.x ? q.x - x : x > q.x + q.w ? x - q.x - q.w : 0;
        const dy = y < q.y ? q.y - y : y > q.y + q.h ? y - q.y - q.h : 0;
        const d = dx * dx + dy * dy * 4;
        if (d < bd) { bd = d; best = g; }
      }
      if (!best || bd > 900) return;
      const q = segRect(p, best);
      const frac = clamp((x - q.x) / (q.w || 1), 0, 0.999);
      const off = p.base + best.s + Math.floor(frac * (best.e - best.s));
      jumpToWord(wordAtOffset(off));
    });

    // rolagem
    let scrollRaf = 0;
    viewer.addEventListener('scroll', () => {
      requestOverlay(false);
      if (!scrollRaf) scrollRaf = requestAnimationFrame(() => {
        scrollRaf = 0;
        if (doc.pages.length && document.activeElement !== $('pageInput')) $('pageInput').value = currentPageIndex() + 1;
      });
    });
    const userScrolled = () => { R.userScrollAt = Date.now(); };
    viewer.addEventListener('wheel', (e) => {
      if (e.altKey && S.lens) {
        e.preventDefault();
        setSetting('lensZoom', clamp(S.lensZoom + (e.deltaY < 0 ? 0.25 : -0.25), 1.5, 6));
        return;
      }
      userScrolled();
    }, { passive: false });
    viewer.addEventListener('touchmove', userScrolled, { passive: true });
    viewer.addEventListener('mousedown', (e) => { if (e.target === viewer) userScrolled(); });

    window.addEventListener('mousemove', (e) => {
      L.mouse.x = e.clientX; L.mouse.y = e.clientY;
      if (S.lens || S.ruler) requestOverlay(false);
    });
    document.addEventListener('mouseleave', () => { L.mouse.x = L.mouse.y = -1; requestOverlay(false); });
    window.addEventListener('resize', () => requestOverlay(true));

    // arrastar e soltar
    let dragDepth = 0;
    window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; $('dropHint').hidden = false; });
    window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('dropHint').hidden = true; } });
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('drop', (e) => {
      e.preventDefault(); dragDepth = 0; $('dropHint').hidden = true;
      const f = e.dataTransfer && e.dataTransfer.files[0];
      if (f) openFile(f);
    });

    // teclado
    document.addEventListener('keydown', (e) => {
      if ($('helpDialog').open) return;
      const t = e.target;
      const inField = t.closest && t.closest('input, select, textarea');
      if (inField && e.key !== 'Escape') return;
      if (t.closest && t.closest('button') && (e.key === ' ' || e.key === 'Enter')) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const k = e.key;
      const handled = () => e.preventDefault();
      switch (k) {
        case ' ': handled(); togglePlay(); break;
        case 'Escape':
          if (!$('settings').hidden) toggleSettings(false); else stop();
          break;
        case 'ArrowLeft': handled(); moveSentence(-1); break;
        case 'ArrowRight': handled(); moveSentence(1); break;
        case 'PageDown': handled(); goToPage(currentPageIndex() + 2); break;
        case 'PageUp': handled(); goToPage(currentPageIndex()); break;
        case '[': stepSlider('rate', -1); break;
        case ']': stepSlider('rate', 1); break;
        case '+': case '=': handled(); changeSize(1); break;
        case '-': case '_': handled(); changeSize(-1); break;
        case 'F1': case '?': handled(); $('helpDialog').showModal(); break;
        default:
          switch (k.toLowerCase()) {
            case 'm': setView(S.view === 'text' ? 'pdf' : 'text'); break;
            case 'l': $('btnLens').click(); break;
            case 'r': $('btnRuler').click(); break;
            case 'i': $('btnInvert').click(); break;
            case 't': $('btnTheme').click(); break;
            case 's': toggleSettings(); break;
            case 'o': $('fileInput').click(); break;
            default: return;
          }
      }
    });

    window.addEventListener('beforeunload', () => { if (synth) synth.cancel(); if (doc.key && R.cur >= 0) store.set(doc.key, String(R.cur)); });
  }

  // ================================================================== INÍCIO
  addSliderButtons();
  bindSettings();
  bindUi();
  applySettings();
  applyView();
  updatePlayBtn();
  if (synth) {
    loadVoices();
    synth.addEventListener ? synth.addEventListener('voiceschanged', loadVoices) : (synth.onvoiceschanged = loadVoices);
    window.addEventListener('online', () => {
      failedOnline.clear();
      say('Internet conectada: vozes online disponíveis.');
      voiceMaybeChanged();
    });
    window.addEventListener('offline', () => {
      say('Sem internet: usando vozes do computador.');
      voiceMaybeChanged();
    });
  } else refreshVoiceUi();
})();
