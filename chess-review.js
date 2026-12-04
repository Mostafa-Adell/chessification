#!/usr/bin/env node
/*
 * chess-review.js
 * Chessification — Stockfish + Ollama / Gemini / OpenAI / DeepSeek / Custom AI game reviewer (command line).
 * All rating + board-viewer logic lives in public/review-core.js (shared with the browser version).
 */
const fs = require('fs');
const path = require('path');
const { Chess } = require('chess.js');
const core = require('./public/review-core.js')(Chess);

const httpFetch = globalThis.fetch; // Stockfish's loader replaces global fetch, so keep the real one

// ---------- options ----------
const argv = process.argv.slice(2);
const file = argv[0];
function opt(name, def) {
  const i = argv.indexOf('--' + name);
  if (i === -1) return def;
  const v = argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
}
if (!file || file.startsWith('--')) {
  console.error('Usage: node chess-review.js game.pgn [--depth 18] [--deep 22|0] [--provider ollama|gemini|openai|deepseek|custom|none] [--model NAME] [--api-key KEY] [--base-url URL] [--explain bad|all|every|none] [--lite] [--me NAME]');
  process.exit(1);
}
const DEPTH = parseInt(opt('depth', '18'), 10);
const DEEP_OPT = parseInt(opt('deep', '22'), 10);
const DEEP = Number.isFinite(DEEP_OPT) ? DEEP_OPT : 22; // 0 = no second pass
const PROVIDER = String(opt('provider', 'ollama')).toLowerCase();
const DEFAULT_MODELS = {
  ollama: 'llama3.2',
  gemini: 'gemini-2.5-flash',
  openai: 'gpt-4o-mini',
  deepseek: 'deepseek-chat',
  custom: 'gpt-4o-mini',
};
const DEFAULT_BASE_URLS = {
  openai: 'https://api.openai.com/v1',
  deepseek: 'https://api.deepseek.com',
  custom: 'https://api.openai.com/v1',
};
const MODEL = String(opt('model', DEFAULT_MODELS[PROVIDER] || 'llama3.2')).trim();
// The key can come from --api-key or from the AI_API_KEY environment variable
// (server.js uses the environment variable for the app-provided key so it never shows up in a process list).
const API_KEY = String(opt('api-key', process.env.AI_API_KEY || process.env.OPENAI_API_KEY || process.env.DEEPSEEK_API_KEY || process.env.GEMINI_API_KEY || '')).trim();
const BASE_URL = String(opt('base-url', process.env.AI_BASE_URL || DEFAULT_BASE_URLS[PROVIDER] || '')).trim().replace(/\/$/, '');
let EXPLAIN = opt('explain', 'bad');
const ME = String(opt('me', ''));
const OLLAMA = String(opt('ollama', process.env.OLLAMA_URL || 'http://localhost:11434')).replace(/\/$/, '');
const ENGINE_KIND = opt('lite', false) ? 'lite-single' : 'single';

// ---------- Stockfish (WASM, via npm) ----------
let cur = null;
let engine;
function startEngine() {
  engine = require('stockfish')(ENGINE_KIND, line => { if (cur) cur(String(line)); });
}
const send = c => engine.processCommand(c);
const waitFor = (cmd, re) => new Promise(res => { cur = l => { if (re.test(l)) { cur = null; res(); } }; send(cmd); });

function analyze(fen, depth) {
  return new Promise(res => {
    const lines = {};
    cur = line => {
      if (line.startsWith('info') && line.includes(' pv ') && !/bound/.test(line)) {
        const sc = / score (cp|mate) (-?\d+)/.exec(line);
        if (!sc) return;
        const mpv = +((/ multipv (\d+)/.exec(line) || [0, 1])[1]);
        lines[mpv] = { kind: sc[1], val: +sc[2], pv: line.split(' pv ')[1].trim().split(' ') };
      } else if (line.startsWith('bestmove')) {
        cur = null;
        res({ lines, best: line.split(' ')[1] });
      }
    };
    send('position fen ' + fen);
    send('go depth ' + (depth || DEPTH));
  });
}
const cliEngine = {
  analyze,
  newGame: async () => { send('ucinewgame'); await waitFor('isready', /readyok/); },
};

// ---------- AI Explanation (Ollama, Gemini, OpenAI, DeepSeek, Custom) ----------
const SYSTEM = core.SYSTEM;

async function providerReadyCheck() {
  if (PROVIDER === 'none') return false;
  if (PROVIDER === 'ollama') {
    try {
      const r = await httpFetch(OLLAMA + '/api/tags', { signal: AbortSignal.timeout(5000) });
      const j = await r.json();
      const names = (j.models || []).map(m => m.name);
      if (!names.length) {
        console.error('! Ollama is running but no models are installed. Pull any model, e.g.: ollama pull llama3.2');
        return false;
      }
      if (!names.some(n => n === MODEL || n.startsWith(MODEL + ':') || n === MODEL + ':latest')) {
        console.error(`! Model "${MODEL}" was not found in Ollama. Installed models: ${names.join(', ')}`);
        return false;
      }
      return true;
    } catch (e) {
      console.error(`! Cannot reach Ollama at ${OLLAMA}. Start Ollama or switch AI provider. Continuing without explanations.`);
      return false;
    }
  }
  if (!API_KEY) {
    console.error(`! Provider "${PROVIDER}" selected, but no API key was provided. Continuing without explanations.`);
    return false;
  }
  return true;
}

