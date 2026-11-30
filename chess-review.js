#!/usr/bin/env node
/*
 * chess-review.js
 * Chessification — Stockfish + Ollama / Gemini API game reviewer.
 */
const fs = require('fs');
const path = require('path');
const { Chess } = require('chess.js');

const httpFetch = globalThis.fetch;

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
  console.error('Usage: node chess-review.js game.pgn [--depth 18] [--deep 22] [--provider ollama|gemini|none] [--model NAME] [--api-key KEY] [--explain bad|all|every|none] [--lite] [--me NAME]');
  process.exit(1);
}
const DEPTH = parseInt(opt('depth', '18'), 10);
const PROVIDER = String(opt('provider', 'ollama')).toLowerCase();
const MODEL = opt('model', PROVIDER === 'gemini' ? 'gemini-3.8-flash' : 'qwen3:8b');
const API_KEY = String(opt('api-key', process.env.GEMINI_API_KEY || '')).trim();
let EXPLAIN = opt('explain', 'bad');
const ME = String(opt('me', ''));
const OLLAMA = String(opt('ollama', process.env.OLLAMA_URL || 'http://localhost:11434')).replace(/\/$/, '');
const ENGINE_KIND = opt('lite', false) ? 'lite-single' : 'single';

// ---------- rating settings ----------
const CFG = {
  BLUNDER: 0.20, MISTAKE: 0.10, INACCURACY: 0.05, GOOD: 0.02,
  GREAT_GAP: 0.10,
  MISS_PREV: 0.10, MISS_LOSS: 0.10, MISS_SWING: 0.25,
  BOOK_PLIES: 5, BOOK_MAX_LOSS: 0.20,
  RECHECK_MIN: 0.02, RECHECK_MAX: 0.30, RECHECK_LIMIT: 24,
};
const DEEP_OPT = parseInt(opt('deep', '22'), 10);
const DEEP = Number.isFinite(DEEP_OPT) ? DEEP_OPT : 22;

// ---------- chess & board-reading helpers ----------
const VAL = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
const NAME = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };
const W = cp => 1 / (1 + Math.exp(-0.00368208 * cp));
const cpOf = l => (l.kind === 'mate' ? Math.sign(l.val) * 10000 : l.val);
const other = c => (c === 'w' ? 'b' : 'w');
const sideName = c => (c === 'w' ? 'White' : 'Black');

function describeBoard(fen) {
  const c = new Chess(fen);
  const board = c.board();
  const whitePieces = [];
  const blackPieces = [];
  const files = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  for (let r = 0; r < 8; r++) {
    const rank = 8 - r;
    for (let col = 0; col < 8; col++) {
      const sqObj = board[r][col];
      if (!sqObj) continue;
      const label = `${NAME[sqObj.type]} on ${files[col]}${rank}`;
      if (sqObj.color === 'w') whitePieces.push(label);
      else blackPieces.push(label);
    }
  }
  return `White pieces: ${whitePieces.join(', ') || 'none'}. Black pieces: ${blackPieces.join(', ') || 'none'}.`;
}

function material(chess, color) {
  let s = 0;
  for (const row of chess.board()) for (const sq of row) if (sq && sq.color === color) s += VAL[sq.type];
  return s;
}
const matDiff = (chess, color) => material(chess, color) - material(chess, other(color));

function uciToMove(u) {
  return { from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] };
}
function pvToSan(fen, pv, n) {
  const c = new Chess(fen);
  const out = [];
  for (const u of pv.slice(0, n)) {
    try { out.push(c.move(uciToMove(u)).san); } catch (e) { break; }
  }
  return out;
}
function matAfterLine(fen, pv, n, mover) {
  const c = new Chess(fen);
  const k = Math.min(n, pv.length) - (Math.min(n, pv.length) % 2);
  for (let i = 0; i < k; i++) { try { c.move(uciToMove(pv[i])); } catch (e) { break; } }
  return matDiff(c, mover);
}
const signed = v => (v >= 0 ? '+' : '') + v;

function evText(line, flip) {
  const v = flip ? -line.val : line.val;
  if (line.kind === 'mate') return v > 0 ? `forced mate in ${Math.abs(v)} for the player who moved` : `the player who moved gets mated in ${Math.abs(v)}`;
  return (v >= 0 ? '+' : '') + (v / 100).toFixed(2);
}
function evWhite(line, turn) {
  const v = turn === 'w' ? line.val : -line.val;
  if (line.kind === 'mate') return (v > 0 ? '+M' : '-M') + Math.abs(v);
  return (v >= 0 ? '+' : '') + (v / 100).toFixed(2);
}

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

// ---------- AI Explanation (Ollama & Gemini API) ----------
const SYSTEM = `You are Chessification's friendly chess coach explaining a chess engine's verdict to a beginner (about 400 rating).
Rules:
- Use ONLY the facts and piece positions you are given. Never invent moves, captures, checks, or threats.
- Always match the exact piece name (pawn, knight, bishop, rook, queen, king) and square from the provided facts and piece map.
- Only mention moves that appear in the facts, written as given.
- Evaluation scale: +1.00 is about one pawn ahead, above +3 is clearly winning, 0.00 is equal. Positive is good for the player who moved.
- If the move was a bad one: write 3 or 4 short sentences in plain language saying what the played move allowed or missed, what the better move does instead, and one takeaway to remember.
- If the move was a good one: write 2 or 3 short sentences saying why it works using only the facts given.
- No headings, no bullet points.`;

