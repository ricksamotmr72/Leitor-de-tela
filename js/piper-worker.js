/* Voz neural offline (Piper) — conversor de fonemas. Roda num Worker para não travar a tela.
 * Texto → fonemas (espeak-ng em WebAssembly) → números de fonemas que o modelo da voz entende.
 * (A geração do áudio fica com o onnxruntime-web em modo proxy, em js/piper.js.)
 * Mensagens: {id, type:'init', config} | {id, type:'phonemize', text}
 * Respostas: {id, ok:true, ...} | {id, ok:false, error}
 */
'use strict';
const BASE = new URL('../', self.location.href).href; // pasta do leitor
importScripts(BASE + 'lib/piper/piper_phonemize.js');

let config = null, wasmBinary = null, dataPkg = null;

async function fetchBuf(path) {
  const r = await fetch(BASE + path);
  if (!r.ok) throw new Error('Arquivo não encontrado: ' + path);
  return r.arrayBuffer();
}

async function init(cfg) {
  config = cfg;
  [wasmBinary, dataPkg] = await Promise.all([
    fetchBuf('lib/piper/piper_phonemize.wasm'), fetchBuf('lib/piper/piper_phonemize.data'),
  ]);
  return {};
}

/** Converte o texto em fonemas com o espeak-ng (uma instância nova por frase, como o Piper oficial). */
async function phonemize(text) {
  let out = null;
  const mod = await createPiperPhonemize({
    print: (line) => { try { out = JSON.parse(line); } catch { /* linha que não é JSON */ } },
    printErr: () => { /* avisos do espeak */ },
    wasmBinary: wasmBinary.slice(0),
    getPreloadedPackage: () => dataPkg.slice(0),
    locateFile: (u) => BASE + 'lib/piper/' + u,
  });
  mod.callMain(['-l', config.espeak.voice, '--input', JSON.stringify([{ text }]), '--espeak_data', '/espeak-ng-data']);
  if (!out) throw new Error('Falha ao gerar fonemas');
  return out;
}

/**
 * O conversor de fonemas daqui (espeak-ng mais antigo) escreve alguns sons de um jeito diferente
 * do espeak usado para treinar as vozes mais novas. Ex.: no português, o "r" de "problema" sai
 * como "r", mas a voz Faber aprendeu "ɾ" (e quase nunca ouviu "r"), então engolia o R.
 * Quando a voz informa quantas vezes ouviu cada fonema no treino (phoneme_counts), um fonema
 * que ela praticamente não conhece é trocado pelo equivalente que ela conhece.
 */
const SUBST = { r: 'ɾ', 'æ': 'ɐ', y: 'ɪ', 'ʀ': 'ʁ' }; // fonema do espeak antigo → do espeak novo
const DROP = new Set(['ə']);                     // vogal de apoio ("pɔɾəta"): sem equivalente, sai
const MIN_SEEN = 20;

function adapt(list) {
  const counts = config.phoneme_counts;
  if (!counts) return list;
  const known = (p) => (counts[p] || 0) >= MIN_SEEN;
  const out = [];
  for (const p of list) {
    if (known(p) || p === ' ' || !config.phoneme_id_map[p]) { out.push(p); continue; }
    if (SUBST[p] && known(SUBST[p])) out.push(SUBST[p]);
    else if (!DROP.has(p)) out.push(p);
  }
  return out;
}

/**
 * Refaz os números dos fonemas com o mapa da própria voz: aplica adapt() e, nas vozes do
 * Piper 1.5+, agrupa ditongos ("aɪ", "eɪ", "oʊ") num só fonema (o espeak os devolve separados).
 */
function idsFor(ph) {
  const map = config.phoneme_id_map;
  if (!ph.phonemes || !map) return ph.phoneme_ids;
  const list = adapt(Array.isArray(ph.phonemes[0]) ? ph.phonemes.flat() : ph.phonemes);
  const clusters = Array.isArray(config.vowel_clusters) ? config.vowel_clusters : [];
  const keys = clusters.map((c) => (Array.isArray(c) ? c.join('') : String(c)));
  const seq = [];
  for (let i = 0; i < list.length; i++) {
    const two = list[i] + (list[i + 1] || '');
    if (keys.includes(two) && map[two]) { seq.push(two); i++; } else seq.push(list[i]);
  }
  const ids = [...map['^'], ...map['_']];
  for (const p of seq) { if (map[p]) ids.push(...map[p], ...map['_']); }
  ids.push(...map['$']);
  return ids;
}

self.onmessage = async (e) => {
  const { id, type } = e.data;
  try {
    if (type === 'init') {
      self.postMessage({ id, ok: true, ...(await init(e.data.config)) });
    } else if (type === 'phonemize') {
      const ph = await phonemize(e.data.text);
      self.postMessage({ id, ok: true, ids: idsFor(ph), phonemes: ph.phonemes });
    }
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err && err.message || err) });
  }
};
