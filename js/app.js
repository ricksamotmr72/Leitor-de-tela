/* Leitor de PDF Acessível — roda 100% local (PDF.js + vozes do sistema). */
'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  const viewer = $('viewer'), textView = $('textView'), pdfView = $('pdfView');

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
    zoom: 1.5, view: 'text', skipFurniture: true,
    sync: {}, voice: 'auto', voiceVersion: 2, allVoices: false, rate: 1, pitch: 1, volume: 1, follow: true, hlSentence: true,
    lens: false, lensZoom: 2.5, lensSize: 320, lensShape: 'circle', lensMode: 'mouse',
    ruler: false, rulerHeight: 90, teacher: false,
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
    zoom: 'num', pitch: 'num', volume: 'num', follow: 'check', hlSentence: 'check', allVoices: 'check', skipFurniture: 'check',
    lensZoom: 'num', lensSize: 'num', lensShape: 'select', lensMode: 'select', rulerHeight: 'num', teacher: 'check',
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
    playing: false, cur: -1, sent: -1,
    curEls: [], sentEls: [], restartTimer: 0, userScrollAt: 0, saveTimer: 0,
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
  function showLoading(t) { $('loadingText').textContent = t; loadingStep(-1); $('loading').hidden = false; }
  function hideLoading() { $('loading').hidden = true; }
  /** Barra da tela de carregamento: frac de 0 a 1 (ou -1 para esconder). */
  function loadingStep(frac, t) {
    if (t) $('loadingText').textContent = t;
    const bar = $('loadingBar');
    bar.hidden = frac < 0;
    if (frac >= 0) bar.value = Math.round(frac * 100);
  }
  const nextFrame = () => new Promise((r) => setTimeout(r));

  // Documentos pequenos (provas, atividades) são preparados por inteiro ao abrir: depois disso a
  // leitura e a rolagem não disputam o processador com o desenho das páginas.
  const PREP_TEXT_PAGES = 80;          // páginas do modo Texto montadas de uma vez
  const PREP_PDF_PIXELS = 40e6;        // modo PDF: mantém todas as páginas desenhadas até ~160 MB
  const keepAllPdf = () => doc.pages.reduce((s, p) => s + p.W * p.H, 0) * pdfScale() ** 2 <= PREP_PDF_PIXELS;
  const PREP_VOICE_WAIT = 10000;       // espera máxima pelas primeiras frases da voz neural

  async function prepareDocument(startWord) {
    const pages = doc.pages, n = pages.length;
    // 1) modo Texto: todas as páginas e o recorte das imagens
    if (n <= PREP_TEXT_PAGES) {
      for (let i = 0; i < n; i++) {
        loadingStep(0.1 + 0.3 * i / n, `Preparando as páginas… ${i + 1} de ${n}`);
        renderTextPage(pages[i]);
        if (i % 5 === 4) await nextFrame();
      }
      const crops = [...cropJobs.values()];
      if (crops.length) {
        loadingStep(0.4, 'Preparando as imagens…');
        await Promise.allSettled(crops);
      }
    }
    // 2) modo PDF: desenha todas as páginas, se couberem na memória
    if (keepAllPdf()) {
      for (let i = 0; i < n; i++) {
        loadingStep(0.45 + 0.25 * i / n, `Desenhando o PDF… página ${i + 1} de ${n}`);
        await renderPdfPage(pages[i]);
      }
    }
    // 3) voz neural: carrega o motor e gera as primeiras frases
    const v = Voz.effective();
    if (v && v.piper && doc.words.length) {
      loadingStep(0.75, 'Preparando a voz…');
      const ready = Voz.warm(v).then(() => {
        loadingStep(0.85, 'Preparando a voz… primeiras frases');
        return Voz.prefetch(upcomingChunks(startWord, 2));
      }).catch(() => { /* a leitura escolhe outra voz */ });
      await Promise.race([ready, new Promise((r) => setTimeout(r, PREP_VOICE_WAIT))]);
      Voz.prefetch(upcomingChunks(startWord, 4)); // continua em segundo plano
    }
    loadingStep(1);
  }

  /** Os próximos trechos (como a leitura vai pedi-los) a partir da palavra i. */
  function upcomingChunks(i, count) {
    if (!doc.words.length) return [];
    i = clamp(i, 0, doc.words.length - 1);
    const next = chunkProvider(sentenceOfWord(i), i), out = [];
    for (let c; out.length < count && (c = next());) out.push(c);
    return out;
  }

  /** Parado num ponto (pausa, clique, troca de voz/velocidade): adianta o áudio de lá. */
  let prefetchTimer = 0;
  function prefetchFrom(i) {
    clearTimeout(prefetchTimer);
    prefetchTimer = setTimeout(() => { if (!R.playing && doc.words.length) Voz.prefetch(upcomingChunks(i, 3)); }, 400);
  }

  // ================================================================== ABRIR PDF
  async function openFile(file) {
    if (!file) return;
    if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') { say('O arquivo escolhido não é um PDF.'); return; }
    stop(true);
    showLoading('Abrindo ' + file.name + '…');
    try {
      const data = new Uint8Array(await file.arrayBuffer());
      const bytes = data.slice(); // cópia intacta: usada para salvar o PDF com descrições de imagens
      if (doc.pdf) { try { await doc.pdf.destroy(); } catch { /* ignora */ } }
      const task = pdfjsLib.getDocument({ data, isEvalSupported: false });
      task.onPassword = (cb, reason) => {
        const pw = prompt(reason === 2 ? 'Senha incorreta. Digite novamente:' : 'Este PDF está protegido. Digite a senha:');
        if (pw === null) task.destroy(); else cb(pw);
      };
      const pdf = await task.promise;
      Object.assign(doc, {
        pdf, bytes, name: file.name, key: 'pos:' + file.name + ':' + file.size, text: '', pages: [], words: [], sentences: [], images: [],
      });

      // 1º passo: linhas e imagens de cada página (guardadas para poder refazer o texto sem reabrir o PDF)
      const raw = [];
      const scanImgs = pdf.numPages <= MAX_IMAGE_PAGES;
      for (let n = 1; n <= pdf.numPages; n++) {
        loadingStep(0.1 * (n - 1) / pdf.numPages, `Lendo texto… página ${n} de ${pdf.numPages}`);
        const page = await pdf.getPage(n);
        const vp = page.getViewport({ scale: 1 });
        const tc = await page.getTextContent();
        const imgs = scanImgs ? await scanImages(page) : [];
        raw.push({ lines: extractLines(tc.items), W: vp.width, H: vp.height, vt: vp.transform, imgs });
        page.cleanup();
        if (n % 4 === 0) await new Promise((r) => setTimeout(r));
      }
      doc.raw = raw;
      await collectImages(raw);
      rebuildText();
      buildViews();
      R.cur = -1; R.sent = -1;

      $('pageTotal').textContent = '/ ' + pdf.numPages;
      $('pageInput').max = pdf.numPages;
      document.title = file.name + ' — Leitor Acessível';
      $('docName').textContent = file.name; $('docName').title = file.name;

      let msg = `Documento aberto: ${file.name}, ${pdf.numPages} página${pdf.numPages > 1 ? 's' : ''}.`;
      const emptyPages = doc.pages.filter((p) => p.firstWord === p.lastWord).length;
      if (!doc.words.length) {
        msg += ' Este PDF não tem texto selecionável (parece ser imagem digitalizada), por isso não pode ser narrado. Use o modo PDF e a lupa para visualizá-lo.';
        setView('pdf');
      } else if (emptyPages) {
        msg += ` ${emptyPages} página(s) sem texto (imagem).`;
      }
      if (doc.images.length) {
        const n = doc.images.length, sem = doc.images.filter((im) => !imageDesc(im)).length;
        msg += ` ${n} ${n > 1 ? 'imagens' : 'imagem'}` + (sem === n ? ' sem descrição.' : sem ? `, ${sem} sem descrição.` : ', todas com descrição.') +
          ' Clique numa imagem para ouvir a descrição.';
      }
      updateImageUi();
      const saved = loadPosition();
      await prepareDocument(saved > 0 ? saved : 0);
      if (saved > 0) {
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

  // ---------- Extração: itens do PDF.js → linhas → texto
  /** Limpa caracteres típicos de PDF sem mudar o sentido: ligaduras (ﬁ, ﬂ), nulos, hífen invisível. */
  function cleanPdfString(s) {
    return s.replace(/\u0000/g, '')
      .replace(/[ﬀ-ﬆ]/g, (c) => c.normalize('NFKC'))
      .replace(/­$/, '-').replace(/[­​-‍﻿]/g, '')
      .replace(/ /g, ' ');
  }

  /** Agrupa os itens de texto em linhas (mesma altura na página). */
  function extractLines(items) {
    const lines = [];
    let cur = null, eol = false;
    for (const it of items) {
      if (typeof it.str !== 'string') continue;
      const str = cleanPdfString(it.str);
      if (!str) { if (it.hasEOL) eol = true; continue; }
      const tr = it.transform;
      const x = tr[4], y = tr[5];
      const h = Math.hypot(tr[2], tr[3]) || it.height || 10;
      // tolerância pela maior fonte: números sobrescritos (notas) ficam na mesma linha
      const sameLine = cur && !eol && Math.abs(cur.y - y) < Math.max(h, cur.h) * 0.5;
      if (!sameLine) { cur = { y, h, x0: x, x1: x + it.width, parts: [], text: '' }; lines.push(cur); }
      cur.parts.push({ str, tr, x, w: it.width, h });
      cur.x0 = Math.min(cur.x0, x); cur.x1 = Math.max(cur.x1, x + it.width); cur.h = Math.max(cur.h, h);
      cur.text += (cur.text && !/\s$/.test(cur.text) && !/^\s/.test(str) ? ' ' : '') + str;
      eol = !!it.hasEOL;
    }
    return lines;
  }

  /** 2º passo: marca cabeçalhos, rodapés e números de página (repetidos nas margens) para não serem lidos. */
  function markFurniture(raw) {
    const norm = (s) => s.trim().toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, ' ');
    const inMargin = (l, H) => (l.y > H * 0.91 ? 't' : l.y < H * 0.09 ? 'b' : '');
    const counts = new Map();
    for (const r of raw) {
      const seen = new Set();
      for (const l of r.lines) {
        const m = inMargin(l, r.H);
        if (!m || l.text.length > 120) continue;
        const key = m + '|' + norm(l.text);
        if (!seen.has(key)) { seen.add(key); counts.set(key, (counts.get(key) || 0) + 1); }
      }
    }
    const minRepeat = Math.max(2, Math.ceil(raw.length * 0.4));
    for (const r of raw) {
      for (const l of r.lines) {
        l.skip = false;
        if (!S.skipFurniture) continue;
        const t = l.text.trim();
        // grade de correção do professor ("A 0 0,05 0,1 0,2") e códigos internos ("Assgeo2026nov24aut")
        if (/^[A-E](\s+\d+(?:[,.]\d+)?){3,}$/.test(t) || /^(?=[\p{L}\d]*\d)(?=[\p{L}\d]*\p{L})[\p{L}\d]{12,}$/u.test(t)) { l.skip = true; continue; }
        const m = inMargin(l, r.H);
        if (!m || l.text.length > 120) continue;
        const n = norm(l.text);
        const pageNumber = /^[-–—]?\s*(p[aá]g(ina)?\.?\s*)?#(\s*(de|of|\/)\s*#)?\s*[-–—]?$/.test(n);
        l.skip = pageNumber || (raw.length >= 3 && counts.get(m + '|' + n) >= minRepeat);
      }
    }
  }

  /**
   * 3º passo: monta o texto da página a partir das linhas, guardando onde cada item começa (segs),
   * para que a marcação no modo PDF saiba a posição de cada palavra.
   */
  function buildPageText(r, pageImages) {
    const lines = r.lines;
    // linhas de resposta (só "____") viram um único aviso: "(espaço para resposta: 4 linhas)"
    const keep = [];
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].skip) continue;
      if (!isAnswerLine(lines[i])) { keep.push(lines[i]); continue; }
      const run = [];
      let j = i;
      for (; j < lines.length && (lines[j].skip || isAnswerLine(lines[j])); j++) if (!lines[j].skip) run.push(lines[j]);
      i = j - 1;
      const last = run[run.length - 1];
      const box = { x0: Math.min(...run.map((l) => l.x0)), x1: Math.max(...run.map((l) => l.x1)), y0: last.y - last.h * 0.3, y1: run[0].y + run[0].h };
      const str = ANSWER_TEXT + (run.length > 1 ? `: ${run.length} linhas)` : ')');
      keep.push(pseudoLine(str, box, 'answer'));
    }
    // largura típica de uma linha "cheia" (para reconhecer títulos e fim de parágrafo)
    const widths = keep.filter((l) => !l.kind && l.text.length > 25).map((l) => l.x1 - l.x0).sort((a, b) => a - b);
    const typical = widths.length >= 3 ? widths[Math.floor(widths.length * 0.75)] : 0;
    const breaks = keep.map((l, i) => (i ? lineBreak(keep[i - 1], l, typical) : ''));
    // imagens entram na ordem de leitura antes da primeira linha abaixo do topo da imagem,
    // sem partir um parágrafo ao meio
    const seq = keep.map((l, i) => ({ line: l, br: breaks[i] }));
    const imgs = pageImages.slice().sort((a, b) => b.y1 - a.y1);
    for (const im of imgs) {
      let at = seq.findIndex((q) => !q.img && q.line.y + q.line.h * 0.7 < im.y1 - 1);
      if (at < 0) at = seq.length;
      while (at > 0 && at < seq.length && seq[at].br === '\n') at++;
      seq.splice(at, 0, { line: pseudoLine(IMG_MARK + im.id, im, 'img'), br: '\n\n', img: true });
      if (at + 1 < seq.length) seq[at + 1].br = '\n\n';
    }
    let t = '';
    const segs = [];
    seq.forEach((q, k) => {
      if (k) t += q.br || '\n\n';
      let prev = null, cell = false;
      for (const part of q.line.parts) {
        if (isWideBlank(part)) { cell = !!prev; continue; }             // Word preenche colunas com um "espaço" largo
        if (prev && (cell || isCellGap(prev, part))) t = t.trimEnd() + ' ' + CELL_SEP + ' '; // colunas de tabela
        else if (prev && !/\s$/.test(t) && !/^\s/.test(part.str) && part.x - (prev.x + prev.w) > part.h * 0.15) t += ' ';
        cell = false;
        const s = t.length;
        t += part.str;
        segs.push({ s, e: t.length, tr: part.tr, w: part.w, h: part.h });
        prev = part;
      }
    });
    return { text: t, segs, skipped: lines.length - keep.length };
  }

  const ANSWER_TEXT = '(espaço para resposta';
  const CELL_SEP = '│';
  const IMG_MARK = ''; // caractere invisível de uso privado: "palavra" que representa uma imagem
  const isAnswerLine = (l) => /_{6,}/.test(l.text) && /^[\s_.…\-–]+$/.test(l.text);
  const isCellGap = (a, b) => b.x - (a.x + a.w) > Math.max(a.h, b.h, 6) * 2.2;
  const isWideBlank = (p) => !p.str.trim() && p.w > Math.max(p.h, 6); // espaço normal ≈ 0,25 em
  const hasCells = (l) => !l.kind && l.parts.some((p, i) => (isWideBlank(p) && i && i < l.parts.length - 1) || (i && isCellGap(l.parts[i - 1], p)));

  /** Linha "falsa" (aviso de resposta ou imagem) cujo retângulo no modo PDF cobre a área indicada (box em pontos do PDF). */
  function pseudoLine(str, box, kind) {
    const h = Math.max(4, box.y1 - box.y0), a = h / 1.2;
    // segRect() desenha de (base - 0,92·a) até (base + 0,28·a): base escolhida para cobrir y0..y1
    const tr = [a, 0, 0, a, box.x0, box.y1 - 0.92 * a];
    return { kind, y: box.y1, h, x0: box.x0, x1: box.x1, text: str, parts: [{ str, tr, x: box.x0, w: box.x1 - box.x0, h: a }] };
  }

  /** Quebra entre duas linhas: '\n' (mesma frase/parágrafo) ou '\n\n' (novo parágrafo, título, item de lista). */
  function lineBreak(a, b, typical) {
    if (a.kind || b.kind) return '\n\n';
    const dy = a.y - b.y; // > 0 = desceu
    const h = Math.max(a.h, b.h);
    if (dy > h * 1.9 || dy < -a.h * 0.5 || (b.x0 < a.x0 - 2 * h && dy > 1.5 * h)) return '\n\n';
    if (hasCells(a) || hasCells(b)) return '\n\n';                            // linhas de tabela
    const at = a.text.trim(), bt = b.text.trim();
    if (/^([•▪●■◦▶►]|[*–—-]\s|\d{1,2}[.)]\s|\(?[A-Ea-e]\)\s)/.test(bt)) return '\n\n'; // item de lista, alternativa (A)
    if (/^Quest[aã]o\s+\d+/i.test(bt)) return '\n\n';                          // "Questão 3:"
    if (typical && a.x1 - a.x0 < typical * 0.7 &&                            // linha curta: título ou fim de parágrafo
        /^[\p{Lu}\d"“(]/u.test(bt) && !/[,;:\-–]$/.test(at) &&
        !/\s(d[oae]s?|em|n[oa]s?|e|ou|a|o|as|os|à|ao|aos|que|com|para|por|pel[oa]s?|um|uma|se|entre|sobre)$/i.test(at)) return '\n\n';
    return '\n';
  }

  /** Refaz texto, palavras e frases a partir das linhas guardadas (ao abrir ou ao mudar a opção de cabeçalhos). */
  function rebuildText() {
    markFurniture(doc.raw);
    let text = '';
    doc.pages = doc.raw.map((r, idx) => {
      const built = buildPageText(r, doc.images.filter((im) => im.p === idx));
      const p = {
        idx, num: idx + 1, base: text.length, len: built.text.length, segs: built.segs, skipped: built.skipped,
        W: r.W, H: r.H, vt: r.vt, firstWord: 0, lastWord: 0,
      };
      text += built.text + '\n\n';
      return p;
    });
    doc.text = text;
    indexWords();
    indexSentences();
    for (const im of doc.images) im.word = -1;
    doc.words.forEach((w, i) => { const im = imageOfWord(i); if (im) im.word = i; });
  }

  // ---------- Imagens: posição na página, texto alternativo e descrições
  const MAX_IMAGE_PAGES = 150; // acima disso não procura imagens (deixaria a abertura lenta)

  /** Imagens desenhadas na página: retângulo em pontos do PDF e o MCID (liga a imagem à estrutura do PDF). */
  async function scanImages(page) {
    let ops;
    try { ops = await page.getOperatorList(); } catch { return []; }
    const O = pdfjsLib.OPS, U = pdfjsLib.Util, ID = [1, 0, 0, 1, 0, 0];
    const out = [], stack = [], mc = [];
    let ctm = ID;
    for (let i = 0; i < ops.fnArray.length; i++) {
      const fn = ops.fnArray[i], a = ops.argsArray[i];
      if (fn === O.save) stack.push(ctm);
      else if (fn === O.restore) ctm = stack.pop() || ID;
      else if (fn === O.transform) ctm = U.transform(ctm, a);
      else if (fn === O.paintFormXObjectBegin) { stack.push(ctm); if (a && a[0]) ctm = U.transform(ctm, a[0]); }
      else if (fn === O.paintFormXObjectEnd) ctm = stack.pop() || ID;
      else if (fn === O.beginMarkedContentProps) mc.push(typeof a[1] === 'number' ? a[1] : null);
      else if (fn === O.beginMarkedContent) mc.push(null);
      else if (fn === O.endMarkedContent) mc.pop();
      else if (fn === O.paintImageXObject || fn === O.paintInlineImageXObject || fn === O.paintImageMaskXObject) {
        const xs = [ctm[4], ctm[0] + ctm[4], ctm[2] + ctm[4], ctm[0] + ctm[2] + ctm[4]];
        const ys = [ctm[5], ctm[1] + ctm[5], ctm[3] + ctm[5], ctm[1] + ctm[3] + ctm[5]];
        let mcid = null;
        for (let k = mc.length - 1; k >= 0; k--) if (mc[k] !== null) { mcid = mc[k]; break; }
        out.push({ x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys), mcid });
      }
    }
    // texto alternativo gravado no PDF (estrutura de acessibilidade: Word "Texto Alt", Acrobat etc.)
    if (out.some((im) => im.mcid !== null)) {
      const tree = await page.getStructTree().catch(() => null);
      const altBy = new Map();
      const walk = (nd, alt) => {
        if (!nd) return;
        const a = (nd.alt && nd.alt.trim()) || alt;
        if (nd.type === 'content' && nd.id) { const m = /_mc(\d+)$/.exec(nd.id); if (m && a) altBy.set(+m[1], a); }
        for (const c of nd.children || []) walk(c, a);
      };
      walk(tree, '');
      for (const im of out) if (im.mcid !== null && altBy.has(im.mcid)) im.alt = altBy.get(im.mcid);
    }
    return out;
  }

  /** Junta as imagens do documento, descartando fundo de página, logotipos repetidos e enfeites pequenos. */
  async function collectImages(raw) {
    const key = (im) => [im.x0, im.y0, im.x1 - im.x0, im.y1 - im.y0].map(Math.round).join(',');
    const pagesWith = new Map();
    raw.forEach((r) => new Set(r.imgs.map(key)).forEach((k) => pagesWith.set(k, (pagesWith.get(k) || 0) + 1)));
    const repeated = (k) => raw.length >= 2 && pagesWith.get(k) >= Math.max(2, Math.ceil(raw.length * 0.3));
    let saved = {};
    try {
      const meta = await doc.pdf.getMetadata();
      const c = meta && meta.info && meta.info.Custom && meta.info.Custom[DESC_KEY];
      if (c) saved = JSON.parse(c) || {};
    } catch { /* sem descrições gravadas */ }
    let drafts = {};
    try { drafts = JSON.parse(store.get('desc:' + doc.key) || '{}') || {}; } catch { /* ignora */ }
    doc.images = [];
    raw.forEach((r, p) => {
      for (const im of r.imgs) {
        const w = im.x1 - im.x0, h = im.y1 - im.y0;
        if (w < 24 || h < 24 || w * h > r.W * r.H * 0.8 || repeated(key(im))) continue;
        const k = (p + 1) + ':' + key(im);
        if (doc.images.some((o) => o.key === k)) continue; // mesma imagem desenhada duas vezes
        doc.images.push({ ...im, id: doc.images.length, p, key: k, alt: im.alt || '', desc: drafts[k] ?? saved[k] ?? '', word: -1 });
      }
    });
  }

  const DESC_KEY = 'LeitorDescricoes'; // chave no dicionário de informações do PDF
  const imageDesc = (im) => (im.desc || im.alt || '').trim();
  function imageOfWord(i) {
    if (i < 0 || !doc.words[i]) return null;
    const t = wordText(i);
    return t.charCodeAt(0) === 0xE000 ? doc.images[+t.slice(1)] || null : null;
  }
  const imageSpeech = (im) => (imageDesc(im) ? 'Imagem: ' + imageDesc(im).replace(/\s+/g, ' ') : 'Imagem sem descrição.');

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
        const pageBreak = W[i + 1].p !== W[i].p;
        if (pageBreak) {
          // frase que continua na próxima página não é cortada
          end = !(/^\p{Ll}/u.test(nt) || /[,;:\-–]$/.test(t));
        } else if (gap.includes('\n\n')) end = true;
        else if (/[.!?…]+["'”’»)\]]*$/.test(t)) {
          const core = t.replace(/["'”’»)\]]+$/, '').replace(/^[("'“‘«[]+/, '');
          const strong = /[!?…]$/.test(core);
          const listNum = i === w0 && /^\d{1,3}[.)]$/.test(core);       // "1." no início de item de lista
          const abbr = !strong && (/^\p{Lu}\.$/u.test(core) || ABBR.has(core.slice(0, -1).toLowerCase()));
          end = strong || (!abbr && !listNum && !/^\p{Ll}/u.test(nt));
        } else if (i - w0 >= 30 && /[,;:]$/.test(t)) end = true;
        else if (i - w0 >= 60) end = true;
      }
      if (end) { out.push({ w0, w1: i }); w0 = i + 1; }
    }
    doc.sentences = out;
  }

  /** Palavra hifenizada no fim da linha ("pala-" + "vra"), inclusive de uma página para a outra. */
  function hyphenJoin(i) {
    const W = doc.words;
    if (i + 1 >= W.length) return false;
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
      if (e.isIntersecting) renderPdfPage(p); else if (!keepAllPdf()) releasePdfPage(p); // documento pequeno: as páginas ficam prontas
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
      for (const im of doc.images) {
        if (im.p !== p.idx || im.word < 0) continue;
        const r = pdfjsLib.Util.normalizeRect([
          ...pdfjsLib.Util.applyTransform([im.x0, im.y0], p.vt), ...pdfjsLib.Util.applyTransform([im.x1, im.y1], p.vt)]);
        const hit = document.createElement('button');
        hit.type = 'button'; hit.className = 'img-hit'; hit.dataset.img = im.id;
        hit.style.left = r[0] / p.W * 100 + '%'; hit.style.top = r[1] / p.H * 100 + '%';
        hit.style.width = (r[2] - r[0]) / p.W * 100 + '%'; hit.style.height = (r[3] - r[1]) / p.H * 100 + '%';
        hit.innerHTML = '<span class="img-badge" aria-hidden="true"></span>';
        fillHit(hit, im);
        pe.appendChild(hit);
      }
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
        if (gap.includes('\n\n')) {
          if (!para.firstChild) para.remove();
          para = document.createElement('p'); el.appendChild(para);
        } else if (!hyphenJoin(i - 1)) para.appendChild(document.createTextNode(' '));
      }
      const wt = doc.text.slice(W[i].s, W[i].e);
      const im = imageOfWord(i);
      if (im) { // imagem: bloco clicável com o recorte da página
        const fig = makeFigure(im, i);
        para.replaceWith(fig); para = fig;
        p.wordEls[i - p.firstWord] = fig;
        continue;
      }
      const sp = document.createElement('span');
      sp.className = 'w'; sp.dataset.i = i;
      if (wt === CELL_SEP) sp.classList.add('cell-sep');
      if (!para.firstChild && wt === ANSWER_TEXT.split(' ')[0]) para.className = 'answer-space';
      // "membra-" + "na" aparece como "membrana" (o hífen de fim de linha some)
      sp.textContent = i + 1 < p.lastWord && hyphenJoin(i) ? wt.slice(0, -1) : wt;
      para.appendChild(sp);
      p.wordEls[i - p.firstWord] = sp;
    }
    if (!para.firstChild) para.remove();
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

  /** Bloco de imagem do modo texto: recorte da página + legenda com a descrição. */
  function makeFigure(im, i) {
    const fig = document.createElement('figure');
    fig.className = 'w img-block'; fig.dataset.i = i; fig.dataset.img = im.id;
    fig.tabIndex = 0; fig.setAttribute('role', 'button');
    const cv = document.createElement('canvas');
    cv.className = 'img-crop';
    cv.style.width = Math.round((im.x1 - im.x0) * 1.4) + 'px';
    const cap = document.createElement('figcaption');
    fig.append(cv, cap);
    fillFigure(fig, im);
    drawCrop(im, cv);
    return fig;
  }

  function fillFigure(fig, im) {
    const d = imageDesc(im);
    const cap = fig.querySelector('figcaption');
    cap.textContent = '';
    const b = document.createElement('strong');
    b.textContent = S.teacher ? '✏️ Imagem — clique para ' + (d ? 'editar a descrição' : 'escrever a descrição') : '🔊 Imagem';
    cap.appendChild(b);
    const t = document.createElement('span');
    t.className = d ? 'img-desc' : 'img-desc none';
    t.textContent = d || 'Esta imagem ainda não tem descrição.';
    cap.appendChild(t);
    fig.setAttribute('aria-label', (d ? 'Imagem: ' + d : 'Imagem sem descrição') + (S.teacher ? '. Clique para editar a descrição.' : '. Clique para ouvir.'));
  }

  /** Recorta a imagem de uma renderização da página (feita uma vez por página e descartada depois). */
  const cropJobs = new Map();
  function drawCrop(im, cv) {
    const SC = 2;
    let job = cropJobs.get(im.p);
    if (!job) {
      const pdf = doc.pdf;
      job = (async () => {
        const page = await pdf.getPage(im.p + 1);
        const vp = page.getViewport({ scale: SC });
        const c = document.createElement('canvas');
        c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
        await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
        setTimeout(() => cropJobs.delete(im.p), 3000);
        return { c, vp };
      })();
      cropJobs.set(im.p, job);
    }
    job.then(({ c, vp }) => {
      const r = vp.convertToViewportRectangle([im.x0, im.y0, im.x1, im.y1]);
      const x = Math.min(r[0], r[2]), y = Math.min(r[1], r[3]);
      const w = Math.max(1, Math.abs(r[2] - r[0])), h = Math.max(1, Math.abs(r[3] - r[1]));
      cv.width = Math.round(w); cv.height = Math.round(h);
      cv.getContext('2d').drawImage(c, x, y, w, h, 0, 0, cv.width, cv.height);
    }).catch((e) => console.warn('Falha ao recortar imagem', e));
  }

  function fillHit(hit, im) {
    const d = imageDesc(im);
    hit.querySelector('.img-badge').textContent = S.teacher ? '✏️' : d ? '🔊' : '🖼';
    hit.title = S.teacher ? 'Escrever/editar a descrição da imagem' : d ? 'Ouvir a descrição: ' + d : 'Imagem sem descrição';
    hit.setAttribute('aria-label', (d ? 'Imagem: ' + d : 'Imagem sem descrição') + (S.teacher ? '. Editar descrição.' : '. Ouvir.'));
  }

  /** Atualiza legendas, botões e o painel depois de mudar descrições ou o modo professor. */
  function updateImageUi() {
    for (const fig of textView.querySelectorAll('.img-block')) fillFigure(fig, doc.images[+fig.dataset.img]);
    for (const hit of pdfView.querySelectorAll('.img-hit')) fillHit(hit, doc.images[+hit.dataset.img]);
    const n = (doc.images || []).length;
    const com = n ? doc.images.filter(imageDesc).length : 0;
    $('imgInfo').textContent = !doc.pdf ? 'Nenhum documento aberto.'
      : !n ? 'Este documento não tem imagens.'
        : `${n} ${n > 1 ? 'imagens' : 'imagem'}, ${com} com descrição.`;
    $('btnSaveDesc').disabled = !doc.images || !doc.images.some((im) => im.desc);
  }

  /** Clique numa imagem: lê a descrição (ou, no modo professor, abre o editor). */
  function openImage(id) {
    const im = doc.images[id];
    if (!im || im.word < 0) return;
    if (S.teacher) { editImage(im); return; }
    if (R.playing) speakFromWord(im.word);  // lendo: continua a leitura a partir da imagem
    else speakFromWord(im.word, true);      // parado: lê só a descrição
    if (!imageDesc(im)) say('Esta imagem não tem descrição. Peça ao professor para incluir uma.');
  }

  // ---------- Modo professor: escrever descrições e gravá-las no próprio PDF
  let editing = null;
  function editImage(im) {
    pause(true);
    editing = im;
    const dlg = $('imgDialog');
    $('imgDlgText').value = imageDesc(im);
    $('imgDlgAlt').hidden = !im.alt;
    $('imgDlgAlt').textContent = im.alt ? 'Texto alternativo que já veio no PDF: "' + im.alt + '"' : '';
    drawCrop(im, $('imgDlgCanvas'));
    dlg.showModal();
    $('imgDlgText').focus();
  }

  function saveDescription() {
    const im = editing;
    if (!im) return;
    im.desc = $('imgDlgText').value.trim();
    const drafts = {};
    for (const o of doc.images) if (o.desc) drafts[o.key] = o.desc;
    store.set('desc:' + doc.key, JSON.stringify(drafts));
    $('imgDialog').close();
    editing = null;
    updateImageUi();
    say('Descrição guardada neste computador. Para valer em outros computadores, use "Salvar PDF com as descrições" nos Ajustes.');
  }

  function loadScript(src) {
    return new Promise((ok, fail) => {
      const s = document.createElement('script');
      s.src = src; s.onload = ok; s.onerror = () => fail(new Error('Não foi possível carregar ' + src));
      document.head.appendChild(s);
    });
  }

  /** Gera uma cópia do PDF com as descrições: como texto alternativo (lido por qualquer leitor de tela) e numa chave própria. */
  async function buildPdfWithDescriptions() {
    if (!window.PDFLib) await loadScript('lib/pdf-lib.min.js');
    const { PDFDocument, PDFName, PDFHexString, PDFDict, PDFArray, PDFNumber } = window.PDFLib;
    const pdf = await PDFDocument.load(doc.bytes, { updateMetadata: false, ignoreEncryption: true });
    const map = {};
    for (const im of doc.images) if (imageDesc(im)) map[im.key] = imageDesc(im);
    pdf.getInfoDict().set(PDFName.of(DESC_KEY), PDFHexString.fromText(JSON.stringify(map)));

    // texto alternativo na estrutura do PDF (ParentTree: página + MCID → elemento da estrutura)
    let alts = 0;
    try {
      const root = pdf.catalog.lookupMaybe(PDFName.of('StructTreeRoot'), PDFDict);
      const tree = root && root.lookupMaybe(PDFName.of('ParentTree'), PDFDict);
      const numGet = (node, key) => {
        const nums = node.lookupMaybe(PDFName.of('Nums'), PDFArray);
        if (nums) for (let i = 0; i + 1 < nums.size(); i += 2) if (nums.lookup(i, PDFNumber).asNumber() === key) return nums.lookup(i + 1);
        const kids = node.lookupMaybe(PDFName.of('Kids'), PDFArray);
        if (kids) {
          for (let i = 0; i < kids.size(); i++) {
            const kid = kids.lookup(i, PDFDict), lim = kid.lookupMaybe(PDFName.of('Limits'), PDFArray);
            if (lim && (key < lim.lookup(0, PDFNumber).asNumber() || key > lim.lookup(1, PDFNumber).asNumber())) continue;
            const v = numGet(kid, key);
            if (v) return v;
          }
        }
        return null;
      };
      const pages = pdf.getPages();
      for (const im of doc.images) {
        const d = imageDesc(im);
        if (!tree || !d || im.mcid === null) continue;
        const sp = pages[im.p].node.lookupMaybe(PDFName.of('StructParents'), PDFNumber);
        const arr = sp && numGet(tree, sp.asNumber());
        const el = arr instanceof PDFArray && im.mcid < arr.size() ? arr.lookup(im.mcid) : null;
        if (el instanceof PDFDict) { el.set(PDFName.of('Alt'), PDFHexString.fromText(d)); alts++; }
      }
    } catch (e) { console.warn('Não foi possível gravar o texto alternativo na estrutura do PDF', e); }
    return { bytes: await pdf.save(), alts, total: Object.keys(map).length };
  }

  async function savePdfWithDescriptions() {
    if (!doc.pdf) return;
    showLoading('Gerando o PDF com as descrições…');
    try {
      const { bytes, total } = await buildPdfWithDescriptions();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
      a.download = doc.name.replace(/\.pdf$/i, '') + ' (com descrições).pdf';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      say(`PDF salvo com ${total} descrição(ões) de imagem: "${a.download}" (pasta Downloads). Entregue este arquivo aos estudantes.`);
    } catch (e) {
      console.error(e);
      say('Não foi possível gerar o PDF: ' + (e && e.message ? e.message : e));
    } finally { hideLoading(); }
  }

  function wordEl(i) {
    const p = doc.pages[doc.words[i].p];
    renderTextPage(p);
    return p.wordEls[i - p.firstWord];
  }

  // ---------- modo PDF
  /** Escala de desenho do modo PDF (com resolução extra para a lupa). */
  const pdfScale = () => S.zoom * Math.min(window.devicePixelRatio || 1, 2) * 1.5;

  async function renderPdfPage(p) {
    if (p.rendered || p.rendering || !doc.pdf) return;
    p.rendering = true;
    const token = ++p.token;
    const pdf = doc.pdf;
    try {
      const page = await pdf.getPage(p.num);
      let scale = pdfScale();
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
    R.saveTimer = setTimeout(savePosition, 1500);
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

  // ================================================================== CAMADA DE VOZ (síntese)
  /**
   * Motor de síntese isolado do documento. Escolhe a voz, fala uma fila de trechos
   * e avisa qual palavra está sendo falada. Não sabe nada sobre páginas ou PDF:
   * recebe trechos { text, starts[], words[] } de uma função "próximo trecho".
   */
  function createVoiceEngine(getPrefs) {
    const tts = window.speechSynthesis;
    let voices = [];
    const failed = new Set();   // vozes online que falharam nesta sessão (sem conexão)
    const speedCal = {};        // caracteres por segundo aprendidos (voz@velocidade)
    let session = 0;            // invalida eventos de falas canceladas
    let timers = [];
    let keep = [];              // referências às falas (o Chrome descarta objetos soltos)
    let current = null;         // voz da leitura em andamento
    let neural = [];            // vozes neurais offline (Piper) encontradas na pasta "vozes"
    let audioCtx = null, sources = []; // trechos de áudio já agendados (voz neural)

    const isPtBR = (v) => /^pt[-_]BR/i.test(v.lang);
    const isOnlineVoice = (v) => !v.localService;
    const isOnline = () => navigator.onLine !== false;
    // qualidade: "Natural" online (Edge) > neural offline (Piper) > outras online > vozes do computador
    const quality = (v) => (v.piper ? 2.5 : /natural|neural/i.test(v.name) ? 3 : isOnlineVoice(v) ? 2 : 1);
    const shortName = (v) => v.name.replace(/^Microsoft\s+/i, '').replace(/\s*-\s*(Portuguese|Português).*$/i, '').trim();
    const usable = (v) => (v.piper ? !failed.has(v.voiceURI) : !isOnlineVoice(v) || (isOnline() && !failed.has(v.voiceURI)));

    function load() {
      voices = neural.concat(tts ? tts.getVoices().slice() : []);
      voices.sort((a, b) => quality(b) - quality(a) || a.name.localeCompare(b.name));
    }

    /** Procura as vozes neurais offline (só funciona aberto pelo servidor local). */
    async function loadNeural() {
      if (!window.PiperTTS || !PiperTTS.supported()) return false;
      const found = [];
      for (const n of NEURAL_VOICES) {
        if (await PiperTTS.available(n.file)) {
          found.push({ name: n.name, lang: n.lang, localService: true, default: false, voiceURI: 'piper:' + n.file, piper: true, file: n.file });
        }
      }
      neural = found;
      load();
      return found.length > 0;
    }

    /** Deixa a voz neural carregada antes do primeiro "Ler" (leva alguns segundos). */
    function warm(v) {
      if (!v || !v.piper) return Promise.resolve();
      return PiperTTS.init(v.file).catch((e) => { console.warn('Voz neural indisponível:', e); failed.add(v.voiceURI); throw e; });
    }

    /** Vozes oferecidas: português do Brasil (ou português, ou todas, se não houver). */
    function visible() {
      if (getPrefs().allVoices) return voices;
      let list = voices.filter(isPtBR);
      if (!list.length) list = voices.filter((v) => /^pt/i.test(v.lang));
      return list.length ? list : voices;
    }

    function best() {
      const cand = visible().filter(usable);
      const pt = cand.filter(isPtBR);
      return (pt.length ? pt : cand).slice().sort((a, b) => quality(b) - quality(a))[0] || null;
    }

    /** Voz que será usada de fato (troca para uma voz do computador se a online não estiver disponível). */
    function effective() {
      const pref = getPrefs().voice;
      if (pref !== 'auto') {
        const v = voices.find((x) => x.voiceURI === pref);
        if (v && usable(v)) return v;
      }
      return best();
    }

    function syncFor(v) {
      const x = (getPrefs().sync || {})[v ? v.voiceURI : 'default'];
      return typeof x === 'number' ? x : SYNC_DEFAULT;
    }

    function makeUtterance(text, voice) {
      const p = getPrefs();
      const u = new SpeechSynthesisUtterance(text);
      if (voice) { u.voice = voice; u.lang = voice.lang; } else u.lang = 'pt-BR';
      u.rate = p.rate; u.pitch = p.pitch; u.volume = p.volume;
      keep.push(u); if (keep.length > 8) keep.shift();
      return u;
    }

    function cancel() {
      session++;
      timers.forEach(clearTimeout); timers = [];
      current = null;
      if (tts) tts.cancel();
      for (const s of sources) { try { s.stop(); } catch { /* já parou */ } }
      sources = [];
    }

    // ---------- voz neural offline (Piper): gera o áudio de cada frase e toca pelo Web Audio
    /**
     * Momento (s) em que cada palavra do trecho começa. O Piper não informa isso; como a duração
     * exata do áudio é conhecida, distribui o tempo pelas letras de cada palavra (+ pausas de pontuação).
     */
    function wordTimes(chunk, pcm, sr) {
      const thr = 0.015;
      let a = 0, b = pcm.length - 1;
      while (a < b && Math.abs(pcm[a]) < thr) a++;          // silêncio no início
      while (b > a && Math.abs(pcm[b]) < thr) b--;          // silêncio no fim
      const s0 = a / sr, s1 = Math.max(s0 + 0.1, b / sr);
      const n = chunk.starts.length, w = [];
      let total = 0;
      for (let k = 0; k < n; k++) {
        const seg = chunk.text.slice(chunk.starts[k], k + 1 < n ? chunk.starts[k + 1] : chunk.text.length);
        const letters = (seg.match(/[\p{L}\p{N}]/gu) || []).length;
        const pause = k < n - 1 ? (/[.!?…]\s*$/.test(seg) ? 5 : /[,;:]\s*$/.test(seg) ? 3 : 0) : 0;
        w.push(letters + 1.5 + pause);
        total += letters + 1.5 + pause;
      }
      const times = [];
      let acc = 0;
      for (let k = 0; k < n; k++) { times.push(s0 + (s1 - s0) * acc / total); acc += w[k]; }
      return times;
    }

    // Áudios já gerados ficam guardados (voz|velocidade|texto): voltar uma frase, clicar numa
    // palavra já lida ou ouvir de novo uma imagem não precisa gerar outra vez.
    const audioCache = new Map();      // chave → { p: Promise<{pcm, sampleRate}>, job }
    const CACHE_SAMPLES = 9e6;         // ~7 min de áudio (~36 MB)
    let prefetchGen = 0;
    const audioKey = (voice, text) => voice.file + '|' + getPrefs().rate + '|' + text;

    function trimCache() {
      let total = 0;
      for (const e of audioCache.values()) total += e.n || 0;
      for (const [k, e] of audioCache) {
        if (total <= CACHE_SAMPLES) break;
        if (!e.n) continue;            // ainda gerando
        total -= e.n; audioCache.delete(k);
      }
    }

    /** Áudio de um texto: do cache ou pedido ao motor. kind 'play' passa na frente de 'pre'. */
    function getAudio(voice, text, kind, alive) {
      const key = audioKey(voice, text);
      let e = audioCache.get(key);
      if (e) {
        audioCache.delete(key); audioCache.set(key, e); // mais recente
        if (kind === 'play' && e.job) PiperTTS.promote(e.job, alive);
        return e.p;
      }
      const p = PiperTTS.synth(voice.file, text, getPrefs().rate, { kind, alive });
      e = { p, job: p.job, n: 0 };
      audioCache.set(key, e);
      p.then((a) => { e.n = a.pcm.length; e.job = null; trimCache(); },
        () => { if (audioCache.get(key) === e) audioCache.delete(key); });
      return p;
    }

    /**
     * Prepara com antecedência o áudio dos próximos trechos (ex.: ao abrir o PDF ou ao pausar),
     * para a leitura começar na hora. Um novo pedido substitui o anterior.
     * Devolve uma Promise que termina quando os trechos estiverem prontos.
     */
    function prefetch(chunks) {
      const v = effective();
      const gen = ++prefetchGen;
      if (!v || !v.piper || !chunks.length) return Promise.resolve();
      const alive = () => gen === prefetchGen;
      return Promise.allSettled(chunks.map((c) => getAudio(v, c.text, 'pre', alive)));
    }

    // quanto de texto manter gerado à frente durante a leitura (~40 s de fala)
    const AHEAD_CHARS = 600, AHEAD_MAX = 10;

    async function playNeural(voice, next, h, my) {
      const alive = () => my === session;
      const fail = (e) => {
        if (!alive()) return;
        console.warn('Voz neural falhou:', e);
        failed.add(voice.voiceURI);
        cancel();
        h.onVoiceFailed(voice);
      };
      try {
        audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
        await audioCtx.resume();
      } catch (e) { fail(e); return; }
      if (!alive()) return;
      ++prefetchGen; // a leitura assume: preparações antigas que ainda não começaram são descartadas
      // a 1ª vez leva alguns segundos (carregar a voz): avisa se demorar
      timers.push(setTimeout(() => { if (alive() && !sched.length && h.onStatus) h.onStatus('Preparando a voz neural…'); }, 700));

      // trechos pedidos ao motor (em ordem), mantidos ~40 s à frente do que está tocando
      const ahead = [];
      let aheadChars = 0, exhausted = false;
      const refill = () => {
        while (!exhausted && ahead.length < AHEAD_MAX && (ahead.length < 2 || aheadChars < AHEAD_CHARS)) {
          const c = next();
          if (!c) { exhausted = true; break; }
          const p = getAudio(voice, c.text, 'play', alive);
          p.catch(() => { /* tratado quando chegar a vez dele */ });
          ahead.push({ c, p }); aheadChars += c.text.length;
        }
      };

      // trechos agendados no relógio do áudio: um começa exatamente quando o anterior termina,
      // sem depender da tela estar livre naquele instante
      const sched = [];
      let tEnd = 0;
      const tick = () => {
        if (!alive()) return;
        const now = audioCtx.currentTime;
        while (sched.length > 1 && now >= sched[1].t0) sched.shift();
        const it = sched[0];
        if (it && now >= it.t0 && now < it.t1 + 0.3) {
          if (!it.started) { it.started = true; h.onChunkStart(it.c); }
          const el = now - it.t0;
          let k = it.k;
          while (k + 1 < it.times.length && it.times[k + 1] <= el + 0.04) k++;
          if (k !== it.k && k >= 0) { it.k = k; if (it.c.words[k] >= 0) h.onWord(it.c.words[k]); }
        }
        timers.push(setTimeout(tick, 30));
        if (timers.length > 200) timers = timers.slice(-20);
      };
      const until = (t) => new Promise((res) => {
        const chk = () => { if (!alive() || audioCtx.currentTime >= t) res(); else setTimeout(chk, 50); };
        chk();
      });

      refill();
      tick();
      while (alive()) {
        if (!ahead.length) {                     // acabou: espera o último trecho terminar
          await until(tEnd);
          if (alive()) { current = null; h.onDone(); }
          return;
        }
        const { c, p } = ahead.shift();
        aheadChars -= c.text.length;
        let a;
        try {
          a = await p;
        } catch (err) {
          if (!alive()) return;
          if (err.name !== 'AbortError') { fail(err); return; }
          try { a = await getAudio(voice, c.text, 'play', alive); } catch (e2) { if (alive() && e2.name !== 'AbortError') fail(e2); return; }
        }
        if (!alive()) return;
        refill();
        const buf = audioCtx.createBuffer(1, a.pcm.length, a.sampleRate);
        buf.copyToChannel(a.pcm, 0);
        const src = audioCtx.createBufferSource();
        src.buffer = buf;
        const gain = audioCtx.createGain();
        gain.gain.value = getPrefs().volume;
        src.connect(gain).connect(audioCtx.destination);
        const t0 = Math.max(audioCtx.currentTime + 0.04, tEnd);
        src.start(t0);
        src.onended = () => { sources = sources.filter((s) => s !== src); };
        sources.push(src);
        tEnd = t0 + buf.duration;
        sched.push({ c, t0, t1: tEnd, times: wordTimes(c, a.pcm, a.sampleRate), k: -1, started: false });
        await until(tEnd - 1.5);                 // agenda o próximo um pouco antes deste terminar
      }
    }

    /**
     * Fala trechos em sequência. next() devolve o próximo trecho ou null quando acabou.
     * O trecho seguinte já entra na fila quando o atual começa: não há silêncio entre frases.
     * h = { onChunkStart(chunk), onWord(wordIndex), onDone(), onVoiceFailed(voice) }
     */
    function play(next, h) {
      cancel();
      const my = session;
      const voice = effective();
      current = voice;
      if (voice && voice.piper) { playNeural(voice, next, h, my); return; }
      if (!tts) { h.onVoiceFailed(voice); return; }
      const online = !!voice && isOnlineVoice(voice);
      let queued = 0, exhausted = false, lastStart = 0;

      const alive = () => my === session;
      const done = () => { if (alive() && exhausted && queued === 0) { current = null; h.onDone(); } };
      const fail = () => { if (!alive()) return; failed.add(voice.voiceURI); cancel(); h.onVoiceFailed(voice); };
      // voz online que não começa a falar em 6 s (internet instável) é trocada
      const watch = (since) => timers.push(setTimeout(() => { if (alive() && lastStart < since) fail(); }, 6000));

      const enqueue = () => {
        if (!alive() || exhausted) return;
        const chunk = next();
        if (!chunk) { exhausted = true; done(); return; }
        speakChunk(chunk);
      };

      function speakChunk(chunk) {
        const p = getPrefs();
        const u = makeUtterance(chunk.text, voice);
        const calKey = (voice ? voice.voiceURI : 'default') + '@' + p.rate;
        const corr = 1 + syncFor(voice) / 100; // correção de atraso escolhida para esta voz
        let started = false, gotBoundary = false, ended = false, t0 = 0, lastK = -1;

        // avisa a palavra que contém o caractere c (nunca volta para trás dentro do trecho)
        const mark = (c) => {
          const k = clamp(upperBound(chunk.starts, c, (x) => x) - 1, 0, chunk.words.length - 1);
          if (k <= lastK) return;
          lastK = k;
          h.onWord(chunk.words[k]);
        };
        // vozes que não informam a palavra atual (ex.: Google no Chrome): estima pelo tempo
        const estimate = () => {
          if (!alive() || gotBoundary || ended) return;
          const cps = speedCal[calKey] || 14 * p.rate;
          mark((performance.now() - t0) / 1000 * cps * corr);
          timers.push(setTimeout(estimate, 50));
        };

        u.onstart = () => {
          if (!alive()) return;
          started = true; t0 = lastStart = performance.now();
          h.onChunkStart(chunk);
          mark(0);
          timers.push(setTimeout(estimate, 400));
          enqueue();
        };
        u.onboundary = (e) => {
          if (!alive() || (e.name && e.name !== 'word')) return;
          gotBoundary = true;
          // a correção adianta a marcação proporcionalmente ao avanço no trecho,
          // compensando vozes cujos eventos chegam cada vez mais atrasados
          mark(e.charIndex === 0 ? 0 : e.charIndex * corr + 0.5);
        };
        u.onend = () => {
          if (!alive() || ended) return;
          ended = true; queued--;
          const dur = (performance.now() - t0) / 1000;
          if (started && dur > 0.8 && chunk.text.length > 20) {
            const measured = chunk.text.trim().length / dur;
            speedCal[calKey] = speedCal[calKey] ? speedCal[calKey] * 0.7 + measured * 0.3 : measured;
          }
          if (online && queued > 0) watch(performance.now());
          if (!started) enqueue(); // terminou sem começar (raro): segue a leitura
          done();
        };
        u.onerror = (e) => {
          if (!alive() || ended || e.error === 'interrupted' || e.error === 'canceled') return;
          console.warn('Erro de voz:', e.error);
          ended = true; queued--;
          if (online) { fail(); return; }
          if (!started) enqueue();
          done();
        };
        if (online && queued === 0) watch(performance.now());
        queued++;
        tts.speak(u);
      }

      tts.resume();
      // pequena espera após cancelar: alguns navegadores ignoram fala enviada logo após cancel()
      timers.push(setTimeout(enqueue, 60));
    }

    /** Fala uma frase solta (botão "Testar voz"). */
    function test(text) {
      const v = effective();
      if (v && v.piper) {
        let once = false;
        const noop = () => {};
        play(() => (once ? null : (once = true, { text, starts: [0], words: [-1], si: -1 })),
          { onChunkStart: noop, onWord: noop, onDone: noop, onVoiceFailed: noop });
        return;
      }
      cancel();
      if (tts) tts.speak(makeUtterance(text, v));
    }

    return {
      available: !!tts || !!(window.PiperTTS && PiperTTS.supported()),
      load, loadNeural, warm, visible, best, effective, syncFor, play, cancel, test, prefetch,
      isPtBR, isOnlineVoice, isOnline, quality, shortName, usable,
      voices: () => voices,
      current: () => current,
      clearFailed: () => failed.clear(),
      onVoicesChanged(fn) {
        if (!tts) return;
        if (tts.addEventListener) tts.addEventListener('voiceschanged', fn); else tts.onvoiceschanged = fn;
      },
    };
  }

  const SYNC_DEFAULT = 6; // correção de atraso padrão da marcação (%)
  // vozes neurais offline (Piper) procuradas na pasta "vozes"; para incluir outra, baixe o .onnx e o .onnx.json
  const NEURAL_VOICES = [
    { file: 'vozes/pt_BR-faber-medium.onnx', name: 'Faber (neural, sem internet)', lang: 'pt-BR' },
    { file: 'vozes/pt_BR-cadu-medium.onnx', name: 'Cadu (neural, sem internet)', lang: 'pt-BR' },
    { file: 'vozes/pt_BR-jeff-medium.onnx', name: 'Jeff (neural, sem internet)', lang: 'pt-BR' },
  ];
  const Voz = createVoiceEngine(() => S);

  // ---------- interface das vozes (menus, aviso, correção de atraso)
  function setSync(val) {
    const v = Voz.effective();
    S.sync = Object.assign({}, S.sync, { [v ? v.voiceURI : 'default']: clamp(val, 0, 25) });
    updateSyncUi();
    saveSettings();
    restartIfPlaying();
  }
  function updateSyncUi() {
    const v = Voz.syncFor(Voz.effective());
    if (document.activeElement !== $('sync')) $('sync').value = v;
    $('syncOut').textContent = v + '%';
  }

  function loadVoices() { Voz.load(); refreshVoiceUi(); }

  /** Procura as vozes neurais e, se uma delas for a escolhida, já deixa carregada. */
  function loadNeuralVoices() {
    Voz.loadNeural().then(() => refreshVoiceUi()); // refreshVoiceUi já carrega a voz neural, se for a escolhida
  }

  function fillVoiceSelect(sel) {
    const eff = Voz.effective();
    sel.textContent = '';
    const auto = document.createElement('option');
    auto.value = 'auto';
    auto.textContent = '✨ Automática' + (eff ? ' — ' + Voz.shortName(eff) : '');
    sel.appendChild(auto);
    const list = Voz.visible();
    const groups = [
      [list.filter((v) => v.piper), '🧠 Neural — natural e sem internet'],
      [list.filter((v) => !v.piper && !Voz.isOnlineVoice(v)), '💻 Neste computador (sem internet)'],
      [list.filter(Voz.isOnlineVoice), Voz.isOnline() ? '🌐 Online — mais realistas' : '🌐 Online — indisponíveis sem internet'],
    ];
    for (const [vs, label] of groups) {
      if (!vs.length) continue;
      const og = document.createElement('optgroup');
      og.label = label;
      for (const v of vs) {
        const o = document.createElement('option');
        o.value = v.voiceURI;
        o.textContent = Voz.shortName(v) + (S.allVoices || !Voz.isPtBR(v) ? ` (${v.lang})` : '') + (Voz.quality(v) === 3 ? ' ★' : '');
        if (!Voz.usable(v)) { o.disabled = true; o.textContent += ' — sem conexão'; }
        og.appendChild(o);
      }
      sel.appendChild(og);
    }
    sel.value = [...sel.options].some((o) => o.value === S.voice) ? S.voice : 'auto';
  }

  function refreshVoiceUi() {
    fillVoiceSelect($('voiceTop'));
    fillVoiceSelect($('voice'));
    const eff = Voz.effective();
    // voz neural escolhida: já carrega em segundo plano (a 1ª carga leva alguns segundos)
    if (eff && eff.piper) Voz.warm(eff).catch(() => { refreshVoiceUi(); say('A voz neural não pôde ser carregada; usando outra voz.'); });
    updateSyncUi();
    const on = Voz.isOnline();
    const badge = $('netBadge');
    badge.className = 'net-badge ' + (on ? 'online' : 'offline');
    badge.textContent = on ? 'Online' : 'Offline';
    badge.title = on ? 'Conectado: vozes online disponíveis' : 'Sem internet: usando vozes do computador';

    const warn = $('voiceWarn');
    const pref = S.voice !== 'auto' && Voz.voices().find((v) => v.voiceURI === S.voice);
    if (pref && eff !== pref) {
      warn.textContent = `⚠ A voz "${Voz.shortName(pref)}" precisa de internet. Usando "${eff ? Voz.shortName(eff) : '—'}" até a conexão voltar.`;
      warn.hidden = false;
    } else if (location.protocol === 'file:') {
      warn.textContent = 'Para usar a voz neural sem internet (mais natural), abra o leitor pelo arquivo "Abrir Leitor.bat".';
      warn.hidden = false;
    } else if (on && !Voz.visible().some(Voz.isOnlineVoice)) {
      warn.textContent = 'Nenhuma voz online encontrada neste navegador. Abra o leitor no Microsoft Edge para ter as vozes "Natural", mais realistas.';
      warn.hidden = false;
    } else warn.hidden = true;

    $('voiceInfo').textContent = eff
      ? `Voz: ${Voz.shortName(eff)}${Voz.isOnlineVoice(eff) ? " (online)" : /internet/i.test(eff.name) ? "" : " (sem internet)"}`
      : (Voz.available ? 'Nenhuma voz encontrada' : 'Navegador sem suporte a voz');
  }

  /** Se a voz efetiva mudou (ex.: internet caiu ou voltou), retoma a leitura com a nova voz. */
  function voiceMaybeChanged() {
    refreshVoiceUi();
    const eff = Voz.effective(), cur = Voz.current();
    if (R.playing && cur && eff && eff.voiceURI !== cur.voiceURI) speakFromWord(R.cur);
  }

  // ================================================================== NARRAÇÃO (documento → voz)
  /** Forma falada de uma palavra do PDF: tira sujeiras que a voz leria mal. '' = não falar. */
  function speakForm(w) {
    if (w.charCodeAt(0) === 0xE000) { const im = doc.images[+w.slice(1)]; return im ? imageSpeech(im) : ''; }
    if (/^[•▪●■□◦▶►*·–—\-_|│~=+<>/\\#]+$/.test(w)) return '';              // marcadores e símbolos soltos
    let s = w
      .replace(/^[•▪●■□◦▶►]+/, '')                                            // marcador colado ("●O tempo")
      .replace(/\.{4,}|(?:\.\s?){4,}/g, ' ')                                  // pontilhado de sumário
      .replace(/[¹²³⁴⁵⁶⁷⁸⁹⁰]+/g, '')                                         // chamada de nota sobrescrita
      .replace(/\[\d+(?:\s?[,–-]\s?\d+)*\]/g, '')                             // citação [12] [3-5]
      .replace(/[_*|~]+/g, ' ');
    if (/^(https?:\/\/|www\.)/i.test(s)) {                                    // endereço: só o site
      const host = s.replace(/^https?:\/\//i, '').replace(/^www\./i, '').split(/[/?#]/)[0].replace(/[.,;:)]+$/, '');
      return 'link ' + host;
    }
    // palavra longa em CAIXA ALTA (títulos): algumas vozes soletram; siglas sem vogais (CNPJ) ficam
    if (s.length >= 5 && !/\p{Ll}/u.test(s) && /\p{Lu}{5,}/u.test(s) && (s.match(/[AEIOUÁÉÍÓÚÂÊÔÃÕ]/g) || []).length >= 2) {
      s = s.toLowerCase();
    }
    return s.trim();
  }

  /** Monta um trecho falável com as palavras w0..w1 e o mapa caractere → palavra. */
  function buildChunk(si, w0, w1) {
    let text = '';
    const starts = [], words = [];
    // título todo em CAIXA ALTA: fala em minúsculas (exceto siglas sem vogal, como CNPJ)
    let allCaps = w1 > w0;
    for (let i = w0; i <= w1 && allCaps; i++) if (/\p{Ll}/u.test(wordText(i))) allCaps = false;
    const sw0 = doc.sentences[si] ? doc.sentences[si].w0 : -1;
    for (let i = w0; i <= w1; i++) {
      let w = wordText(i);
      if (w === CELL_SEP) {                    // coluna de tabela: pausa curta
        if (text && !/[.,;:!?…]\s*$/.test(text)) text = text.trimEnd() + ', ';
        continue;
      }
      const join = i < w1 && hyphenJoin(i);
      if (join) w = w.slice(0, -1);
      let f;
      const alt = i === sw0 && /^\(?([A-Ea-e])\)$/.exec(w);
      if (alt) f = 'Letra ' + alt[1].toUpperCase() + ',';               // alternativa "(A)" / item "A)"
      else {
        // "3° TRI", "7º ANO": ordinal, não "graus"
        if (/^\d{1,2}°$/.test(w) && i < w1 && /^\p{L}{2,}/u.test(wordText(i + 1))) w = w.replace('°', 'º');
        f = speakForm(w);
      }
      if (!f) continue;
      if (allCaps && /[AEIOUÁÉÍÓÚÂÊÔÃÕ]/.test(f)) f = f.toLowerCase();
      if (/^[.,;:!?…]+$/.test(f) && text) {   // pontuação que sobrou sozinha (ex.: "[12].") gruda na palavra anterior
        text = text.trimEnd();
        starts.push(text.length); words.push(i);
        text += f + ' ';
        continue;
      }
      starts.push(text.length); words.push(i);
      text += f + (join ? '' : ' ');
    }
    return text.trim() ? { text, starts, words, si } : null;
  }

  /** Fornece os trechos a partir da palavra inicial: uma frase por trecho. */
  function chunkProvider(si, fromWord, lastSentence) {
    let s = si, w = fromWord;
    const end = Math.min(doc.sentences.length - 1, lastSentence ?? Infinity);
    return () => {
      while (s <= end) {
        const sen = doc.sentences[s];
        const w0 = Math.max(w === undefined ? sen.w0 : w, sen.w0);
        // as vozes do Google param em falas longas: só para elas, trechos de até 25 palavras
        const v = Voz.effective();
        const maxW = v && /google/i.test(v.name) ? 25 : 90;
        let w1 = Math.min(sen.w1, w0 + maxW - 1);
        if (w1 < sen.w1) { // prefere dividir depois de uma vírgula
          for (let k = w1; k > w0 + maxW / 2; k--) if (/[,;:]$/.test(wordText(k))) { w1 = k; break; }
        }
        const chunk = buildChunk(s, w0, w1);
        if (w1 < sen.w1) w = w1 + 1; else { s++; w = undefined; }
        if (chunk) return chunk;
      }
      return null;
    };
  }

  /** Lê a partir da palavra i. onlyThis = lê só a frase/item (ex.: descrição de uma imagem) e para. */
  function speakFromWord(i, onlyThis) {
    if (!Voz.available) { say('Este navegador não tem síntese de voz. Use o Microsoft Edge ou o Google Chrome.'); return; }
    if (!doc.words.length) return;
    i = clamp(i, 0, doc.words.length - 1);
    R.playing = true; updatePlayBtn();
    const si = sentenceOfWord(i);
    setSentence(si); setWord(i);
    Voz.play(chunkProvider(si, i, onlyThis ? si : undefined), {
      onChunkStart: (c) => { if (R.playing) setSentence(c.si); },
      onWord: (wi) => { if (R.playing && wi !== R.cur) setWord(wi); },
      onDone: () => { if (onlyThis) { R.playing = false; updatePlayBtn(); savePosition(); } else finished(); },
      onStatus: (m) => say(m),
      onVoiceFailed: (failedVoice) => {
        const eff = Voz.effective();
        const nome = failedVoice ? `"${Voz.shortName(failedVoice)}"` : 'A voz escolhida';
        say(eff ? `${nome} não está disponível agora. Continuando com "${Voz.shortName(eff)}".` : 'Nenhuma voz disponível.');
        refreshVoiceUi();
        if (R.playing && eff) speakFromWord(R.cur); else pause(true);
      },
    });
  }

  /** Posição de leitura salva como página + palavra dentro da página (resiste a mudanças na extração). */
  function savePosition() {
    if (!doc.key || R.cur < 0 || !doc.words[R.cur]) return;
    const p = doc.pages[doc.words[R.cur].p];
    store.set(doc.key, JSON.stringify({ v: 2, p: p.idx, k: R.cur - p.firstWord }));
  }
  function loadPosition() {
    try {
      const o = JSON.parse(store.get(doc.key) || 'null');
      if (!o || o.v !== 2 || !doc.pages[o.p]) return -1;
      const p = doc.pages[o.p];
      if (p.firstWord === p.lastWord) return -1;
      return clamp(p.firstWord + o.k, p.firstWord, p.lastWord - 1);
    } catch { return -1; }
  }

  function finished() {
    R.playing = false; updatePlayBtn(); savePosition();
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
    R.playing = false;
    Voz.cancel();
    savePosition();
    updatePlayBtn();
    if (R.cur >= 0) prefetchFrom(R.cur);
    if (!silent) say('Pausado');
  }

  function stop(silent) {
    pause(true);
    clearTimeout(prefetchTimer);
    clearWordHl(); clearSentenceHl();
    R.cur = -1; R.sent = -1;
    requestOverlay(true);
    if (!silent) say('Leitura parada');
  }

  function togglePlay() { if (R.playing) pause(); else play(); }

  function jumpToWord(i) {
    if (R.playing) speakFromWord(i);
    else { setSentence(sentenceOfWord(i)); setWord(i); prefetchFrom(i); }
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
    if (!R.playing) { if (R.cur >= 0) prefetchFrom(R.cur); return; }
    clearTimeout(R.restartTimer);
    R.restartTimer = setTimeout(() => { if (R.playing) speakFromWord(R.cur); }, 300);
  }

  function updatePlayBtn() {
    const b = $('btnPlay');
    b.innerHTML = `<svg class="ic" aria-hidden="true"><use href="#i-${R.playing ? 'pause' : 'play'}"/></svg><span>${R.playing ? 'Pausar' : 'Ler'}</span>`;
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
      // canvas clonado vem em branco: copia o desenho (página do PDF ou recortes de imagens)
      const ocs = pe.querySelectorAll('canvas'), ccs = c.querySelectorAll('canvas');
      ocs.forEach((oc, k) => {
        const cc = ccs[k];
        if (cc && oc.width) { cc.width = oc.width; cc.height = oc.height; cc.getContext('2d').drawImage(oc, 0, 0); }
      });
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
    $('fontTop').value = S.fontFamily; $('fontTop').style.fontFamily = S.fontFamily; // seletor da barra, na própria fonte
    $('btnLens').setAttribute('aria-pressed', S.lens);
    $('btnRuler').setAttribute('aria-pressed', S.ruler);
    $('btnInvert').setAttribute('aria-pressed', S.invert);

    if (changed === 'zoom') relayoutPdf();
    if (changed === 'hlSentence') refreshHighlights();
    if (changed === 'allVoices') refreshVoiceUi();
    if (changed === 'teacher') {
      updateImageUi();
      say(S.teacher ? 'Modo professor ligado: clique numa imagem para escrever a descrição.' : 'Modo professor desligado.');
    }
    if (changed === 'skipFurniture' && doc.raw) {
      // refaz o texto sem reabrir o PDF e volta para a mesma página
      const cp = currentPageIndex();
      stop(true);
      rebuildText();
      buildViews();
      goToPage(cp + 1);
      say(S.skipFurniture ? 'Cabeçalhos, rodapés e números de página serão pulados.' : 'Cabeçalhos, rodapés e números de página serão lidos.');
    }
    if (['rate', 'pitch', 'volume', 'voice'].includes(changed)) restartIfPlaying();
    if (['fontSize', 'lineHeight', 'maxWidth', 'fontFamily', 'letterSpacing', 'wordSpacing'].includes(changed) && doc.pdf) estimateTextHeights();
    // fonte incluída no leitor (OpenDyslexic): carrega na hora em que é escolhida; ao chegar, refaz as medidas
    if (/OpenDyslexic/.test(S.fontFamily) && document.fonts && !document.fonts.check('1em OpenDyslexic')) {
      document.fonts.load('1em OpenDyslexic').then(() => { if (doc.pdf) estimateTextHeights(); requestOverlay(true); }).catch(() => {});
    }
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

  /** Troca o tipo de letra e anuncia (barra, Ajustes ou tecla F). */
  function setFont(v) {
    setSetting('fontFamily', v);
    const o = [...$('fontFamily').options].find((x) => x.value === v);
    say('Fonte ' + (o ? o.textContent : v) + (S.view === 'pdf' ? '. A fonte vale no modo Texto (tecla M).' : ''));
  }
  /** Próxima fonte da lista (tecla F; Shift+F volta). */
  function cycleFont(dir) {
    const opts = [...$('fontFamily').options].map((o) => o.value);
    const i = opts.indexOf(S.fontFamily);
    setFont(opts[(i + dir + opts.length) % opts.length]);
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
    // seletor de fonte da barra: mesmas opções dos Ajustes, cada uma escrita na própria fonte
    for (const o of $('fontFamily').options) {
      const c = o.cloneNode(true);
      c.style.fontFamily = o.value;
      $('fontTop').appendChild(c);
    }
    $('fontTop').addEventListener('change', (e) => setFont(e.target.value));
    $('sync').addEventListener('input', (e) => setSync(parseInt(e.target.value, 10)));
    for (const id of ['voice', 'voiceTop']) {
      $(id).addEventListener('change', (e) => {
        S.voice = e.target.value;
        refreshVoiceUi();
        applySettings('voice');
        const eff = Voz.effective();
        say('Voz: ' + (S.voice === 'auto' ? 'automática, ' : '') + (eff ? Voz.shortName(eff) : 'nenhuma'));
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
      setSync(Voz.syncFor(Voz.effective()) + dir);
      say('Correção de atraso: ' + Voz.syncFor(Voz.effective()) + '%');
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
    for (const id of ['btnOpen', 'btnOpenHero', 'dropCard']) $(id).onclick = () => $('fileInput').click();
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
      if (!Voz.available) return;
      pause(true);
      Voz.test('Olá! Esta é a voz que vai ler os seus documentos.');
    };
    $('pageInput').addEventListener('change', (e) => goToPage(parseInt(e.target.value, 10) || 1));
    $('btnSaveDesc').onclick = savePdfWithDescriptions;
    $('imgDlgSave').onclick = saveDescription;
    $('imgDlgCancel').onclick = () => { $('imgDialog').close(); editing = null; };
    $('imgDlgListen').onclick = () => {
      const t = $('imgDlgText').value.trim();
      if (t) Voz.test('Imagem: ' + t);
    };
    $('imgDialog').addEventListener('close', () => { editing = null; Voz.cancel(); });

    // clique numa palavra = ler a partir dela
    textView.addEventListener('click', (e) => {
      const fig = e.target.closest('.img-block');
      if (fig) { openImage(+fig.dataset.img); return; }
      const w = e.target.closest('.w');
      if (!w) return;
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed) return;
      jumpToWord(+w.dataset.i);
    });
    pdfView.addEventListener('click', (e) => {
      const hit = e.target.closest('.img-hit');
      if (hit) { openImage(+hit.dataset.img); return; }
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
      if ($('helpDialog').open || $('imgDialog').open) return;
      const t = e.target;
      const fig = t.closest && t.closest('.img-block');
      if (fig && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openImage(+fig.dataset.img); return; }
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
            case 'f': cycleFont(e.shiftKey ? -1 : 1); break;
            case 's': toggleSettings(); break;
            case 'o': $('fileInput').click(); break;
            default: return;
          }
      }
    });

    window.addEventListener('beforeunload', () => { Voz.cancel(); savePosition(); });
  }

  // ================================================================== INÍCIO
  addSliderButtons();
  bindSettings();
  bindUi();
  applySettings();
  applyView();
  updatePlayBtn();
  // gancho de depuração: só existe ao abrir com index.html?debug
  if (/[?&]debug\b/.test(location.search)) window.__leitor = { doc, R, S, Voz, openFile, openImage, buildPdfWithDescriptions, buildChunk, chunkProvider, speakForm, wordText };

  if (Voz.available) {
    loadVoices();
    loadNeuralVoices();
    Voz.onVoicesChanged(loadVoices);
    window.addEventListener('online', () => {
      Voz.clearFailed();
      say('Internet conectada: vozes online disponíveis.');
      voiceMaybeChanged();
    });
    window.addEventListener('offline', () => {
      say('Sem internet: usando vozes do computador.');
      voiceMaybeChanged();
    });
  } else refreshVoiceUi();
})();