async function explain(facts) {
  if (PROVIDER === 'gemini') {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(MODEL)}:generateContent`;
    const res = await httpFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': API_KEY },
      signal: AbortSignal.timeout(30000),
      body: JSON.stringify({
        system_instruction: { parts: [{ text: SYSTEM }] },
        contents: [{ role: 'user', parts: [{ text: facts }] }],
        generationConfig: { temperature: 0.2, maxOutputTokens: 320 },
      }),
    });
    if (!res.ok) throw new Error(`Gemini HTTP ${res.status}: ${(await res.text()).slice(0, 160)}`);
    const j = await res.json();
    return (j.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
  }

  if (PROVIDER === 'openai' || PROVIDER === 'deepseek' || PROVIDER === 'custom') {
    const endpoint = `${BASE_URL}/chat/completions`;
    const res = await httpFetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${API_KEY}`,
      },
      signal: AbortSignal.timeout(30000),
      body: JSON.stringify({
        model: MODEL,
        temperature: 0.2,
        max_tokens: 320,
        messages: [
          { role: 'system', content: SYSTEM },
          { role: 'user', content: facts },
        ],
      }),
    });
    if (!res.ok) throw new Error(`${PROVIDER} HTTP ${res.status}: ${(await res.text()).slice(0, 160)}`);
    const j = await res.json();
    return (j.choices?.[0]?.message?.content || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
  }

  const res = await httpFetch(OLLAMA + '/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(600000),
    body: JSON.stringify({
      model: MODEL,
      stream: false,
      think: false,
      options: { temperature: 0.2, num_ctx: 4096 },
      messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: facts }],
    }),
  });
  if (!res.ok) throw new Error('Ollama HTTP ' + res.status + ': ' + (await res.text()).slice(0, 200));
  const j = await res.json();
  return ((j.message && j.message.content) || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
}

// cloud providers get a short pause between calls to stay inside free-tier rate limits
const explainThrottled = async facts => {
  const out = await explain(facts);
  if (PROVIDER !== 'ollama') await new Promise(r => setTimeout(r, 1500));
  return out;
};

// ---------- progress printing (server.js reads these exact phrases) ----------
function progress(kind, i, n, ms, text, deepDepth) {
  if (kind === 'analysing') {
    if (i % 10 === 0 || i === n) process.stdout.write(`\r  analysing position ${i}/${n}  (${(ms / 1000).toFixed(0)}s)   `);
    if (i === n) process.stdout.write('\n');
  } else if (kind === 'rechecking') {
    process.stdout.write(`\r  re-checking deeper (depth ${deepDepth}) ${i}/${n}: ${text}            `);
    if (i === n) process.stdout.write('\n');
  } else if (kind === 'explaining') {
    process.stdout.write(`\r  explaining ${i}/${n}: ${text}            `);
    if (i === n) process.stdout.write('\n');
  }
}

// ---------- main ----------
(async () => {
  const text = fs.readFileSync(file, 'utf8');
  const games = text.split(/\n\s*\n(?=\[Event )/).map(s => s.trim()).filter(Boolean);
  if (EXPLAIN !== 'none' && !(await providerReadyCheck())) EXPLAIN = 'none';
  startEngine();
  await waitFor('uci', /uciok/);
  send('setoption name MultiPV value 2');
  await waitFor('isready', /readyok/);
  for (let n = 0; n < games.length; n++) {
    const label = 'game' + (n + 1);
    try {
      const out = await core.reviewGame(games[n], {
        engine: cliEngine, depth: DEPTH, deep: DEEP,
        engineLabel: `Stockfish ${ENGINE_KIND}`,
        explain: EXPLAIN !== 'none' ? explainThrottled : null, explainMode: EXPLAIN,
        provider: PROVIDER, model: MODEL, ollamaUrl: OLLAMA, me: ME, progress,
      });
      if (!out) { console.error(`Game ${n + 1}: no moves found`); continue; }
      const base = path.join(path.dirname(path.resolve(file)), path.basename(file).replace(/\.pgn$/i, '') + `-${label}-review`);
      fs.writeFileSync(base + '.md', out.markdown);
      fs.writeFileSync(base + '.html', out.html);
      console.log(`\n== ${label}: ${out.H.White || 'White'} vs ${out.H.Black || 'Black'} (${out.plies} plies) ==`);
      console.log(`  board  -> ${base}.html`);
      console.log(`  report -> ${base}.md  (${out.seconds.toFixed(0)}s)`);
      console.log('  ' + core.ORDER.map(k => `${k}: ${out.count.w[k]}/${out.count.b[k]}`).join('  ') + '  (White/Black)');
    } catch (e) { console.error(`Game ${n + 1} failed: ${e.message}`); }
  }
  if (engine.terminate) engine.terminate();
  process.exit(0);
})();