async function providerReadyCheck() {
  if (PROVIDER === 'none') return false;
  if (PROVIDER === 'gemini') {
    if (!API_KEY) {
      console.error('! Gemini provider selected, but no API key was provided. Continuing without explanations.');
      return false;
    }
    return true;
  }
  try {
    const r = await httpFetch(OLLAMA + '/api/tags', { signal: AbortSignal.timeout(5000) });
    const j = await r.json();
    const names = (j.models || []).map(m => m.name);
    if (!names.some(n => n === MODEL || n.startsWith(MODEL + ':') || n === MODEL + ':latest')) {
      console.error(`! Ollama is running but model "${MODEL}" is not installed. Run: ollama pull ${MODEL}`);
      return false;
    }
    return true;
  } catch (e) {
    console.error(`! Cannot reach Ollama at ${OLLAMA}. Start Ollama or choose Gemini API. Continuing without explanations.`);
    return false;
  }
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
    if (!res.ok) {
      const t = await res.text();
      throw new Error(`Gemini HTTP ${res.status}: ${t.slice(0, 160)}`);
    }
    const j = await res.json();
    return (j.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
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

// ---------- review one game ----------
const ORDER = ['Great', 'Best', 'Excellent', 'Good', 'Book', 'Inaccuracy', 'Mistake', 'Miss', 'Blunder'];

async function review(pgnText, label) {
  const g = new Chess();
  g.loadPgn(pgnText);
  const H = g.getHeaders();
  const moves = g.history({ verbose: true });
  if (!moves.length) return null;
  const fens = [moves[0].before, ...moves.map(m => m.after)];

  send('ucinewgame');
  await waitFor('isready', /readyok/);

  console.log(`\n== ${label}: ${H.White || 'White'} vs ${H.Black || 'Black'} (${moves.length} plies) ==`);
  const t0 = Date.now();
  const res = [];
  for (let i = 0; i < fens.length; i++) {
    const c = new Chess(fens[i]);
    if (c.isGameOver()) res.push({ terminal: true, checkmate: c.isCheckmate() });
    else res.push(await analyze(fens[i]));
    if (i % 10 === 0 || i === fens.length - 1) {
      process.stdout.write(`\r  analysing position ${i}/${fens.length - 1}  (${((Date.now() - t0) / 1000).toFixed(0)}s)   `);
    }
  }
  process.stdout.write('\n');

  const scoreMove = (i, A, B) => {
    const m = moves[i];
    const played = m.from + m.to + (m.promotion || '');
    const epBest = W(cpOf(A.lines[1]));
    const gap = A.lines[2] ? epBest - W(cpOf(A.lines[2])) : 0;
    const isBest = played === A.best;
    const epAfter = B.terminal ? (B.checkmate ? 1 : 0.5) : 1 - W(cpOf(B.lines[1]));
    return { A, B, epBest, gap, isBest, loss: isBest ? 0 : Math.max(0, epBest - epAfter) };
  };
  const scores = moves.map((m, i) => scoreMove(i, res[i], res[i + 1]));

  if (DEEP > DEPTH) {
    const cand = scores.map((s, i) => ({ s, i }))
      .filter(x => !x.s.isBest && !x.s.B.terminal && x.s.loss >= CFG.RECHECK_MIN && x.s.loss <= CFG.RECHECK_MAX)
      .sort((a, b) => b.s.loss - a.s.loss).slice(0, CFG.RECHECK_LIMIT)
      .sort((a, b) => a.i - b.i);
    const deepCache = {};
    const deepAt = async k => {
      if (!deepCache[k]) { send('ucinewgame'); await waitFor('isready', /readyok/); deepCache[k] = await analyze(fens[k], DEEP); }
      return deepCache[k];
    };
    for (let n = 0; n < cand.length; n++) {
      const i = cand[n].i;
      process.stdout.write(`\r  re-checking deeper (depth ${DEEP}) ${n + 1}/${cand.length}: ${Math.floor(i / 2) + 1}${moves[i].color === 'w' ? '.' : '...'} ${moves[i].san}            `);
      scores[i] = scoreMove(i, await deepAt(i), await deepAt(i + 1));
    }
    if (cand.length) process.stdout.write('\n');
  }

  const rows = [];
  for (let i = 0; i < moves.length; i++) {
    const m = moves[i], mover = m.color, { A, B, gap, isBest, loss, epBest } = scores[i];
    const prevLoss = i > 0 ? rows[i - 1].loss : 0;
    const legal = new Chess(fens[i]).moves().length;

    let cls;
    if (i < CFG.BOOK_PLIES && loss <= CFG.BOOK_MAX_LOSS) cls = 'Book';
    else if (loss > CFG.BLUNDER) cls = 'Blunder';
    else if (loss > CFG.MISTAKE) cls = 'Mistake';
    else if (loss > CFG.INACCURACY) cls = 'Inaccuracy';
    else if (loss > CFG.GOOD) cls = 'Good';
    else if (loss > 0 && !isBest) cls = 'Excellent';
    else cls = 'Best';

    if ((cls === 'Blunder' || cls === 'Mistake') && (
      (prevLoss >= CFG.MISS_PREV && loss > CFG.MISS_LOSS) ||
      (loss > CFG.BLUNDER && epBest - (1 - loss) >= CFG.MISS_SWING)
    )) {
      cls = 'Miss';
    }
    if (cls === 'Best' && legal > 1 && isBest && gap >= CFG.GREAT_GAP && epBest < 0.97) cls = 'Great';

    const bestSan = pvToSan(fens[i], [A.best], 1)[0] || A.best;
    const evAfter = B.terminal ? (B.checkmate ? 'mate' : '0.00 (draw)') : evWhite(B.lines[1], mover === 'w' ? 'b' : 'w');

    rows.push({
      i, no: Math.floor(i / 2) + 1, mover, san: m.san, cls, loss, gap, isBest, bestSan, A, B, m,
      evAfter, fenBefore: fens[i], fenAfter: fens[i + 1],
      boardBefore: describeBoard(fens[i]),
      boardAfter: describeBoard(fens[i + 1]),
    });
  }

  const wantCls = EXPLAIN === 'every' ? ORDER : EXPLAIN === 'all' ? ['Inaccuracy', 'Mistake', 'Miss', 'Blunder'] : EXPLAIN === 'bad' ? ['Mistake', 'Miss', 'Blunder'] : [];
  const todo = rows.filter(r => wantCls.includes(r.cls));
  for (let k = 0; k < todo.length; k++) {
    const r = todo[k];
    process.stdout.write(`\r  explaining ${k + 1}/${todo.length}: ${r.no}${r.mover === 'w' ? '.' : '...'} ${r.san}            `);
    const moverName = sideName(r.mover);
    const oppName = sideName(other(r.mover));
    const movedPiece = NAME[r.m.piece] || 'piece';
    const bestLine = pvToSan(r.fenBefore, r.A.lines[1].pv, 6);
    const afterLine = r.B.terminal ? [] : pvToSan(r.fenAfter, r.B.lines[1].pv, 6);
    const matNow = matDiff(new Chess(r.fenBefore), r.mover);
    const matBest = matAfterLine(r.fenBefore, r.A.lines[1].pv, 6, r.mover);
    const matPlayed = r.B.terminal ? matNow : matAfterLine(r.fenAfter, r.B.lines[1].pv, 6, r.mover);
    const captured = r.m.captured ? NAME[r.m.captured] : null;

    const facts = [
      `Move ${r.no} by ${moverName}: ${moverName} moves ${movedPiece} from ${r.m.from} to ${r.m.to} (${r.san}), rated ${r.cls}.`,
      `Board before move: ${r.boardBefore}`,
      captured
        ? `Capture fact: ${moverName}'s ${movedPiece} captures ${oppName}'s ${captured} on ${r.m.to}${r.m.san.includes('+') ? ' and gives check' : ''}.`
        : `Capture fact: ${moverName} does NOT capture any piece on this move${r.m.san.includes('+') ? ' (gives check)' : ''}.`,
      `Board after move: ${r.boardAfter}`,
      `Engine evaluation for ${moverName} with best play: ${evText(r.A.lines[1], false)}`,
      `Engine evaluation for ${moverName} after ${r.san}: ${r.B.terminal ? (r.B.checkmate ? 'checkmate' : '0.00 (game drawn)') : evText(r.B.lines[1], true)}`,
      `Engine's best move: ${r.bestSan}. Engine's best line: ${bestLine.join(' ')}.`,
      r.B.terminal ? `The played move ended the game.` : `Expected reply sequence after ${r.san}: ${afterLine.join(' ')}.`,
      `Material balance for ${moverName} (pawn units, positive = ahead): now ${signed(matNow)}; after best line ${signed(matBest)}; after played line ${signed(matPlayed)}.`,
      ['Inaccuracy', 'Mistake', 'Miss', 'Blunder'].includes(r.cls)
        ? 'Task: explain why this was a bad move and what the better move does.'
        : 'Task: this was a good move. Explain why it works.',
    ].join('\n');

    try {
      r.why = await explain(facts);
      if (PROVIDER === 'gemini' && k + 1 < todo.length) {
        await new Promise(resolve => setTimeout(resolve, 4000));
      }
    } catch (e) {
      r.why = `(explanation failed: ${e.message})`;
    }
  }
  if (todo.length) process.stdout.write('\n');

  const count = { w: {}, b: {} };
  for (const c of 'wb') for (const k of ORDER) count[c][k] = 0;
  for (const r of rows) count[r.mover][r.cls]++;

  const out = [];
  out.push(`# Chessification Review: ${H.White || 'White'} vs ${H.Black || 'Black'}`);
  out.push(`Result: ${H.Result || '?'} | Engine: Stockfish (${ENGINE_KIND}, depth ${DEPTH}${DEEP > DEPTH ? ', deep re-check ' + DEEP : ''}) | Explanations: ${wantCls.length ? MODEL : 'off'}\n`);
  out.push(`| Rating | ${H.White || 'White'} | ${H.Black || 'Black'} |\n|---|---|---|`);
  for (const k of ORDER) out.push(`| ${k} | ${count.w[k]} | ${count.b[k]} |`);
  out.push('\n## All moves\n');
  out.push('| # | Side | Move | Rating | Eval after (White view) | Engine best |\n|---|---|---|---|---|---|');
  for (const r of rows) out.push(`| ${r.no} | ${sideName(r.mover)} | ${r.san} | ${r.cls} | ${r.evAfter} | ${r.isBest ? '(played)' : r.bestSan} |`);
  const withWhy = rows.filter(r => r.why);
  if (withWhy.length) {
    out.push('\n## Move explanations\n');
    for (const r of withWhy) {
      out.push(`### ${r.no}${r.mover === 'w' ? '.' : '...'} ${r.san} - ${r.cls} (${sideName(r.mover)})`);
      out.push(`Better was **${r.bestSan}**.\n`);
      out.push(r.why + '\n');
    }
  }
  const outFile = path.join(path.dirname(path.resolve(file)), path.basename(file).replace(/\.pgn$/i, '') + `-${label}-review.md`);
  fs.writeFileSync(outFile, out.join('\n'));

  const data = {
    meta: {
      white: H.White || 'White', black: H.Black || 'Black', result: H.Result || '',
      engine: `Stockfish ${ENGINE_KIND}, depth ${DEPTH}${DEEP > DEPTH ? ' + deep re-check ' + DEEP : ''}`,
      model: wantCls.length ? MODEL : '',
      provider: PROVIDER,
      ollamaUrl: OLLAMA,
      me: ME,
      flip: !!ME && String(H.Black || '').toLowerCase() === ME.toLowerCase(),
    },
    start: fens[0],
    startCp: whiteCpOf(res[0], fens[0]),
    counts: count,
    order: ORDER,
    moves: rows.map(r => ({
      no: r.no, mover: r.mover, piece: r.m.piece, pieceName: NAME[r.m.piece] || r.m.piece,
      san: r.san, cls: r.cls, loss: +r.loss.toFixed(3), isBest: r.isBest,
      from: r.m.from, to: r.m.to, bestFrom: r.A.best.slice(0, 2), bestTo: r.A.best.slice(2, 4),
      capturedPiece: r.m.captured ? NAME[r.m.captured] : null,
      captured: !!r.m.captured, flags: r.m.flags || '', promotion: r.m.promotion || '',
      isCheck: r.san.includes('+') || r.san.includes('#'), isGameOver: !!r.B.terminal,
      bestSan: r.bestSan, bestLine: pvToSan(r.fenBefore, r.A.lines[1].pv, 5).join(' '),
      evText: r.evAfter, cp: whiteCpOf(r.B, fens[r.i + 1]),
      fenBefore: r.fenBefore, fenAfter: fens[r.i + 1],
      boardBefore: r.boardBefore, boardAfter: r.boardAfter,
      why: r.why || '',
    })),
  };
  const htmlFile = outFile.replace(/\.md$/, '.html');
  fs.writeFileSync(htmlFile, viewerHtml(data));
  console.log(`  board  -> ${htmlFile}`);
  console.log(`  report -> ${outFile}  (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
  console.log('  ' + ORDER.map(k => `${k}: ${count.w[k]}/${count.b[k]}`).join('  ') + '  (White/Black)');
  return outFile;
}

// ---------- HTML board viewer ----------
function whiteCpOf(r, fen) {
  const turn = new Chess(fen).turn();
  let v;
  if (r.terminal) v = r.checkmate ? (turn === 'w' ? -1000 : 1000) : 0;
  else v = (turn === 'w' ? 1 : -1) * cpOf(r.lines[1]);
  return Math.max(-1000, Math.min(1000, v));
}

function viewerHtml(data) {
  const json = JSON.stringify(data).replace(/</g, '\\u003c');
  return String.raw`<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Chessification — Game Review</title>
<style>
:root{
  --bg:#262421;--fg:#f5f5f4;--card:#302e2b;--muted:#a8a29e;--line:#423f3a;
  --light:#ebecd0;--dark:#739552;--hl:rgba(255,255,51,.52);
  --accent:#81b64c;--bs:min(calc(100vw - 76px),530px)
}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;user-select:none;padding-bottom:36px}
.wrap{display:flex;flex-wrap:wrap;gap:20px;padding:16px;max-width:1080px;margin:0 auto;align-items:flex-start}
.left{flex:0 1 auto;max-width:100%}.right{flex:1 1 330px;min-width:0;max-width:500px}
@media (max-width:480px){button{padding:8px 11px}.ctrl{margin-left:0!important}button.primary{min-width:90px!important}}
h1{font-size:18px;margin:0 0 10px;font-weight:700}
h1 small{display:block;color:var(--muted);font-weight:400;font-size:12px}
.boardrow{display:flex;gap:8px}
.evalbar{width:24px;height:var(--bs);background:#403d39;border:1px solid #55524e;border-radius:5px;position:relative;overflow:hidden;flex:none}
#evw{position:absolute;left:0;right:0;background:#fff;transition:height .25s cubic-bezier(.2,.8,.2,1)}
.boardwrap{position:relative;width:var(--bs);height:var(--bs);flex:none;box-shadow:0 8px 24px rgba(0,0,0,.45);border-radius:6px}
#board{display:grid;grid-template-columns:repeat(8,1fr);grid-template-rows:repeat(8,1fr);width:100%;height:100%;border-radius:6px;overflow:hidden}
.sq{position:relative;display:flex;align-items:center;justify-content:center}
.sq.l{background:var(--light)}.sq.d{background:var(--dark)}.sq.hl::before{content:"";position:absolute;inset:0;background:var(--hl)}
.piece{width:84%;height:84%;position:relative;z-index:1;pointer-events:none;filter:drop-shadow(0 2px 2px rgba(0,0,0,.35))}
.sq i{position:absolute;font-style:normal;font-size:calc(var(--bs)/8*.18);font-weight:700;line-height:1;z-index:2;pointer-events:none}
.sq.l i{color:var(--dark)}.sq.d i{color:var(--light)}
.sq i.rk{top:3px;left:4px}.sq i.fl{bottom:3px;right:4px}
#anim-layer{position:absolute;inset:0;pointer-events:none;z-index:4;overflow:hidden}
.anim-piece{position:absolute;width:12.5%;height:12.5%;display:flex;align-items:center;justify-content:center;transition:transform .18s cubic-bezier(.22,1,.36,1);will-change:transform}
#arrows{position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:5}
#badge{
  position:absolute;width:calc(var(--bs)/8*.42);height:calc(var(--bs)/8*.42);
  min-width:22px;min-height:22px;max-width:30px;max-height:30px;
  border-radius:50%;color:#fff;font-weight:900;font-size:calc(var(--bs)/8*.22);
  display:none;align-items:center;justify-content:center;
  box-shadow:0 2px 6px rgba(0,0,0,.55);border:2px solid #fff;
  transform:translate(-65%,-25%);pointer-events:none;z-index:6
}
.ctrl{display:flex;gap:6px;margin-top:12px;margin-left:32px;flex-wrap:wrap;align-items:center}
button{font:inherit;padding:8px 13px;border-radius:8px;border:1px solid var(--line);background:var(--card);color:var(--fg);cursor:pointer;font-weight:600}
button:hover:not(:disabled){background:#3c3935;border-color:#6b665f}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff;font-weight:700;min-width:108px}
button.primary:hover:not(:disabled){background:#92c75c}
button:disabled{opacity:.38;cursor:default}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:15px 17px;box-shadow:0 4px 12px rgba(0,0,0,.22)}
.mv{font-size:21px;font-weight:800}
.chip{display:inline-flex;align-items:center;gap:4px;color:#fff;font-size:12px;font-weight:800;padding:3px 10px;border-radius:99px;vertical-align:middle;margin-left:8px}
.who{color:var(--muted);font-size:13px;margin:3px 0 8px}
.why{margin:10px 0;white-space:pre-wrap;user-select:text;line-height:1.55}
.meta{color:var(--muted);font-size:13px}
.meta b{color:var(--fg)}
.qa-box{margin-top:12px;padding-top:12px;border-top:1px solid var(--line)}
.qa-row{display:flex;gap:8px;margin-top:8px}
.qa-input{flex:1;font:inherit;color:var(--fg);background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:7px 10px;user-select:text}
.qa-reply{margin-top:8px;padding:10px 12px;border-radius:8px;background:rgba(129,182,76,.12);border:1px solid rgba(129,182,76,.35);font-size:13.5px;white-space:pre-wrap;user-select:text}
#movelist{margin-top:14px;display:flex;flex-wrap:wrap;gap:3px 2px;max-height:220px;overflow:auto;padding:6px;background:var(--card);border:1px solid var(--line);border-radius:10px}
.num{color:var(--muted);font-size:12px;margin:4px 2px 0 6px;font-weight:600}
.m{padding:3px 7px;border-radius:5px;border:0;border-bottom:3px solid;background:transparent;font-size:13px;cursor:pointer;color:var(--fg)}
.m:hover{background:rgba(255,255,255,.08)}
.m.on{background:var(--accent);color:#fff}
details{margin-top:12px;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:10px 14px}
summary{cursor:pointer;color:var(--fg);font-weight:600}
table{border-collapse:collapse;margin-top:8px;font-size:13px;width:100%}
td,th{padding:4px 10px 4px 0;text-align:left;border-bottom:1px solid var(--line)}
.credit-badge{position:fixed;left:14px;bottom:10px;background:rgba(30,28,25,.9);border:1px solid var(--line);color:var(--muted);font-size:12px;font-weight:600;padding:5px 11px;border-radius:999px;z-index:50;backdrop-filter:blur(6px)}
</style></head><body>
<div class="wrap">
 <div class="left">
  <h1 id="title"></h1>
  <div class="boardrow">
   <div class="evalbar"><div id="evw"></div></div>
   <div class="boardwrap" id="boardwrap">
    <div id="board"></div>
    <div id="anim-layer"></div>
    <svg id="arrows" viewBox="0 0 8 8"></svg>
    <div id="badge"></div>
   </div>
  </div>
  <div class="ctrl">
   <button id="first" title="Start (Home)">&#9198;</button>
   <button id="prev" title="Back (Left arrow)">&#9664; Back</button>
   <button id="next" class="primary" title="Next (Right arrow)">Next &#9654;</button>
   <button id="last" title="End">&#9197;</button>
   <button id="flip" title="Flip board">Flip</button>
   <button id="mute" title="Toggle sound">&#128266;</button>
  </div>
 </div>
 <div class="right">
  <div class="card" id="info"></div>
  <div id="movelist"></div>
  <details><summary>Game summary</summary><table id="sum"></table></details>
 </div>
</div>
<div class="credit-badge">Project by Mostafa Adel</div>
<script type="application/json" id="data">${json}</script>
<script>
var D = JSON.parse(document.getElementById('data').textContent);
var M = D.moves, idx = -1, alt = false, flip = !!D.meta.flip, muted = false;
var userArrows = [], dragFrom = null, askCache = {};

var COL = {
  Great:'#5c8bb0', Best:'#96bc4b', Excellent:'#96bc4b', Good:'#96af8b',
  Book:'#a88865', Inaccuracy:'#f7c631', Mistake:'#e58f2a', Miss:'#ff7769', Blunder:'#ca3431'
};
var ICON = {
  Great:'!', Best:'★', Excellent:'✓', Good:'✓',
  Book:'≡', Inaccuracy:'?!', Mistake:'?', Miss:'✗', Blunder:'??'
};

function pieceSvg(ch) {
  var isW = ch === ch.toUpperCase();
  var t = ch.toLowerCase();
  var fill = isW ? '#ffffff' : '#262421';
  var stroke = isW ? '#262421' : '#000000';
  var detail = isW ? '#262421' : '#d6d3d1';
  var paths = {
    p: '<path d="M22.5 9c-2.21 0-4 1.79-4 4 0 .89.29 1.71.78 2.38C17.33 16.5 16 18.59 16 21c0 2.03.94 3.84 2.41 5.03-3 1.06-7.41 5.55-7.41 13.47h23c0-7.92-4.41-12.41-7.41-13.47 1.47-1.19 2.41-3 2.41-5.03 0-2.41-1.33-4.5-3.28-5.62.49-.67.78-1.49.78-2.38 0-2.21-1.79-4-4-4z"/>',
    r: '<g fill-rule="evenodd"><path d="M9 39h27v-3H9v3zM12 36v-4h21v4H12zM11 14V9h4v2h5V9h5v2h5V9h4v5"/><path d="M34 14l-3 3H14l-3-3"/><path d="M31 17v12.5H14V17"/><path d="M31 29.5l1.5 2.5h-20l1.5-2.5"/><path d="M11 14h23" fill="none" stroke="'+detail+'" stroke-width="1.5"/></g>',
    n: '<g fill-rule="evenodd"><path d="M22 10c10.5 1 16.5 8 16 29H15c0-9 10-6.5 8-21"/><path d="M24 18c.38 2.91-5.55 7.37-8 9-3 2-2.82 4.34-5 4-1.042-.94 1.41-3.04 0-3-1 0 .19 1.23-1 2-1 0-4.003 1-4-4 0-2 6-12 6-12s1.89-1.9 2-3.5c-.73-.994-.5-2-.5-3 1-1 3 2.5 3 2.5h2s.78-1.992 2.5-3c1 0 1 3 1 3"/><circle cx="15" cy="15.5" r="1" fill="'+detail+'" stroke="none"/></g>',
    b: '<g fill-rule="evenodd"><path d="M9 36c3.39-.97 10.11.43 13.5-2 3.39 2.43 10.11 1.03 13.5 2 0 0 1.65.54 3 2-.68.97-1.65.99-3 .5-3.39-.97-10.11.46-13.5-1-3.39 1.46-10.11.03-13.5 1-1.354.49-2.323.47-3-.5 1.354-1.94 3-2 3-2z"/><path d="M15 32c2.5 2.5 12.5 2.5 15 0 .5-1.5 0-2 0-2 0-2.5-2.5-4-2.5-4 5.5-1.5 6-11.5-5-15.5-11 4-10.5 14-5 15.5 0 0-2.5 1.5-2.5 4 0 0-.5.5 0 2z"/><circle cx="22.5" cy="8" r="2.5"/><path d="M17.5 26h10M15 30h15M22.5 15.5v5M20 18h5" fill="none" stroke="'+detail+'" stroke-width="1.8"/></g>',
    q: '<g fill-rule="evenodd"><circle cx="6" cy="12" r="2.2"/><circle cx="14" cy="9" r="2.2"/><circle cx="22.5" cy="8" r="2.2"/><circle cx="31" cy="9" r="2.2"/><circle cx="39" cy="12" r="2.2"/><path d="M9 26c8.5-1.5 21-1.5 27 0l2.5-12.5L31 25l-.3-14.1-5.2 13.6-3-14.5-3 14.5-5.2-13.6L14 25 6.5 13.5 9 26z"/><path d="M9 26c0 2 1.5 2 2.5 4 1 1.5 1 1 .5 3.5-1.5 1-1.5 2.5-1.5 2.5-1.5 1.5.5 2.5.5 2.5 6.5 1 16.5 1 23 0 0 0 1.5-1 0-2.5 0 0 .5-1.5-1-2.5-.5-2.5-.5-2 .5-3.5 1-2 2.5-2 2.5-4-8.5-1.5-18.5-1.5-27 0z"/><path d="M11.5 30c3.5-1 18.5-1 22 0M12 33.5c6-1 15-1 21 0" fill="none" stroke="'+detail+'" stroke-width="1.6"/></g>',
    k: '<g fill-rule="evenodd"><path d="M22.5 11.63V6M20 8h5" fill="none" stroke="'+stroke+'" stroke-width="2.2"/><path d="M22.5 25s4.5-7.5 3-10.5c0 0-1-2.5-3-2.5s-3 2.5-3 2.5c-1.5 3 3 10.5 3 10.5"/><path d="M11.5 37c5.5 3.5 15.5 3.5 21 0v-7s9-4.5 6-10.5c-4-6.5-13.5-3.5-16 4V27v-3.5c-3.5-7.5-13-10.5-16-4-3 6 5 10 5 10V37z"/><path d="M11.5 30c5.5-3 15.5-3 21 0M11.5 33.5c5.5-3 15.5-3 21 0M11.5 37c5.5-3 15.5-3 21 0" fill="none" stroke="'+detail+'" stroke-width="1.6"/></g>'
  };
  return '<svg class="piece" viewBox="0 0 45 45" fill="'+fill+'" stroke="'+stroke+'" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">'+paths[t]+'</svg>';
}

// Crisp Chessification Web Audio sound effects
var audioCtx = null;
function playChessSound(m) {
  if (muted || !m) return;
  try {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    var now = audioCtx.currentTime;
    function note(fStart, fEnd, dur, vol, wave, delay) {
      var t = now + (delay || 0);
      var osc = audioCtx.createOscillator();
      var gain = audioCtx.createGain();
      osc.type = wave || 'sine';
      osc.frequency.setValueAtTime(fStart, t);
      osc.frequency.exponentialRampToValueAtTime(Math.max(25, fEnd), t + dur);
      gain.gain.setValueAtTime(0.0008, t);
      gain.gain.linearRampToValueAtTime(vol, t + 0.008);
      gain.gain.exponentialRampToValueAtTime(0.0008, t + dur);
      osc.connect(gain); gain.connect(audioCtx.destination);
      osc.start(t); osc.stop(t + dur + 0.015);
    }
    if (m.isGameOver) {
      note(440, 440, 0.14, 0.16, 'triangle', 0);
      note(554.37, 554.37, 0.14, 0.16, 'triangle', 0.12);
      note(659.25, 659.25, 0.30, 0.19, 'triangle', 0.24);
    } else if (m.isCheck) {
      note(740, 520, 0.11, 0.18, 'sawtooth', 0);
      note(260, 120, 0.08, 0.20, 'triangle', 0);
    } else if (m.flags && (m.flags.indexOf('k') !== -1 || m.flags.indexOf('q') !== -1)) {
      note(280, 140, 0.07, 0.22, 'sine', 0);
      note(330, 165, 0.07, 0.22, 'sine', 0.07);
    } else if (m.promotion) {
      note(523.25, 1046.5, 0.17, 0.18, 'sine', 0);
    } else if (m.captured) {
      note(420, 110, 0.08, 0.28, 'triangle', 0);
      note(190, 65, 0.09, 0.22, 'sine', 0.015);
    } else {
      note(310, 125, 0.065, 0.22, 'sine', 0);
    }
  } catch (e) {}
}

function esc(s){return String(s).replace(/[&<>"]/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c];});}
function parseFen(fen){var rows=fen.split(' ')[0].split('/'),b=[];rows.forEach(function(r){var a=[];for(var i=0;i<r.length;i++){var ch=r[i];if(/\d/.test(ch)){for(var k=0;k<+ch;k++)a.push('');}else a.push(ch);}b.push(a);});return b;}
function sqToColRow(sq){var f=sq.charCodeAt(0)-97,rk=+sq[1]-1;return {col:flip?7-f:f,row:flip?rk:7-rk};}
function xy(sq){var cr=sqToColRow(sq);return {x:cr.col+.5,y:cr.row+.5};}

function arrowSvg(from, to, color, opacity) {
  if (!from || !to || from === to) return '';
  var a = xy(from), b = xy(to), dx = b.x - a.x, dy = b.y - a.y, L = Math.sqrt(dx * dx + dy * dy);
  if (!L) return '';
  var ux = dx / L, uy = dy / L, px = -uy, py = ux;
  var sx = a.x + ux * 0.18, sy = a.y + uy * 0.18;
  var ex = b.x - ux * 0.36, ey = b.y - uy * 0.36, tx = b.x - ux * 0.06, ty = b.y - uy * 0.06, hw = 0.24;
  return '<g opacity="' + (opacity || 0.88) + '">' +
    '<line x1="' + sx + '" y1="' + sy + '" x2="' + ex + '" y2="' + ey + '" stroke="' + color + '" stroke-width=".2" stroke-linecap="round"/>' +
    '<polygon points="' + tx + ',' + ty + ' ' + (ex + px * hw) + ',' + (ey + py * hw) + ' ' + (ex - px * hw) + ',' + (ey - py * hw) + '" fill="' + color + '"/>' +
    '</g>';
}

function renderArrows() {
  var m = idx >= 0 ? M[idx] : null;
  var showAlt = alt && m && !m.isBest;
  var ar = '';
  if (m && !m.isBest) {
    if (showAlt) ar += arrowSvg(m.from, m.to, '#ca3431', 0.85);
    ar += arrowSvg(m.bestFrom, m.bestTo, '#81b64c', 0.92);
  }
  for (var i = 0; i < userArrows.length; i++) {
    ar += arrowSvg(userArrows[i].from, userArrows[i].to, '#f59e0b', 0.85);
  }
  document.getElementById('arrows').innerHTML = ar;
}

function updateBadge(m, showAlt) {
  var badge = document.getElementById('badge');
  if (!m || showAlt) { badge.style.display = 'none'; return; }
  var cr = sqToColRow(m.to);
  badge.style.left = ((cr.col + 1) * 12.5) + '%';
  badge.style.top = (cr.row * 12.5) + '%';
  badge.style.backgroundColor = COL[m.cls] || '#96bc4b';
  badge.textContent = ICON[m.cls] || '✓';
  badge.style.display = 'flex';
}

function animateSlide(m, reverse) {
  var layer = document.getElementById('anim-layer');
  layer.innerHTML = '';
  if (!m) return;
  var fromSq = reverse ? m.to : m.from;
  var toSq = reverse ? m.from : m.to;
  var pieceChar = m.mover === 'w' ? m.piece.toUpperCase() : m.piece.toLowerCase();
  if (!reverse && m.promotion) pieceChar = m.mover === 'w' ? m.promotion.toUpperCase() : m.promotion.toLowerCase();
  var startCR = sqToColRow(fromSq), endCR = sqToColRow(toSq);
  var el = document.createElement('div');
  el.className = 'anim-piece';
  el.innerHTML = pieceSvg(pieceChar);
  el.style.transform = 'translate(' + (startCR.col * 100) + '%, ' + (startCR.row * 100) + '%)';
  layer.appendChild(el);
  var destSquareEl = document.querySelector('.sq[data-sq="' + toSq + '"] .piece');
  if (destSquareEl) destSquareEl.style.opacity = '0';
  requestAnimationFrame(function() {
    el.style.transform = 'translate(' + (endCR.col * 100) + '%, ' + (endCR.row * 100) + '%)';
  });
  setTimeout(function() {
    if (destSquareEl) destSquareEl.style.opacity = '1';
    layer.innerHTML = '';
  }, 190);
}

async function askAboutMove(m, question) {
  var savedKey = '';
  try { savedKey = localStorage.getItem('cr_gkey') || ''; } catch (e) {}
  var contextPrompt = [
    'You are Chessification answering a beginner player\'s question about a move.',
    'Use ONLY the facts below and never invent moves or captured pieces.',
    'Move: ' + m.san + ' (' + m.cls + '), played by ' + (m.mover === 'w' ? 'White' : 'Black') + ' moving ' + m.pieceName + ' from ' + m.from + ' to ' + m.to + '.',
    'Capture info: ' + (m.capturedPiece ? ('captures ' + m.capturedPiece + ' on ' + m.to) : 'no piece captured') + '.',
    'Board before move: ' + m.boardBefore,
    'Board after move: ' + m.boardAfter,
    'Engine preferred move: ' + m.bestSan + (m.bestLine ? ' (line: ' + m.bestLine + ')' : '') + '.',
    'Initial coach note: ' + (m.why || auto(m)),
    'Player question: ' + question
  ].join('\n');

  if (savedKey) {
    var gModel = 'gemini-3.8-flash';
    try { gModel = localStorage.getItem('cr_gmodel') || gModel; } catch (e) {}
    var r = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(gModel) + ':generateContent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': savedKey },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: contextPrompt }] }],
        generationConfig: { temperature: 0.25, maxOutputTokens: 250 }
      })
    });
    if (!r.ok) throw new Error('Gemini HTTP ' + r.status);
    var j = await r.json();
    return (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts && j.candidates[0].content.parts[0] && j.candidates[0].content.parts[0].text) || 'No reply.';
  }

  var ollamaBase = D.meta.ollamaUrl || 'http://localhost:11434';
  var r2 = await fetch(ollamaBase + '/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: D.meta.model || 'qwen3:8b',
      stream: false,
      think: false,
      options: { temperature: 0.25, num_ctx: 2048 },
      messages: [{ role: 'user', content: contextPrompt }]
    })
  });
  if (!r2.ok) throw new Error('Ollama HTTP ' + r2.status);
  var j2 = await r2.json();
  return ((j2.message && j2.message.content) || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim() || 'No reply.';
}

