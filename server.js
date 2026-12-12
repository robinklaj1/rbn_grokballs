// Desk robot local server. Node 18+, zero dependencies.
// Serves index.html, holds API keys (from .env), and pushes events to the page over SSE.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

// ---------- .env loader (no dotenv) ----------
function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (!(m[1] in process.env)) process.env[m[1]] = v;
  }
}
loadEnv(path.join(__dirname, '.env'));

const PORT = Number(process.env.PORT || 8787);
const HOST = '0.0.0.0';

// ---------- SSE: client list + broadcast helper ----------
const clients = new Set();
function broadcast(event, data) {
  const msg = 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n';
  for (const res of clients) res.write(msg);
}
// keep connections alive through proxies
setInterval(() => { for (const res of clients) res.write(': ping\n\n'); }, 15000);

// ---------- helpers ----------
function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

// ---------- routes ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return fs.createReadStream(path.join(__dirname, 'index.html')).pipe(res);
    }

    if (req.method === 'GET' && url.pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write('event: hello\ndata: {}\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }

    // F3 stub: page posts {task, context}; later this relays to Chief Grok's webhook.
    if (req.method === 'POST' && url.pathname === '/api/delegate') {
      const body = await readBody(req);
      const task_id = 't_' + Date.now().toString(36);
      broadcast('task', { task_id, bot: 'pending', status: 'queued', answer: '', task: body.task || '' });
      return sendJson(res, 501, { ok: false, task_id, error: 'delegate not implemented yet (F3)' });
    }

    // F3 stub: bot results come back here as {task_id, bot, status, answer}.
    if (req.method === 'POST' && url.pathname === '/api/callback') {
      const body = await readBody(req);
      if (body && body.task_id) broadcast('task', body);
      return sendJson(res, 200, { ok: true });
    }

    // F2 stub: ElevenLabs TTS fallback; key from process.env, never sent to the page.
    if (req.method === 'POST' && url.pathname === '/api/tts') {
      return sendJson(res, 501, { ok: false, error: 'tts not implemented yet (F2)' });
    }

    sendJson(res, 404, { ok: false, error: 'not found' });
  } catch (e) {
    sendJson(res, 400, { ok: false, error: String(e.message || e) });
  }
});

server.listen(PORT, HOST, () => {
  console.log('Desk robot running: open http://localhost:' + PORT);
});

module.exports = { broadcast };
