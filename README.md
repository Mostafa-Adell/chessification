# Chessification

A chess game review web app and CLI tool that pairs **Stockfish** evaluations with beginner-friendly coaching explanations powered by **Ollama** (any local model) or cloud APIs (**Gemini**, **OpenAI / ChatGPT**, **DeepSeek**, or **custom OpenAI-compatible endpoints**).

> **Project by Mostafa Adel**

## Accuracy & Testing

* **~90% Classification Accuracy vs. Chess.com:** Tested across **20+ games**, Chessification's move ratings (`Great`, `Best`, `Excellent`, `Good`, `Book`, `Inaccuracy`, `Mistake`, `Miss`, and `Blunder`) match Chess.com's game review classifications around **90%** of the time.

## Features

* **Interactive Review Board:**
  * Piece-by-piece board rendering, smooth piece sliding animations, and a live evaluation bar.
  * Synthesized Web Audio API sound effects for normal moves, captures, checks, castling, promotions, and game endings (with a mute toggle).
  * Best-move arrows and custom right-click drag arrows (left-click to clear).

* **Flexible AI Providers (Local & Cloud):**
  * **Ollama (Local / Offline):** Automatically detects any installed local model via `/api/tags`—no model name lock-in.
  * **Gemini API, OpenAI (ChatGPT), DeepSeek & Custom:** Bring your own API key and enter any supported model ID (and custom base URL when needed).

* **Piece-Aware Coaching & Move Q&A:**
  * Supplies explicit piece-and-square board maps and capture/check facts so the AI reads pieces accurately.
  * Ask follow-up questions directly on inaccuracies, mistakes, misses, and blunders.

* **Local, Standalone `.exe` & Vercel Web Support:**
  * Run locally via `server.js` or `chess-review.js`, package into a standalone Windows `.exe` with Node SEA, or host on Vercel with client-side browser Stockfish WASM support.

## Project Structure

```text
├── server.js          # Web server, job runner, static asset handler, and Chessification UI
├── chess-review.js    # CLI & engine/AI game analyzer and HTML board generator
├── api/
│   └── index.js       # Serverless routing entry point for Vercel
├── vercel.json        # Vercel rewrite configuration
├── public/
│   ├── sf-worker.js   # Browser Web Worker for client-side Stockfish WASM
│   └── stockfish/     # Lightweight browser Stockfish WASM build files
└── package.json       # Dependencies (chess.js, stockfish)
```

## Quick Start (Local)

1. **Install dependencies:**
   ```bash
   npm install
   ```

2. **Start the local web app:**
   ```bash
   node server.js
   ```
   Open `http://localhost:3000` in your browser.

3. **Or run directly from the CLI:**
   ```bash
   node chess-review.js game.pgn --depth 18 --provider ollama --model llama3.2 --explain bad --me YourUsername
   ```

## AI Setup (Ollama vs. Cloud API Keys)

### Local AI with Ollama (Offline)
* Chessification only works **offline** if you have **Ollama** installed with a model pulled locally.
* Install [Ollama](https://ollama.com) and pull any model you want to use:
  ```bash
  ollama pull llama3.2
  ```
* If using browser-side calls from a hosted page to local Ollama, run Ollama with `OLLAMA_ORIGINS=*` so browser requests aren't blocked by CORS.

### Cloud API Keys (Gemini, OpenAI / ChatGPT, DeepSeek, Custom)
* Select **Gemini API**, **OpenAI (ChatGPT API)**, **DeepSeek API**, or **Custom OpenAI-Compatible API** in the main menu.
* Paste your API key (saved locally in browser `localStorage` or passed via `--api-key` / environment variables) and enter any model name supported by that provider.

## Packaging as a Windows `.exe` (Node SEA)

1. Bundle your entry script and dependencies into a single CommonJS file with `esbuild`:
   ```bash
   npx esbuild server.js --bundle --platform=node --format=cjs --outfile=bundle.js
   ```

2. Build the executable using Node Single Executable Applications (`sea-config.json`):
   ```bash
   node --build-sea sea-config.json
   ```

## Deployment Notes (Vercel)

* `vercel.json` and `api/index.js` route requests to `server.js` so the **Chessification** interface loads cleanly on Vercel.
* Keep `node_modules` out of Git (use `.gitignore`), push via `git push` / GitHub Desktop rather than GitHub's 25 MB browser uploader, and use a lightweight browser Stockfish WASM build (`lite-single`) for client-side analysis.

## License

Chessification uses the **MIT License** (`Copyright (c) 2026 Mostafa Adel`) for the project's own code, alongside dependencies including `chess.js` and `stockfish` (`GPL-3.0`).