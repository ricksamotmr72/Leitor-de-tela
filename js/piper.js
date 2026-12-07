/* Voz neural offline (Piper).
 * - Fonemas: js/piper-worker.js (espeak-ng em WebAssembly, num Worker).
 * - Áudio: onnxruntime-web em modo "proxy" (o próprio motor roda num Worker; a tela não trava).
 * Só funciona quando o leitor é aberto pelo servidor local (http://localhost), não por file://.
 */
'use strict';
window.PiperTTS = (() => {
  const BASE = new URL('./', document.baseURI).href; // pasta do leitor
  const sessions = new Map(); // arquivo da voz → Promise<{ session, config }>
  let worker = null, seq = 0, chain = Promise.resolve();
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

  /** Gera o áudio de um texto. rate > 1 fala mais rápido (sem distorcer a voz). */
  function synth(file, text, rate) {
    // uma geração por vez: a fila mantém a ordem das frases
    const job = chain.then(async () => {
      const { session, config } = await init(file);
      const { ids } = await call({ type: 'phonemize', text });
      const inf = config.inference || {};
      const feeds = {
        input: new ort.Tensor('int64', BigInt64Array.from(ids, (x) => BigInt(x)), [1, ids.length]),
        input_lengths: new ort.Tensor('int64', BigInt64Array.from([BigInt(ids.length)]), [1]),
        scales: new ort.Tensor('float32', Float32Array.from([
          inf.noise_scale ?? 0.667, (inf.length_scale ?? 1) / Math.max(0.3, rate || 1), inf.noise_w ?? 0.8,
        ]), [3]),
      };
      if (session.inputNames.includes('sid')) feeds.sid = new ort.Tensor('int64', BigInt64Array.from([0n]), [1]);
      const res = await session.run(feeds);
      return { pcm: new Float32Array(res[session.outputNames[0]].data), sampleRate: config.audio.sample_rate };
    });
    chain = job.catch(() => {});
    return job;
  }

  return { supported, available, init, synth };
})();
