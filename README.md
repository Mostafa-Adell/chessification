# Chessification

A chess game review web app and CLI tool that pairs **Stockfish** evaluations with beginner-friendly coaching explanations powered by **Ollama** (local/offline) or the **Google Gemini API** (cloud).

> **Project by Mostafa Adel**

## What's new in v2

- **Brilliant moves** (teal `!!`): a real piece sacrifice that the engine confirms is best/excellent, from a position that was not already won and is not lost afterwards. Tuned in `CFG.BRILLIANT_*` inside `public/review-core.js`.
- **Online Stockfish fixed**: the hosted page now runs `public/stockfish/stockfish-19-lite-single.js` (+ `.wasm`) as a normal web worker, and `chess.js` is bundled (`public/chess.js`) so no CDN is needed. The in-browser review now produces the *same* full board viewer, Miss/Book/Brilliant ratings and deeper re-check as the local version, because both share `public/review-core.js`.
- **Built-in AI key**: put your key in `.env` (local) or in Vercel's Environment Variables and every visitor gets AI explanations without their own key.

## Built-in AI key (where to put it)

1. Copy `.env.example` to `.env` (same folder as `server.js`).
2. Paste your key after `APP_AI_KEY=`, choose `APP_AI_PROVIDER` (`gemini`, `openai`, `deepseek` or `custom`).
3. Run `node server.js`. The console prints `App AI key: ON`.
4. On Vercel: Project -> Settings -> Environment Variables, add `APP_AI_KEY`, `APP_AI_PROVIDER`, `APP_AI_MODEL`, then redeploy.

The key is only ever read by `server.js` (route `/api/explain`). Never put it in `public/` or in the viewer HTML. `.env` is git-ignored. Do not include your `.env` in a downloadable .exe/zip you hand to others: anyone could extract the key. Share the hosted site instead.

## Project layout (v2)

```text
server.js              local server + /api/explain (app key proxy) + web UI
chess-review.js        command-line analyzer (uses public/review-core.js)
public/review-core.js  ratings, Brilliant rule, report + board viewer (Node and browser)
public/chess.js        bundled chess.js (browser)
public/stockfish/      Stockfish 19 lite single-thread WASM (browser engine, ~1.8 MB)
api/index.js           Vercel entry
.env.example           copy to .env and add your key
```

---

## Features

- **Chess.com-Style Interactive Review Board:**
  - Piece-by-piece board rendering, smooth piece sliding animations, and an evaluation bar.
  - Synthesized Web Audio API sound effects for moves, captures, checks, castling, promotions, and game endings (with mute toggle).
  - Move classification badges (`Great`, `Best`, `Excellent`, `Good`, `Book`, `Inaccuracy`, `Mistake`, `Miss`, `Blunder`) and best-move / custom user-drawn board arrows (right-click drag to draw, left-click to clear).
- **Dual AI Explanation Providers:**
  - **Local AI (Ollama):** Run models such as `qwen3:8b` locally for offline, unlimited explanations.
  - **Google Gemini API:** Use free-tier Gemini models (`gemini-3.8-flash`, `gemini-3.5-flash-lite`) for fast cloud explanations without heavy local GPU/CPU usage.
- **Move Follow-Up Q&A:** Ask follow-up questions on inaccuracies, mistakes, misses, and blunders using explicit board-state and engine context.
- **Standalone & Web Ready:** Run locally via `server.js` or `chess-review.js`, package into a standalone Windows `.exe` with Node SEA, or deploy web routing via `server.js`, `api/index.js`, and `vercel.json`.

---

## Project Structure

```text
├── server.js          # Local web server, job runner, and Chessification web UI
├── chess-review.js    # CLI & engine/AI game analyzer and HTML board generator
├── api/
│   └── index.js       # Serverless routing entry point for Vercel
├── vercel.json        # Vercel rewrite configuration
└── package.json       # Dependencies (chess.js, stockfish)
```

---

## Quick Start (Local)

1. **Install dependencies:**
   ```bash
   npm install
   ```

2. **Start the local web app:**
   ```bash
   node server.js
   ```
   Then open `http://localhost:3000` in your browser.

3. **Or run directly from the CLI:**
   ```bash
   node chess-review.js game.pgn --depth 18 --explain bad --me YourUsername
   ```

---

## AI Setup (Ollama vs. Gemini API)

### Option 1: Local AI with Ollama (Offline)
- Chessification only works **offline** if you have **Ollama** installed with a model pulled locally.
- Install [Ollama](https://ollama.com) and pull a model:
  ```bash
  ollama pull qwen3:8b
  ```
- Select **Local AI (Ollama)** in the setup menu.

### Option 2: Google Gemini API (Cloud)
- Get an API key from [Google AI Studio](https://aistudio.google.com).
- Select **Gemini API** in the setup menu, enter your key, and choose a Gemini model (`gemini-3.8-flash` or `gemini-3.5-flash-lite`).

---

## Packaging as a Windows `.exe` (Node SEA)

1. Bundle `app.js` / `server.js` + `chess-review.js` dependencies into a single CommonJS file with `esbuild`:
   ```bash
   npx esbuild app.js --bundle --platform=node --format=cjs --outfile=bundle.js
   ```
2. Build the executable using Node Single Executable Applications (`sea-config.json`):
   ```bash
   node --build-sea sea-config.json
   ```

---

## Deployment Notes (Vercel)

- `vercel.json` and `api/index.js` route requests to the server handler so the **Chessification** web interface loads cleanly on Vercel.
- Full local Stockfish child-process batch runs and local `http://localhost:11434` Ollama connections are designed for local execution (`node server.js` or `.exe`).

---

## License

This project uses `chess.js` (`BSD-2-Clause`) and `stockfish` (`GPL-3.0`). Make sure your repository license and distribution comply with included dependencies.