function who(m){var n=m.mover==='w'?D.meta.white:D.meta.black;var you=D.meta.me&&n.toLowerCase()===D.meta.me.toLowerCase();return {name:n,you:you,label:you?'You':n};}
function auto(m){var pct=(m.loss*100).toFixed(0);
 if(m.cls==='Book')return "A standard opening move.";
 if(m.cls==='Miss')return "A missed chance: there was a strong opportunity here and this move did not take it. The engine preferred "+m.bestSan+".";
 if(m.cls==='Best')return "This is the engine's top choice here.";
 if(m.cls==='Great')return 'A great move: it was clearly better than the alternatives.';
 if(m.cls==='Excellent'||m.cls==='Good')return 'A fine move. It costs only about '+pct+'% win chance compared with '+m.bestSan+'.';
 return 'This move gives away about '+pct+'% of the win chance. The engine preferred '+m.bestSan+'.';}

function render(animMove, animReverse) {
  var m = idx >= 0 ? M[idx] : null, showAlt = alt && m && !m.isBest;
  var fen = !m ? D.start : (showAlt ? m.fenBefore : m.fenAfter);
  var b = parseFen(fen), h = '';
  for (var r = 0; r < 8; r++) for (var c = 0; c < 8; c++) {
    var f = flip ? 7 - c : c, rk = flip ? r : 7 - r, p = b[7 - rk][f], sq = String.fromCharCode(97 + f) + (rk + 1);
    var cls = 'sq ' + (((f + rk) % 2) ? 'l' : 'd');
    if (m && !showAlt && (sq === m.from || sq === m.to)) cls += ' hl';
    h += '<div class="' + cls + '" data-sq="' + sq + '">';
    if (c === 0) h += '<i class="rk">' + (rk + 1) + '</i>';
    if (r === 7) h += '<i class="fl">' + String.fromCharCode(97 + f) + '</i>';
    if (p) h += pieceSvg(p);
    h += '</div>';
  }
  document.getElementById('board').innerHTML = h;
  if (animMove && !showAlt) animateSlide(animMove, animReverse);
  renderArrows();
  updateBadge(m, showAlt);

  var cp = m ? m.cp : D.startCp, pc = 100 / (1 + Math.exp(-0.00368208 * cp)), ev = document.getElementById('evw');
  ev.style.height = pc + '%'; ev.style.top = flip ? '0' : 'auto'; ev.style.bottom = flip ? 'auto' : '0';

  var info = document.getElementById('info');
  if (!m) {
    info.innerHTML = '<div class="mv">Start position</div><p class="why">Press <b>Next</b> (or the right arrow key) to step through Chessification\'s review.</p><div class="meta">' + esc(D.meta.engine) + (D.meta.model ? ' &middot; coach: ' + esc(D.meta.model) : '') + '</div>';
  } else {
    var w = who(m), num = m.mover === 'w' ? m.no + '.' : m.no + '...';
    var h2 = '<div><span class="mv">' + num + ' ' + esc(m.san) + '</span><span class="chip" style="background:' + COL[m.cls] + '">' + ICON[m.cls] + ' ' + m.cls + '</span></div>';
    h2 += '<div class="who">' + esc(w.you ? 'You' : w.name) + ' played ' + esc(m.pieceName) + ' &middot; eval (White): <b>' + esc(m.evText) + '</b></div>';
    h2 += '<p class="why">' + esc(m.why || auto(m)) + '</p>';
    if (!m.isBest) {
      h2 += '<div class="meta">Engine preferred <b>' + esc(m.bestSan) + '</b>' + (m.bestLine ? ' (' + esc(m.bestLine) + ')' : '') + '</div>';
      h2 += '<p><button id="altbtn">' + (showAlt ? 'Back to played position' : 'Preview best move position') + '</button></p>';
    }
    var isBad = ['Inaccuracy', 'Mistake', 'Miss', 'Blunder'].indexOf(m.cls) !== -1;
    if (isBad) {
      h2 += '<div class="qa-box"><div class="meta"><b>Ask why this move was bad:</b></div>';
      h2 += '<div class="qa-row"><input class="qa-input" id="qainput" type="text" placeholder="e.g. Why was ' + esc(m.bestSan) + ' better here?"><button id="qasend">Ask</button></div>';
      h2 += '<div class="qa-reply" id="qareply" style="' + (askCache[idx] ? '' : 'display:none') + '">' + esc(askCache[idx] || '') + '</div></div>';
    }
    info.innerHTML = h2;
    var ab = document.getElementById('altbtn');
    if (ab) ab.onclick = function() { alt = !alt; render(); };
    var qs = document.getElementById('qasend'), qi = document.getElementById('qainput'), qr = document.getElementById('qareply');
    if (qs && qi && qr) {
      var submitQ = async function() {
        var text = (qi.value || '').trim();
        if (!text) return;
        qs.disabled = true;
        qr.style.display = 'block';
        qr.textContent = 'Thinking...';
        try {
          var ans = await askAboutMove(m, text);
          askCache[idx] = ans;
          qr.textContent = ans;
        } catch (err) {
          qr.textContent = 'Could not reach AI: ' + err.message;
        } finally {
          qs.disabled = false;
        }
      };
      qs.onclick = submitQ;
      qi.onkeydown = function(e) { if (e.key === 'Enter') submitQ(); };
    }
  }
  document.getElementById('title').innerHTML = esc(D.meta.white) + ' vs ' + esc(D.meta.black) + '<small>' + esc(D.meta.result) + '</small>';
  document.getElementById('prev').disabled = idx < 0; document.getElementById('first').disabled = idx < 0;
  document.getElementById('next').disabled = idx >= M.length - 1; document.getElementById('last').disabled = idx >= M.length - 1;
  var chips = document.querySelectorAll('.m');
  for (var i = 0; i < chips.length; i++) { var on = (i === idx); chips[i].className = 'm' + (on ? ' on' : ''); if (on) chips[i].scrollIntoView({ block: 'nearest' }); }
}

