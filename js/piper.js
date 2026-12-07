/* Voz neural offline (Piper).
 * - Fonemas: js/piper-worker.js (espeak-ng em WebAssembly, num Worker).
 * - Áudio: onnxruntime-web em modo "proxy" (o próprio motor roda num Worker; a tela não trava).
 * Só funciona quando o leitor é aberto pelo servidor local (http://localhost), não por file://.
 */
'use strict';
window.PiperTTS = (() => {
  const BASE = new URL('./', document.baseURI).href; // pasta do leitor
  const sessions = new Map(); // arquivo da voz → Promise<{ session, config }>
  let worker = null, seq = 0;
  const pending = new Map();

  const supported = () => /^https?:$/.test(location.protocol) && typeof WebAssembly === 'object' && typeof Worker === 'function';

  function loadScript(src) {
    return new Promise((res, rej) => {
      const s = document.createElement('script');
      s.src = src; s.onload = res; s.onerror = () => rej(new Error('Falha ao carregar ' + src));
      document.head.appendChild(s);
    });
  }

  function call(msg) {
    return new Promise((res, rej) => {
      const id = ++seq;
      pending.set(id, { res, rej });
      worker.postMessage({ id, ...msg });
    });
  }

  /** A voz existe na pasta "vozes"? (só pelo servidor local) */
  async function available(file) {
    if (!supported()) return false;
    try { return (await fetch(BASE + file + '.json', { method: 'HEAD' })).ok; } catch { return false; }
  }

  /** Carrega motor, conversor de fonemas e voz (uma vez por voz; leva alguns segundos). */
  function init(file) {
    if (sessions.has(file)) return sessions.get(file);
    const p = (async () => {
      if (!supported()) throw new Error('A voz neural só funciona abrindo o leitor pelo "Abrir Leitor.bat".');
      if (!window.ort) await loadScript(BASE + 'lib/piper/ort.wasm.min.js');
      ort.env.wasm.wasmPaths = BASE + 'lib/piper/';
      ort.env.wasm.numThreads = 1;
      ort.env.wasm.proxy = true;
      const [config, model] = await Promise.all([
        fetch(BASE + file + '.json').then((r) => { if (!r.ok) throw new Error('Voz não encontrada'); return r.json(); }),
        fetch(BASE + file).then((r) => { if (!r.ok) throw new Error('Voz não encontrada'); return r.arrayBuffer(); }),
      ]);
      if (!worker) {
        worker = new Worker(BASE + 'js/piper-worker.js');
        worker.onmessage = (e) => {
          const q = pending.get(e.data.id);
          if (!q) return;
          pending.delete(e.data.id);
          if (e.data.ok) q.res(e.data); else q.rej(new Error(e.data.error));
        };
        worker.onerror = (e) => { for (const q of pending.values()) q.rej(new Error(e.message || 'Erro no conversor de fonemas')); pending.clear(); };
      }
      await call({ type: 'init', config });
      const session = await ort.InferenceSession.create(model, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
      return { session, config };
    })();
    sessions.set(file, p);
    p.catch(() => sessions.delete(file));
    return p;
  }

  // ---------- fila de geração
  // Uma geração por vez (o motor usa um só núcleo). Pedidos da leitura ("play") passam na frente
  // das preparações antecipadas ("pre"); pedidos que perderam a validade (alive() = false) são
  // descartados sem gastar processamento. Os fonemas do próximo pedido são feitos no outro Worker
  // enquanto o áudio do atual é gerado.
  const queue = [];
  let busy = false;
  const cancelled = () => Object.assign(new Error('cancelado'), { name: 'AbortError' });
  const live = (j) => !j.alive || j.alive();
  const phonemes = (j) => j.ph || (j.ph = init(j.file).then(() => call({ type: 'phonemize', text: j.text })).then((r) => r.ids));

  function take() {
    for (const kind of ['play', 'pre']) {
      for (let i = 0; i < queue.length; i++) {
        const j = queue[i];
        if (!live(j)) { queue.splice(i--, 1); j.rej(cancelled()); continue; }
        if (j.kind === kind) { queue.splice(i, 1); return j; }
      }
    }
    return null;
  }

  async function pump() {
    if (busy) return;
    busy = true;
    try {
      for (let j = take(); j; j = take()) {
        try {
          const { session, config } = await init(j.file);
          const ids = await phonemes(j);
          if (!live(j)) throw cancelled();
          // adianta os fonemas do próximo pedido (roda no outro Worker, ao mesmo tempo)
          const nx = queue.find((q) => q.kind === 'play' && live(q)) || queue.find(live);
          if (nx) phonemes(nx).catch(() => { /* tratado quando chegar a vez dele */ });
          const inf = config.inference || {};
          const feeds = {
            input: new ort.Tensor('int64', BigInt64Array.from(ids, (x) => BigInt(x)), [1, ids.length]),
            input_lengths: new ort.Tensor('int64', BigInt64Array.from([BigInt(ids.length)]), [1]),
            scales: new ort.Tensor('float32', Float32Array.from([
              inf.noise_scale ?? 0.667, (inf.length_scale ?? 1) / Math.max(0.3, j.rate || 1), inf.noise_w ?? 0.8,
            ]), [3]),
          };
          if (session.inputNames.includes('sid')) feeds.sid = new ort.Tensor('int64', BigInt64Array.from([0n]), [1]);
          const res = await session.run(feeds);
          j.res({ pcm: new Float32Array(res[session.outputNames[0]].data), sampleRate: config.audio.sample_rate });
        } catch (e) { j.rej(e); }
      }
    } finally { busy = false; }
  }

  /**
   * Gera o áudio de um texto. rate > 1 fala mais rápido (sem distorcer a voz).
   * opt.kind = 'play' (leitura em andamento) ou 'pre' (preparação antecipada);
   * opt.alive() = false descarta o pedido enquanto ele ainda espera na fila.
   * A Promise devolvida tem .job, usado por promote().
   */
  function synth(file, text, rate, opt = {}) {
    const job = { file, text, rate, kind: opt.kind || 'play', alive: opt.alive || null };
    const p = new Promise((res, rej) => { job.res = res; job.rej = rej; });
    p.job = job;
    queue.push(job);
    pump();
    return p;
  }

  /** Um pedido antecipado passa a ser da leitura (se ainda espera na fila, vai para o fim da fila "play"). */
  function promote(job, alive) {
    job.kind = 'play'; job.alive = alive || null; // vale também se já estiver sendo gerado
    const i = queue.indexOf(job);
    if (i < 0) return;
    queue.splice(i, 1);
    queue.push(job);
  }

  return { supported, available, init, synth, promote };
})();
