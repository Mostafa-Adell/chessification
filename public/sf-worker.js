importScripts('/stockfish/stockfish-19.0.1-lite-single.js');

let engine = null;
let queue = [];
let ready = false;

function initEngine() {
  if (typeof Stockfish === 'function') engine = Stockfish();
  else if (typeof self.Stockfish === 'function') engine = self.Stockfish();

  if (engine && typeof engine.addMessageListener === 'function') {
    engine.addMessageListener(line => {
      self.postMessage({ type: 'uci', line: String(line) });
    });
  } else if (engine && 'onmessage' in engine) {
    engine.onmessage = e => {
      const line = typeof e === 'string' ? e : (e && e.data);
      if (line) self.postMessage({ type: 'uci', line: String(line) });
    };
  }

  ready = true;
  for (const cmd of queue) sendCmd(cmd);
  queue = [];
}

function sendCmd(cmd) {
  if (!engine) return;
  if (typeof engine.postMessage === 'function') engine.postMessage(cmd);
  else if (typeof engine.processCommand === 'function') engine.processCommand(cmd);
}

self.onmessage = function (e) {
  const msg = e.data || {};
  if (msg.type === 'cmd' && typeof msg.cmd === 'string') {
    if (!ready) queue.push(msg.cmd);
    else sendCmd(msg.cmd);
  } else if (msg.type === 'terminate') {
    if (engine && typeof engine.terminate === 'function') engine.terminate();
    self.close();
  }
};

initEngine();