function go(newIdx) {
  var clamped = Math.max(-1, Math.min(M.length - 1, newIdx));
  if (clamped === idx) return;
  var prevIdx = idx;
  idx = clamped;
  alt = false;
  userArrows = [];
  if (idx === prevIdx + 1 && idx >= 0) { playChessSound(M[idx]); render(M[idx], false); }
  else if (idx === prevIdx - 1 && prevIdx >= 0) { playChessSound(M[prevIdx]); render(M[prevIdx], true); }
  else { if (idx >= 0) playChessSound(M[idx]); render(); }
}

(function() {
  var bw = document.getElementById('boardwrap');
  function sqFromEvent(e) {
    var rect = bw.getBoundingClientRect();
    var c = Math.floor(((e.clientX - rect.left) / rect.width) * 8);
    var r = Math.floor(((e.clientY - rect.top) / rect.height) * 8);
    if (c < 0 || c > 7 || r < 0 || r > 7) return null;
    var f = flip ? 7 - c : c, rk = flip ? r : 7 - r;
    return String.fromCharCode(97 + f) + (rk + 1);
  }
  bw.addEventListener('contextmenu', function(e) { e.preventDefault(); });
  bw.addEventListener('mousedown', function(e) {
    if (e.button === 2) dragFrom = sqFromEvent(e);
    else if (e.button === 0 && userArrows.length) { userArrows = []; renderArrows(); }
  });
  window.addEventListener('mouseup', function(e) {
    if (e.button === 2 && dragFrom) {
      var to = sqFromEvent(e);
      if (to && to !== dragFrom) {
        var existing = userArrows.findIndex(function(a) { return a.from === dragFrom && a.to === to; });
        if (existing !== -1) userArrows.splice(existing, 1);
        else userArrows.push({ from: dragFrom, to: to });
        renderArrows();
      }
      dragFrom = null;
    }
  });
})();

