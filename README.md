# Chessification

A chess game review web app and CLI tool that pairs **Stockfish** evaluations with beginner-friendly coaching explanations powered by **Ollama** (local/offline) or the **Google Gemini API** (cloud).

> **Project by Mostafa Adel**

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