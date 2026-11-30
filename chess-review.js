#!/usr/bin/env node
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');

const PORT = +process.env.PORT || 3000;
const OLLAMA = (process.env.OLLAMA_URL || 'http://localhost:11434').replace(/\/$/, '');
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const JOBS_DIR = path.join(os.tmpdir(), 'chessification-jobs');
const SCRIPT = path.join(ROOT, 'chess-review.js');
fs.mkdirSync(JOBS_DIR, { recursive: true });

const jobs = {};
const IS_VERCEL = !!process.env.VERCEL;

const MIME = {
  '.js': 'application/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function serveStatic(res, urlPath) {
  if (!fs.existsSync(PUBLIC_DIR)) return false;
  const rel = urlPath.replace(/^\/+/, '');
  if (!rel) return false;
  const full = path.resolve(PUBLIC_DIR, rel);
  const pubRoot = path.resolve(PUBLIC_DIR) + path.sep;
  if (!full.startsWith(pubRoot)) return false;
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return false;
  const ext = path.extname(full).toLowerCase();
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
  fs.createReadStream(full).pipe(res);
  return true;
}

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

function readBody(req, limit = 5e6) {
  return new Promise((resolve, reject) => {
    let b = '';
    req.on('data', d => {
      b += d;
      if (b.length > limit) {
        reject(new Error('too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(b));
    req.on('error', reject);
  });
}

function startJob(opts) {
  const id = crypto.randomBytes(6).toString('hex');
  const dir = path.join(JOBS_DIR, id);
  fs.mkdirSync(dir, { recursive: true });
  const pgnFile = path.join(dir, 'game.pgn');
  fs.writeFileSync(pgnFile, opts.pgn);

  const args = [
    SCRIPT,
    pgnFile,
    '--depth',
    String(opts.depth),
    '--provider',
    opts.provider,
    '--explain',
    opts.explain,
    '--ollama',
    OLLAMA,
  ];
  if (opts.model && opts.explain !== 'none') args.push('--model', opts.model);
  if (opts.apiKey && opts.provider !== 'ollama' && opts.provider !== 'none') args.push('--api-key', opts.apiKey);
  if (opts.baseUrl) args.push('--base-url', opts.baseUrl);
  if (opts.me) args.push('--me', opts.me);
  if (opts.lite) args.push('--lite');

  const job = { id, dir, log: [], progress: 'Starting...', done: false, error: null, files: [], child: null };
  jobs[id] = job;

  const feed = d => {
    for (const l of String(d).split(/[\r\n]+/)) {
      const t = l.trim();
      if (!t) continue;
      job.log.push(t);
      if (job.log.length > 300) job.log.shift();
      job.progress = t;
    }
  };

  const child = spawn(process.execPath, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  job.child = child;
  child.stdout.on('data', feed);
  child.stderr.on('data', feed);
  child.on('error', e => {
    job.error = e.message;
    job.done = true;
  });
  child.on('close', code => {
    job.files = fs
      .readdirSync(dir)
      .filter(f => /-review\.html$/.test(f))
      .sort((a, b) => +/game(\d+)/.exec(a)[1] - +/game(\d+)/.exec(b)[1]);
    if (!job.files.length) {
      job.error = 'No game could be analysed. Is the PGN valid? Last output: ' + job.log.slice(-3).join(' | ');
    } else if (code !== 0 && code !== null) {
      job.error = 'Finished with warnings (exit ' + code + ')';
    }
    job.done = true;
  });
  return job;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;

    if (req.method === 'GET' && serveStatic(res, p)) {
      return;
    }
    if (req.method === 'GET' && (p === '/' || p === '/api/index.js')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(INDEX);
    }
    if (req.method === 'GET' && p === '/models') {
      try {
        const r = await fetch(OLLAMA + '/api/tags', { signal: AbortSignal.timeout(2500) });
        const j = await r.json();
        return json(res, 200, { ok: true, models: (j.models || []).map(m => m.name) });
      } catch (e) {
        return json(res, 200, { ok: false, models: [] });
      }
    }
    if (req.method === 'POST' && p === '/start') {
      if (IS_VERCEL) {
        return json(res, 400, { error: 'Use browser WASM analysis online or download the local app for server-side jobs.' });
      }
      const b = JSON.parse(await readBody(req));
      const depth = Math.max(8, Math.min(24, parseInt(b.depth, 10) || 18));
      const explain = ['bad', 'all', 'every', 'none'].includes(b.explain) ? b.explain : 'bad';
      const provider = ['ollama', 'gemini', 'openai', 'deepseek', 'custom', 'none'].includes(b.provider) ? b.provider : 'ollama';
      const me = /^[\w.-]{0,40}$/.test(b.me || '') ? b.me || '' : '';
      const model = /^[\w.:\/-]{1,100}$/.test(b.model || '') ? b.model : '';
      const apiKey = String(b.apiKey || '').trim();
      const baseUrl = String(b.baseUrl || '').trim();
      if (typeof b.pgn !== 'string' || !/[a-hKQRBNO][a-h1-8x=O-]*/.test(b.pgn) || b.pgn.length < 10) {
        return json(res, 400, { error: 'Paste or load a PGN first.' });
      }
      const job = startJob({ pgn: b.pgn, depth, explain, provider, me, model, apiKey, baseUrl, lite: !!b.lite });
      return json(res, 200, { id: job.id });
    }
    let m;
    if (req.method === 'GET' && (m = /^\/status\/(\w+)$/.exec(p))) {
      const job = jobs[m[1]];
      if (!job) return json(res, 404, { error: 'unknown job' });
      return json(res, 200, { done: job.done, error: job.error, progress: job.progress, log: job.log.slice(-6), files: job.files });
    }
    if (req.method === 'POST' && (m = /^\/cancel\/(\w+)$/.exec(p))) {
      const job = jobs[m[1]];
      if (job && job.child && !job.done) job.child.kill();
      return json(res, 200, { ok: true });
    }
    if (req.method === 'GET' && (m = /^\/result\/(\w+)\/([\w.-]+\.html)$/.exec(p))) {
      const job = jobs[m[1]];
      if (!job || !job.files.includes(m[2])) {
        res.writeHead(404);
        return res.end('Not found');
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(fs.readFileSync(path.join(job.dir, m[2])));
    }
    res.writeHead(404);
    res.end('Not found');
  } catch (e) {
    json(res, 500, { error: e.message });
  }
});

if (!IS_VERCEL) {
  server.listen(PORT, '127.0.0.1', () => {
    console.log('Chessification running: http://localhost:' + PORT);
    console.log('Ollama: ' + OLLAMA + '   (Ctrl+C to stop)');
  });
}

module.exports = server;

const INDEX = String.raw`<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Chessification</title>
<style>
:root{
  --bg:#1c1917;--fg:#f5f5f4;--card:#292524;--muted:#a8a29e;--line:#44403c;
  --accent:#81b64c;--accent-hover:#93c95c;--warn-bg:#3b290e;--warn-fg:#fde68a;--warn-bd:#b45309
}
*{box-sizing:border-box}
html,body{height:100%;margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
.topbar{display:flex;align-items:center;justify-content:space-between;padding:12px 18px;border-bottom:1px solid var(--line);background:rgba(41,37,36,.85);backdrop-filter:blur(8px);position:sticky;top:0;z-index:20}
.brand-wrap{display:flex;align-items:center;gap:12px}
.brand{font-size:18px;font-weight:800;letter-spacing:-.01em;display:flex;align-items:center;gap:8px}
.brand span{color:var(--accent)}
button{font:inherit;padding:8px 14px;border-radius:8px;border:1px solid var(--line);background:var(--card);color:var(--fg);cursor:pointer;font-weight:600;transition:.15s}
button:hover:not(:disabled){background:#383330;border-color:#666}
button.dl-btn{background:#2f3b24;border-color:#5a8235;color:#d9f99d;font-size:13px;padding:7px 12px}
button.dl-btn:hover{background:#3b4b2c}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff;font-weight:700;width:100%;margin-top:14px;padding:11px}
button.primary:hover:not(:disabled){background:var(--accent-hover)}
button:disabled{opacity:.45;cursor:default}
.page{max-width:760px;width:100%;margin:0 auto;padding:22px 16px 64px}
h1{font-size:24px;margin:4px 0 6px}
.sub{color:var(--muted);margin:0 0 18px}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:18px;margin-bottom:14px;box-shadow:0 6px 20px rgba(0,0,0,.22)}
label{display:block;font-weight:600;font-size:13px;margin:0 0 5px}
textarea,input[type=text],input[type=password],input[type=number],select{width:100%;font:inherit;color:var(--fg);background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:9px 11px}
textarea{min-height:150px;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12.5px;resize:vertical}
.row{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:12px}
@media (max-width:560px){.row{grid-template-columns:1fr}}
.hint{color:var(--muted);font-size:12px;margin-top:4px}
.chk{display:flex;gap:8px;align-items:center;margin-top:12px;font-size:14px}.chk input{width:auto}
.warn-box{background:var(--warn-bg);color:var(--warn-fg);border:1px solid var(--warn-bd);border-radius:10px;padding:11px 13px;font-size:13px;margin-top:12px}
.bar{height:10px;background:var(--line);border-radius:99px;overflow:hidden;margin:12px 0 8px}
.bar>div{height:100%;width:3%;background:var(--accent);transition:width .3s}
.log{font:12px ui-monospace,Menlo,Consolas,monospace;color:var(--muted);white-space:pre-wrap;word-break:break-word}
.err{color:#f87171;font-weight:600}
#viewer{display:none;flex-direction:column;height:calc(100vh - 57px)}
.vtop{display:flex;gap:10px;align-items:center;padding:8px 14px;border-bottom:1px solid var(--line);background:var(--card)}
#frame{flex:1;border:0;width:100%;min-height:0}
.modal-bg{display:none;position:fixed;inset:0;background:rgba(0,0,0,.68);z-index:100;align-items:center;justify-content:center;padding:16px}
.modal{background:var(--card);border:1px solid var(--line);border-radius:14px;max-width:480px;width:100%;padding:20px;box-shadow:0 16px 40px rgba(0,0,0,.5)}
.modal h2{margin:0 0 8px;font-size:18px}
.modal p{margin:0 0 12px;font-size:13.5px;color:var(--muted)}
.modal .warn-box{margin:0 0 14px}
.modal-actions{display:flex;gap:10px;justify-content:flex-end;flex-wrap:wrap}
.credit-badge{position:fixed;left:14px;bottom:10px;background:rgba(28,25,23,.92);border:1px solid var(--line);color:var(--muted);font-size:12px;font-weight:600;padding:5px 11px;border-radius:999px;z-index:50;backdrop-filter:blur(6px)}
</style></head><body>
<div class="topbar">
 <div class="brand-wrap">
  <button class="dl-btn" id="dlOpen" title="Download Chessification">&#11015; Download</button>
  <div class="brand">&#9823; <span>Chessification</span></div>
 </div>
 <div class="hint" id="modeBadge" style="margin:0">Stockfish + Any AI</div>
</div>

<div class="page" id="setup">
 <h1>Chessification</h1>
 <p class="sub">Analyze your games with Stockfish and get coaching explanations using any local Ollama model or any cloud API key (Gemini, ChatGPT/OpenAI, DeepSeek, or custom).</p>
 <div class="card">
  <label for="pgn">Game (PGN)</label>
  <textarea id="pgn" placeholder="Paste PGN here (Chess.com: Share -> PGN) or upload a .pgn file below..."></textarea>
  <div style="margin-top:8px"><input type="file" id="file" accept=".pgn,.txt"></div>

  <div class="row">
   <div><label for="provider">AI Provider</label>
    <select id="provider">
     <option value="ollama">Ollama (Any Local Model)</option>
     <option value="gemini">Gemini API</option>
     <option value="openai">OpenAI (ChatGPT API)</option>
     <option value="deepseek">DeepSeek API</option>
     <option value="custom">Custom OpenAI-Compatible API</option>
     <option value="none">None (Stockfish ratings only)</option>
    </select>
   </div>
   <div><label for="explain">Explain Moves</label>
    <select id="explain">
     <option value="bad">Mistakes, misses &amp; blunders</option>
     <option value="all">Also inaccuracies</option>
     <option value="every">Every move (slow)</option>
     <option value="none">None, ratings only</option>
    </select>
   </div>
  </div>

  <div id="ollama-opts" class="row">
   <div>
    <label for="model">Ollama Model (any installed)</label>
    <select id="model"></select>
    <div class="hint" id="mhint">Automatically detects any installed Ollama model.</div>
   </div>
   <div>
    <label for="depth">Stockfish Depth</label>
    <input type="number" id="depth" value="18" min="8" max="24">
    <div class="hint">18 is balanced; 14–16 is faster in browser WASM.</div>
   </div>
  </div>

  <div id="cloud-opts" style="display:none">
   <div class="row">
    <div>
     <label for="apiKey">API Key</label>
     <input type="password" id="apiKey" placeholder="Paste your Gemini, OpenAI, DeepSeek, or custom API key...">
     <div class="hint">Saved locally in your browser.</div>
    </div>
    <div>
     <label for="cloudModel">Model Name (any model ID)</label>
     <input type="text" id="cloudModel" placeholder="e.g. gpt-4o-mini, deepseek-chat, gemini-2.5-flash">
     <div class="hint" id="modelHint">Type any model supported by your key.</div>
    </div>
   </div>
   <div id="baseUrlRow" class="row" style="display:none">
    <div>
     <label for="baseUrl">API Base URL</label>
     <input type="text" id="baseUrl" placeholder="https://api.openai.com/v1">
     <div class="hint">Requests go to &lt;Base URL&gt;/chat/completions.</div>
    </div>
    <div>
     <label for="cloudDepth">Stockfish Depth</label>
     <input type="number" id="cloudDepth" value="18" min="8" max="24">
     <div class="hint">Synced with Stockfish depth.</div>
    </div>
   </div>
  </div>

  <div class="row">
   <div><label for="me">Your Username (optional)</label><input type="text" id="me" placeholder="e.g. HalalModeGuy"><div class="hint">Flips board to your side &amp; labels your moves "You".</div></div>
   <div><label class="chk" style="margin-top:24px"><input type="checkbox" id="lite"><span style="font-weight:500">Fast Stockfish mode (lite)</span></label></div>
  </div>

  <div id="warn" class="warn-box" style="display:none"></div>
  <button class="primary" id="go">Analyze Game</button>
 </div>

 <div class="card" id="prog" style="display:none">
  <b id="phase">Working...</b>
  <div class="bar"><div id="fill"></div></div>
  <div class="log" id="plog"></div>
  <div style="margin-top:10px"><button id="cancel">Cancel</button></div>
 </div>
</div>

<div id="viewer">
 <div class="vtop"><button id="again">&#8592; New game</button><select id="games" style="display:none;width:auto"></select></div>
 <iframe id="frame" title="Chessification Board"></iframe>
</div>

<div class="modal-bg" id="dlModal">
 <div class="modal">
  <h2>Download Chessification</h2>
  <p>Run Chessification on your computer with local Stockfish analysis.</p>
  <div class="warn-box">
   <b>Offline AI Notice:</b> Chessification only works offline if you have an AI installed with <b>Ollama</b> (for example, <code>ollama pull llama3.2</code> or any model you prefer). Otherwise, use an API key when online.
  </div>
  <div class="modal-actions">
   <button id="dlClose">Close</button>
   <button class="primary" id="dlConfirm" style="width:auto;margin:0">Continue to Download</button>
  </div>
 </div>
</div>

<div class="credit-badge">Project by Mostafa Adel</div>

<script type="module">
import { Chess } from 'https://esm.sh/chess.js@1.4.0';

var $ = function(i){ return document.getElementById(i); };
var isOnlineHosted = !/^(localhost|127\.0\.0\.1)$/i.test(window.location.hostname);
var jobId = null, timer = null, browserCancelled = false, activeBrowserEngine = null;

var PRESET_MODELS = {
  gemini: 'gemini-2.5-flash',
  openai: 'gpt-4o-mini',
  deepseek: 'deepseek-chat',
  custom: 'gpt-4o-mini'
};
var PRESET_URLS = {
  openai: 'https://api.openai.com/v1',
  deepseek: 'https://api.deepseek.com',
  custom: 'https://api.openai.com/v1'
};

function syncProviderUI() {
  var prov = $('provider').value;
  var isOllama = prov === 'ollama';
  var isCloud = prov === 'gemini' || prov === 'openai' || prov === 'deepseek' || prov === 'custom';
  $('ollama-opts').style.display = isOllama ? 'grid' : 'none';
  $('cloud-opts').style.display = isCloud ? 'block' : 'none';
  $('baseUrlRow').style.display = (prov === 'custom' || prov === 'openai' || prov === 'deepseek') ? 'grid' : 'none';
  if (isCloud) {
    if (!$('cloudModel').value) $('cloudModel').value = PRESET_MODELS[prov] || '';
    if (!$('baseUrl').value && PRESET_URLS[prov]) $('baseUrl').value = PRESET_URLS[prov];
  }
}

try {
  if (localStorage.getItem('cr_me')) $('me').value = localStorage.getItem('cr_me');
  if (localStorage.getItem('cr_prov')) $('provider').value = localStorage.getItem('cr_prov');
  if (localStorage.getItem('cr_apikey')) $('apiKey').value = localStorage.getItem('cr_apikey');
  if (localStorage.getItem('cr_model')) $('cloudModel').value = localStorage.getItem('cr_model');
  if (localStorage.getItem('cr_baseurl')) $('baseUrl').value = localStorage.getItem('cr_baseurl');
} catch (e) {}

if (isOnlineHosted && !localStorage.getItem('cr_prov')) {
  $('provider').value = 'gemini';
}
syncProviderUI();

$('provider').onchange = function() {
  var p = this.value;
  if (PRESET_MODELS[p]) $('cloudModel').value = PRESET_MODELS[p];
  if (PRESET_URLS[p]) $('baseUrl').value = PRESET_URLS[p];
  syncProviderUI();
};

$('depth').oninput = function(){ $('cloudDepth').value = this.value; };
$('cloudDepth').oninput = function(){ $('depth').value = this.value; };

async function detectOllamaModels() {
  var endpoints = ['http://localhost:11434/api/tags', '/models'];
  for (var i = 0; i < endpoints.length; i++) {
    try {
      var r = await fetch(endpoints[i], { signal: AbortSignal.timeout(2500) });
      if (!r.ok) continue;
      var j = await r.json();
      var models = Array.isArray(j.models)
        ? j.models.map(function(m){ return typeof m === 'string' ? m : m.name; }).filter(Boolean)
        : [];
      if (models.length) {
        var sel = $('model');
        var saved = '';
        try { saved = localStorage.getItem('cr_ollama_model') || ''; } catch (e) {}
        sel.innerHTML = models.map(function(n){ return '<option value="' + n + '">' + n + '</option>'; }).join('');
        sel.value = models.indexOf(saved) !== -1 ? saved : models[0];
        $('warn').style.display = 'none';
        return;
      }
    } catch (e) {}
  }
  $('model').innerHTML = '<option value="llama3.2">llama3.2 (Ollama not detected)</option>';
  if ($('provider').value === 'ollama') {
    $('warn').style.display = 'block';
    $('warn').textContent = 'Offline AI Notice: Ollama was not detected. Install Ollama and pull any model (e.g. ollama pull llama3.2), or switch AI Provider to Gemini / OpenAI / DeepSeek.';
  }
}
detectOllamaModels();

$('file').onchange = function(){
  var f = this.files[0];
  if (!f) return;
  var r = new FileReader();
  r.onload = function(){ $('pgn').value = r.result; };
  r.readAsText(f);
};

$('dlOpen').onclick = function(){ $('dlModal').style.display = 'flex'; };
$('dlClose').onclick = function(){ $('dlModal').style.display = 'none'; };
$('dlConfirm').onclick = function(){
  $('dlModal').style.display = 'none';
  alert('Run locally with Node.js (node server.js), build a standalone Windows .exe via Node SEA, or link your GitHub release download here.');
};

function show(id, on){ $(id).style.display = on ? 'block' : 'none'; }
function setProgress(line){
  var m = /(analysing position|re-checking deeper|explaining)[^0-9]*?(\d+)\/(\d+)/.exec(line || '');
  if (m) {
    var a = +m[2], b = +m[3] || 1;
    var label = m[1] === 'explaining' ? 'AI is explaining moves ' : 'Stockfish WASM analysing ';
    var pct = m[1] === 'explaining' ? (75 + 25 * a / b) : (75 * a / b);
    $('phase').textContent = label + a + ' / ' + b;
    $('fill').style.width = pct + '%';
  } else if (line) {
    $('phase').textContent = line.slice(0, 95);
  }
}

// ---------- Browser WASM Stockfish + Multi-Provider AI ----------
function createBrowserStockfish() {
  var worker = new Worker('/sf-worker.js');
  var listener = null;
  worker.onmessage = function(e) {
    if (e.data && e.data.type === 'uci' && listener) listener(e.data.line);
  };
  function send(cmd) { worker.postMessage({ type: 'cmd', cmd: cmd }); }
  function waitFor(cmd, re) {
    return new Promise(function(resolve) {
      listener = function(line) { if (re.test(line)) { listener = null; resolve(); } };
      send(cmd);
    });
  }
  function analyzeFen(fen, depth) {
    return new Promise(function(resolve) {
      var lines = {};
      listener = function(line) {
        if (line.startsWith('info') && line.includes(' pv ') && !/bound/.test(line)) {
          var sc = / score (cp|mate) (-?\d+)/.exec(line);
          if (!sc) return;
          var mpv = +((/ multipv (\d+)/.exec(line) || [0, 1])[1]);
          lines[mpv] = { kind: sc[1], val: +sc[2], pv: line.split(' pv ')[1].trim().split(' ') };
        } else if (line.startsWith('bestmove')) {
          listener = null;
          resolve({ lines: lines, best: line.split(' ')[1] });
        }
      };
      send('position fen ' + fen);
      send('go depth ' + depth);
    });
  }
  function terminate() {
    listener = null;
    worker.postMessage({ type: 'terminate' });
  }
  return { send: send, waitFor: waitFor, analyzeFen: analyzeFen, terminate: terminate };
}

async function explainMoveBrowser(facts, opts) {
  var sys = 'You are Chessification\'s friendly chess coach explaining a move to a beginner (about 400 rating). Use ONLY the given facts. Write 2 to 4 short sentences in plain language. No headings or bullet points.';
  if (opts.provider === 'gemini') {
    var url = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(opts.model) + ':generateContent';
    var res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': opts.apiKey },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: sys }] },
        contents: [{ role: 'user', parts: [{ text: facts }] }],
        generationConfig: { temperature: 0.2, maxOutputTokens: 280 }
      })
    });
    if (!res.ok) throw new Error('Gemini HTTP ' + res.status);
    var j = await res.json();
    return (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts && j.candidates[0].content.parts[0] && j.candidates[0].content.parts[0].text || '').trim();
  }

  if (opts.provider === 'openai' || opts.provider === 'deepseek' || opts.provider === 'custom') {
    var rootUrl = (opts.baseUrl || PRESET_URLS[opts.provider] || 'https://api.openai.com/v1').replace(/\/$/, '');
    var res2 = await fetch(rootUrl + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + opts.apiKey },
      body: JSON.stringify({
        model: opts.model,
        temperature: 0.2,
        max_tokens: 280,
        messages: [{ role: 'system', content: sys }, { role: 'user', content: facts }]
      })
    });
    if (!res2.ok) throw new Error(opts.provider + ' HTTP ' + res2.status);
    var j2 = await res2.json();
    return ((j2.choices && j2.choices[0] && j2.choices[0].message && j2.choices[0].message.content) || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
  }

  var res3 = await fetch('http://localhost:11434/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: opts.model,
      stream: false,
      think: false,
      options: { temperature: 0.2, num_ctx: 2048 },
      messages: [{ role: 'system', content: sys }, { role: 'user', content: facts }]
    })
  });
  if (!res3.ok) throw new Error('Ollama HTTP ' + res3.status);
  var j3 = await res3.json();
  return ((j3.message && j3.message.content) || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
}

function buildReviewHtmlBrowser(data) {
  var json = JSON.stringify(data).replace(/</g, '\\u003c');
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Chessification Review</title><style>' +
    'body{margin:0;background:#262421;color:#f5f5f4;font:15px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;padding:18px}' +
    '.wrap{max-width:840px;margin:0 auto}.card{background:#302e2b;border:1px solid #423f3a;border-radius:12px;padding:16px;margin-bottom:14px}' +
    'table{width:100%;border-collapse:collapse;font-size:13px}th,td{padding:6px 8px;border-bottom:1px solid #423f3a;text-align:left}' +
    '.credit{position:fixed;left:14px;bottom:10px;background:#1c1917;border:1px solid #44403c;color:#a8a29e;font-size:12px;padding:5px 11px;border-radius:999px}' +
    '</style></head><body><div class="wrap" id="app"></div><div class="credit">Project by Mostafa Adel</div>' +
    '<script type="application/json" id="d">' + json + '<\/script><script>' +
    'var D=JSON.parse(document.getElementById("d").textContent);' +
    'var rows=D.moves.map(function(m){return "<tr><td>"+m.no+"</td><td>"+(m.mover==="w"?"White":"Black")+"</td><td><b>"+m.san+"</b></td><td>"+m.cls+"</td><td>"+m.evText+"</td><td>"+m.bestSan+"</td><td>"+(m.why||"")+"</td></tr>";}).join("");' +
    'document.getElementById("app").innerHTML="<div class=\\"card\\"><h2>"+D.meta.white+" vs "+D.meta.black+" ("+(D.meta.result||"?")+")</h2><p style=\\"color:#a8a29e\\">"+D.meta.engine+(D.meta.model?" &middot; "+D.meta.model:"")+"</p></div>" + ' +
    '"<div class=\\"card\\"><table><thead><tr><th>#</th><th>Side</th><th>Move</th><th>Rating</th><th>Eval</th><th>Best</th><th>Coach Note</th></tr></thead><tbody>"+rows+"</tbody></table></div>";' +
    '<\/script></body></html>';
}

async function runBrowserReview(opts) {
  browserCancelled = false;
  var games = opts.pgn.split(/\n\s*\n(?=\[Event )/).map(function(s){ return s.trim(); }).filter(Boolean);
  if (!games.length) throw new Error('Paste or load a PGN first.');

  var W = function(cp){ return 1 / (1 + Math.exp(-0.00368208 * cp)); };
  var cpOf = function(l){ return l.kind === 'mate' ? Math.sign(l.val) * 10000 : l.val; };
  var NAME = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };
  var ORDER = ['Great', 'Best', 'Excellent', 'Good', 'Inaccuracy', 'Mistake', 'Miss', 'Blunder'];

  var sf = createBrowserStockfish();
  activeBrowserEngine = sf;
  var htmlBlobs = [];

  try {
    setProgress('analysing position 0/1');
    await sf.waitFor('uci', /uciok/);
    sf.send('setoption name MultiPV value 2');
    await sf.waitFor('isready', /readyok/);

    for (var gIdx = 0; gIdx < games.length; gIdx++) {
      if (browserCancelled) break;
      var chess = new Chess();
      chess.loadPgn(games[gIdx]);
      var headers = chess.headers ? chess.headers() : (chess.getHeaders ? chess.getHeaders() : {});
      var moves = chess.history({ verbose: true });
      if (!moves.length) continue;

      var fens = [moves[0].before].concat(moves.map(function(m){ return m.after; }));
      sf.send('ucinewgame');
      await sf.waitFor('isready', /readyok/);

      var analyses = [];
      for (var i = 0; i < fens.length; i++) {
        if (browserCancelled) break;
        setProgress('analysing position ' + i + '/' + (fens.length - 1));
        var pos = new Chess(fens[i]);
        if (pos.isGameOver()) {
          analyses.push({ terminal: true, checkmate: pos.isCheckmate() });
        } else {
          analyses.push(await sf.analyzeFen(fens[i], opts.depth));
        }
      }
      if (browserCancelled) break;

      var rows = [];
      for (var i = 0; i < moves.length; i++) {
        var m = moves[i], A = analyses[i], B = analyses[i + 1], mover = m.color;
        var played = m.from + m.to + (m.promotion || '');
        var bestLineObj = (A.lines && A.lines[1]) || { kind: 'cp', val: 0, pv: [] };
        var epBest = W(cpOf(bestLineObj));
        var isBest = played === A.best;
        var epAfter = B.terminal ? (B.checkmate ? 1 : 0.5) : (1 - W(cpOf((B.lines && B.lines[1]) || { kind: 'cp', val: 0 })));
        var loss = isBest ? 0 : Math.max(0, epBest - epAfter);

        var cls;
        if (loss > 0.20) cls = 'Blunder';
        else if (loss > 0.10) cls = 'Mistake';
        else if (loss > 0.05) cls = 'Inaccuracy';
        else if (loss > 0.02) cls = 'Good';
        else if (loss > 0 && !isBest) cls = 'Excellent';
        else cls = 'Best';

        var evAfter = B.terminal
          ? (B.checkmate ? 'mate' : '0.00')
          : (((mover === 'w' ? -1 : 1) * cpOf((B.lines && B.lines[1]) || { kind: 'cp', val: 0 })) / 100).toFixed(2);

        rows.push({
          no: Math.floor(i / 2) + 1,
          mover: mover,
          san: m.san,
          cls: cls,
          bestSan: A.best || '',
          evText: evAfter,
          why: '',
          facts: 'Move ' + (Math.floor(i / 2) + 1) + ' by ' + (mover === 'w' ? 'White' : 'Black') + ': played ' + m.san + ' (' + (NAME[m.piece] || m.piece) + ' from ' + m.from + ' to ' + m.to + '), rated ' + cls + '. Engine best: ' + (A.best || '') + '. Win chance lost: ' + (loss * 100).toFixed(1) + '%.'
        });
      }

      var wantCls = opts.explain === 'every' ? ORDER : opts.explain === 'all' ? ['Inaccuracy', 'Mistake', 'Miss', 'Blunder'] : opts.explain === 'bad' ? ['Mistake', 'Miss', 'Blunder'] : [];
      var canExplain = wantCls.length && opts.provider !== 'none' && (opts.provider === 'ollama' || !!opts.apiKey);
      var todo = canExplain ? rows.filter(function(r){ return wantCls.indexOf(r.cls) !== -1; }) : [];

      for (var k = 0; k < todo.length; k++) {
        if (browserCancelled) break;
        setProgress('explaining ' + (k + 1) + '/' + todo.length);
        try {
          todo[k].why = await explainMoveBrowser(todo[k].facts, opts);
        } catch (err) {
          todo[k].why = '(Explanation error: ' + err.message + ')';
        }
        if (opts.provider !== 'ollama' && k + 1 < todo.length) {
          await new Promise(function(r){ setTimeout(r, 1200); });
        }
      }

      var html = buildReviewHtmlBrowser({
        meta: {
          white: headers.White || 'White',
          black: headers.Black || 'Black',
          result: headers.Result || '',
          engine: 'Stockfish WASM (depth ' + opts.depth + ')',
          model: todo.length ? (opts.provider + ':' + opts.model) : ''
        },
        moves: rows
      });
      htmlBlobs.push(URL.createObjectURL(new Blob([html], { type: 'text/html' })));
    }
  } finally {
    sf.terminate();
    activeBrowserEngine = null;
  }
  return htmlBlobs;
}

$('go').onclick = async function() {
  var prov = $('provider').value;
  var chosenModel = prov === 'ollama' ? $('model').value : ($('cloudModel').value.trim() || PRESET_MODELS[prov] || 'gpt-4o-mini');
  var baseUrl = $('baseUrl').value.trim() || PRESET_URLS[prov] || '';
  var apiKey = $('apiKey').value.trim();

  try {
    localStorage.setItem('cr_me', $('me').value);
    localStorage.setItem('cr_prov', prov);
    localStorage.setItem('cr_apikey', apiKey);
    localStorage.setItem('cr_model', chosenModel);
    localStorage.setItem('cr_baseurl', baseUrl);
    if (prov === 'ollama') localStorage.setItem('cr_ollama_model', chosenModel);
  } catch (e) {}

  var payload = {
    pgn: $('pgn').value,
    me: $('me').value.trim(),
    provider: prov,
    model: chosenModel,
    apiKey: apiKey,
    baseUrl: baseUrl,
    depth: $('depth').value,
    explain: $('explain').value,
    lite: $('lite').checked
  };

  $('go').disabled = true;
  show('prog', true);
  $('fill').style.width = '3%';
  $('plog').textContent = '';
  $('phase').textContent = 'Starting Stockfish...';

  if (isOnlineHosted) {
    try {
      var urls = await runBrowserReview(payload);
      $('go').disabled = false;
      show('prog', false);
      if (!urls.length) { alert('No game could be analysed.'); return; }
      $('setup').style.display = 'none';
      $('viewer').style.display = 'flex';
      var g = $('games');
      g.innerHTML = urls.map(function(u, i){ return '<option value="' + u + '">Game ' + (i + 1) + ' of ' + urls.length + '</option>'; }).join('');
      g.style.display = urls.length > 1 ? 'inline-block' : 'none';
      g.onchange = function(){ $('frame').src = g.value; };
      $('frame').src = urls[0];
    } catch (e) {
      $('go').disabled = false;
      $('phase').innerHTML = '<span class="err">' + e.message + '</span>';
    }
    return;
  }

  fetch('/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  })
    .then(function(r){ return r.json(); })
    .then(function(j){
      if (j.error) { alert(j.error); $('go').disabled = false; show('prog', false); return; }
      jobId = j.id;
      timer = setInterval(poll, 700);
    })
    .catch(function(e){ alert('Error: ' + e.message); $('go').disabled = false; });
};

function poll() {
  fetch('/status/' + jobId)
    .then(function(r){ return r.json(); })
    .then(function(s){
      setProgress(s.progress);
      $('plog').textContent = (s.log || []).join('\n');
      if (!s.done) return;
      clearInterval(timer);
      $('go').disabled = false;
      if (!s.files.length) {
        show('prog', true);
        $('phase').innerHTML = '<span class="err">' + (s.error || 'Failed') + '</span>';
        return;
      }
      show('prog', false);
      $('setup').style.display = 'none';
      $('viewer').style.display = 'flex';
      var g = $('games');
      g.innerHTML = s.files.map(function(f, i){ return '<option value="/result/' + jobId + '/' + f + '">Game ' + (i + 1) + ' of ' + s.files.length + '</option>'; }).join('');
      g.style.display = s.files.length > 1 ? 'inline-block' : 'none';
      g.onchange = function(){ $('frame').src = g.value; };
      $('frame').src = '/result/' + jobId + '/' + s.files[0];
    });
}

$('again').onclick = function() {
  $('viewer').style.display = 'none';
  $('setup').style.display = 'block';
  $('frame').src = 'about:blank';
};

$('cancel').onclick = function() {
  browserCancelled = true;
  if (activeBrowserEngine) activeBrowserEngine.terminate();
  if (jobId) fetch('/cancel/' + jobId, { method: 'POST' });
  clearInterval(timer);
  show('prog', false);
  $('go').disabled = false;
};
</script></body></html>`;