(function() {
  var h = '';
  M.forEach(function(m, i) {
    if (m.mover === 'w') h += '<span class="num">' + m.no + '.</span>';
    h += '<button class="m" style="border-color:' + COL[m.cls] + '" data-i="' + i + '">' + esc(m.san) + '</button>';
  });
  var ml = document.getElementById('movelist'); ml.innerHTML = h;
  ml.onclick = function(e) { var t = e.target; if (t.getAttribute && t.getAttribute('data-i') !== null) go(+t.getAttribute('data-i')); };
  var t = '<tr><th></th><th>' + esc(D.meta.white) + '</th><th>' + esc(D.meta.black) + '</th></tr>';
  D.order.forEach(function(k) { t += '<tr><td><span style="color:' + COL[k] + '">&#9679;</span> ' + k + '</td><td>' + D.counts.w[k] + '</td><td>' + D.counts.b[k] + '</td></tr>'; });
  document.getElementById('sum').innerHTML = t;
})();

document.getElementById('next').onclick = function() { go(idx + 1); };
document.getElementById('prev').onclick = function() { go(idx - 1); };
document.getElementById('first').onclick = function() { go(-1); };
document.getElementById('last').onclick = function() { go(M.length - 1); };
document.getElementById('flip').onclick = function() { flip = !flip; render(); };
document.getElementById('mute').onclick = function() {
  muted = !muted;
  this.innerHTML = muted ? '&#128263;' : '&#128266;';
};
document.addEventListener('keydown', function(e) {
  if (document.activeElement && document.activeElement.tagName === 'INPUT') return;
  if (e.key === 'ArrowRight') go(idx + 1);
  else if (e.key === 'ArrowLeft') go(idx - 1);
  else if (e.key === 'Home') go(-1);
  else if (e.key === 'End') go(M.length - 1);
});
render();
</script></body></html>`;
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
    try { await review(games[n], 'game' + (n + 1)); } catch (e) { console.error(`Game ${n + 1} failed: ${e.message}`); }
  }
  if (engine.terminate) engine.terminate();
  process.exit(0);
})();