// Desk robot local server. Node 18+, zero dependencies.
// Serves index.html, holds API keys (from .env), pushes task events to the page over SSE,
// delegates tasks to the Grok Bot webhook, and falls back to the xAI API when that fails.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

// ---------- .env loader (no dotenv) ----------
function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (line.trim().startsWith('#')) continue;
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (!(m[1] in process.env)) process.env[m[1]] = v;
  }
}
loadEnv(path.join(__dirname, '.env'));

const env = process.env;
const PORT = Number(env.PORT || 8787);
const HOST = '0.0.0.0';
const MODE = env.MODE === 'direct' ? 'direct' : 'bots';
const WEBHOOK_URL = env.WEBHOOK_URL || 'https://api2.cursor.sh/automations/webhook/8ecbdcce-1a5c-5d2f-8291-3fbae1ee6152';
const WEBHOOK_KEY = env.WEBHOOK_KEY || '';
const XAI_API_KEY = env.XAI_API_KEY || '';
const XAI_MODEL = env.XAI_MODEL || 'grok-4.7';
const EL_KEY = env.ELEVENLABS_API_KEY || '';
const EL_AGENT = env.ELEVENLABS_AGENT_ID || '';
const EL_VOICE = env.ELEVENLABS_VOICE_ID || 'EXAVITQu4vr4xnSDxMaL'; // stock "Sarah"
let publicUrl = (env.PUBLIC_URL || env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '');
const CALLBACK_TOKEN = crypto.randomBytes(24).toString('hex');
const BOT_TIMEOUT_MS = Number(env.BOT_TIMEOUT_MS) || 90000;
const WEBHOOK_TIMEOUT_MS = 8000;
const MAX_BODY = 1e6;

// ---------- SSE: client list + broadcast helper ----------
const clients = new Set();
function broadcast(event, data) {
  const msg = 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n';
  for (const res of clients) res.write(msg);
}
setInterval(() => { for (const res of clients) res.write(': ping\n\n'); }, 15000).unref();

// ---------- tasks: one record per task_id ----------
// answered flips once, by whichever of (bot callback, direct path) finishes first.
const tasks = new Map(); // task_id -> { task, context, answered, timer }
const TERMINAL = new Set(['done', 'error', 'failed']);

function update(task_id, fields) {
  broadcast('task', { task_id, bot: '', status: '', answer: '', label: '', ...fields });
}
function finish(task_id, fields) { // returns false if the task was already answered
  const t = tasks.get(task_id);
  if (!t || t.answered) return false;
  t.answered = true;
  clearTimeout(t.timer);
  update(task_id, { task: t.task, ...fields });
  return true;
}

// ---------- direct path: xAI chat completions ----------
const ROUTER_PROMPT =
  'You are the router for a desk robot. Pick exactly one bot for the user task: ' +
  '"Research Grok" (questions, facts, lookups) or "Comms Grok" (drafting messages or emails; you only write drafts, you never send anything). ' +
  'Then answer the task in under 40 words, written to be spoken aloud: plain sentences, no markdown, no lists. ' +
  'Reply with JSON only: {"bot":"Research Grok"|"Comms Grok","answer":"..."}';

function parseRouted(text) {
  let obj = null;
  try { obj = JSON.parse(text); } catch {
    const m = String(text).match(/\{[\s\S]*\}/);
    if (m) { try { obj = JSON.parse(m[0]); } catch {} }
  }
  const answer = obj && typeof obj.answer === 'string' ? obj.answer : String(text).trim();
  const bot = obj && /comms/i.test(String(obj.bot)) ? 'Comms Grok' : 'Research Grok';
  return { bot, answer };
}

async function xaiChat(messages, extra) {
  const r = await fetch('https://api.x.ai/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + XAI_API_KEY },
    body: JSON.stringify({ model: XAI_MODEL, messages, temperature: 0.3, ...extra }),
    signal: AbortSignal.timeout(30000),
  });
  const text = await r.text();
  if (!r.ok) { const e = new Error('xAI ' + r.status + ': ' + text.slice(0, 200)); e.status = r.status; throw e; }
  return JSON.parse(text).choices[0].message.content || '';
}

// ---------- /api/look: vision on a camera frame (sketch of a device or any held-up object) ----------
const LOOK_MODEL = env.XAI_LOOK_MODEL || 'grok-4.20-0309-non-reasoning';
const LOOK_PROMPT = 'You look at one photo from a desk camera. Someone holds something up. Reply with JSON only: ' +
  '{"summary": one short spoken sentence saying what is held up (if it is a sketch or diagram of a device, e.g. a sketch of a desk robot with a camera, mic and servo, naming the labelled parts), ' +
  '"is_robot_sketch": true if it is a hand-drawn sketch or diagram of a device or robot with labelled parts, else false, ' +
  '"parts": array of short lowercase part names read from the labels (empty if none)}. Keep summary under 25 words, plain words, no markdown.';
async function lookImage(dataUrl) {
  if (!XAI_API_KEY) return { ok: false, error: 'Vision is not set up on the server.' };
  if (typeof dataUrl !== 'string' || !/^data:image\/(jpeg|png|webp);base64,/.test(dataUrl)) return { ok: false, error: 'I could not read that picture.' };
  try {
    const r = await fetch('https://api.x.ai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + XAI_API_KEY },
      body: JSON.stringify({ model: LOOK_MODEL, temperature: 0.2, max_tokens: 400, response_format: { type: 'json_object' },
        messages: [{ role: 'user', content: [{ type: 'text', text: LOOK_PROMPT }, { type: 'image_url', image_url: { url: dataUrl, detail: 'high' } }] }] }),
      signal: AbortSignal.timeout(15000),
    });
    const text = await r.text();
    if (!r.ok) { console.log('[look] xAI ' + r.status); return { ok: false, error: 'I could not see that clearly. Try again.' }; }
    let c = JSON.parse(text).choices[0].message.content || '';
    c = c.replace(/^\s*\x60\x60\x60(?:json)?/i, '').replace(/\x60\x60\x60\s*$/, '');
    const j = JSON.parse(c);
    const parts = Array.isArray(j.parts) ? j.parts.map((x) => String(x).toLowerCase().trim()).filter(Boolean).slice(0, 12) : [];
    return { ok: true, summary: String(j.summary || '').slice(0, 300), is_robot_sketch: j.is_robot_sketch === true, parts };
  } catch (e) {
    console.log('[look] failed: ' + (e && e.name));
    return { ok: false, error: e && e.name === 'TimeoutError' ? 'That took too long. Try again.' : 'I could not see that clearly. Try again.' };
  }
}

async function runDirect(task_id) {
  const t = tasks.get(task_id);
  if (!t || t.answered) return;
  try {
    if (!XAI_API_KEY) throw new Error('XAI_API_KEY not set');
    const messages = [
      { role: 'system', content: ROUTER_PROMPT },
      { role: 'user', content: t.task + (t.context ? '\n\nContext: ' + t.context : '') },
    ];
    let content;
    try { content = await xaiChat(messages, { response_format: { type: 'json_object' }, reasoning_effort: 'low' }); }
    catch (e) { if (e.status !== 400) throw e; content = await xaiChat(messages, {}); } // model rejected an optional param
    const { bot, answer } = parseRouted(content);
    finish(task_id, { bot: 'Grok (direct API)', status: 'done', answer, label: 'direct API', routed_to: bot });
  } catch (e) {
    finish(task_id, { bot: 'Grok (direct API)', status: 'error', answer: String(e.message || e), label: 'direct API' });
  }
}

// ---------- webhook path ----------
async function runBots(task_id, callbackBase) {
  const t = tasks.get(task_id);
  try {
    if (!WEBHOOK_KEY) throw new Error('WEBHOOK_KEY not set');
    const r = await fetch(WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + WEBHOOK_KEY, 'X-Automation-Key': WEBHOOK_KEY },
      body: JSON.stringify({
        task_id, task: t.task, context: t.context,
        callback_url: callbackBase + '/api/callback', callback_token: CALLBACK_TOKEN,
      }),
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
    if (!r.ok) throw new Error('webhook ' + r.status);
  } catch (e) {
    console.log('[delegate] webhook failed (' + (e.message || e) + '), using direct path');
    return runDirect(task_id);
  }
  if (t.answered) return;
  update(task_id, { task: t.task, bot: 'Chief Grok', status: 'routing', label: 'bots' });
  t.timer = setTimeout(() => { console.log('[delegate] no callback in ' + BOT_TIMEOUT_MS + 'ms, using direct path'); runDirect(task_id); }, BOT_TIMEOUT_MS);
}

// ---------- http helpers ----------
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Callback-Token, Authorization',
};
function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json', ...CORS });
  res.end(JSON.stringify(obj));
}
function readBody(req, maxBody = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBody) { reject(Object.assign(new Error('body too large'), { code: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const s = Buffer.concat(chunks).toString('utf8');
      try { resolve(s ? JSON.parse(s) : {}); } catch { reject(Object.assign(new Error('invalid JSON'), { code: 400 })); }
    });
    req.on('error', reject);
  });
}
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// Keep only the newest 2 "Desk Robot clone" voices (always keeps keepId); never touches other voices.
async function pruneClones(keepId) {
  const r = await fetch('https://api.elevenlabs.io/v1/voices', { headers: { 'xi-api-key': EL_KEY }, signal: AbortSignal.timeout(10000) });
  if (!r.ok) return;
  const mine = ((await r.json()).voices || [])
    .filter((v) => v.category === 'cloned' && /^Desk Robot clone/.test(v.name || ''))
    .sort((a, b) => (b.created_at_unix || 0) - (a.created_at_unix || 0));
  const keep = new Set([keepId]);
  for (const v of mine) if (keep.size < 2) keep.add(v.voice_id);
  for (const v of mine) {
    if (keep.has(v.voice_id)) continue;
    await fetch('https://api.elevenlabs.io/v1/voices/' + encodeURIComponent(v.voice_id), { method: 'DELETE', headers: { 'xi-api-key': EL_KEY }, signal: AbortSignal.timeout(10000) });
  }
}

// ---------- routes ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const route = req.method + ' ' + url.pathname;
  try {
    if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }

    if (route === 'GET /' || route === 'GET /index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return fs.createReadStream(path.join(__dirname, 'index.html')).pipe(res);
    }

    if (route === 'GET /api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no', ...CORS });
      res.flushHeaders();
      res.write('event: hello\ndata: {}\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }

    if (route === 'POST /api/delegate') {
      const body = await readBody(req);
      const task = String(body.task || '').trim();
      if (!task) return sendJson(res, 400, { ok: false, error: 'task required' });
      const task_id = crypto.randomUUID();
      tasks.set(task_id, { task, context: body.context || '', answered: false, timer: null });
      update(task_id, { task, bot: 'Chief Grok', status: 'sent', label: MODE === 'direct' ? 'direct API' : 'webhook' });
      sendJson(res, 200, { task_id });
      if (MODE === 'direct') runDirect(task_id);
      else runBots(task_id, publicUrl || 'http://' + (req.headers.host || 'localhost:' + PORT));
      return;
    }

    if (route === 'POST /api/look') {
      const b = await readBody(req);
      return sendJson(res, 200, await lookImage(b.image));
    }

    if (route === 'POST /api/callback') {
      if (!safeEqual(req.headers['x-callback-token'] || '', CALLBACK_TOKEN)) return sendJson(res, 401, { ok: false, error: 'bad token' });
      const b = await readBody(req);
      if (!b.task_id) return sendJson(res, 400, { ok: false, error: 'task_id required' });
      const fields = { bot: b.bot || 'Chief Grok', status: b.status || 'working', answer: b.answer ?? b.result ?? '', label: b.label || '' };
      const t = tasks.get(b.task_id);
      if (!t) update(b.task_id, fields); // unknown id (e.g. server restarted): still show it
      else if (t.answered) return sendJson(res, 200, { ok: true, ignored: 'already answered' });
      else if (TERMINAL.has(String(fields.status).toLowerCase())) finish(b.task_id, fields);
      else update(b.task_id, { task: t.task, ...fields });
      return sendJson(res, 200, { ok: true });
    }

    if (route === 'GET /api/voices') {
      if (!EL_KEY) return sendJson(res, 503, { ok: false, error: 'ELEVENLABS_API_KEY not set' });
      const r = await fetch('https://api.elevenlabs.io/v1/voices', { headers: { 'xi-api-key': EL_KEY }, signal: AbortSignal.timeout(10000) });
      if (!r.ok) return sendJson(res, 502, { ok: false, error: 'elevenlabs ' + r.status });
      const j = await r.json();
      const voices = (j.voices || [])
        .filter((v) => v.category === 'premade' || v.category === 'cloned')
        .map((v) => ({ name: v.name, voice_id: v.voice_id, category: v.category }))
        .sort((a, b) => (a.category === b.category ? a.name.localeCompare(b.name) : a.category === 'cloned' ? -1 : 1));
      return sendJson(res, 200, { ok: true, default: EL_VOICE, voices });
    }

    // Body: { audio: <base64>, mime?: 'audio/webm' | 'audio/wav' }. Returns { ok, voice_id, name, ms }.
    if (route === 'POST /api/clone') {
      if (!EL_KEY) return sendJson(res, 503, { ok: false, error: 'ELEVENLABS_API_KEY not set' });
      const body = await readBody(req, 12e6);
      const b64 = String(body.audio || '').replace(/^data:[^,]*,/, '');
      const buf = Buffer.from(b64, 'base64');
      if (buf.length < 2000) return sendJson(res, 400, { ok: false, error: 'audio missing or too short' });
      const mime = String(body.mime || 'audio/webm').split(';')[0];
      const ext = /wav/.test(mime) ? 'wav' : /mp4|m4a/.test(mime) ? 'm4a' : /mpeg|mp3/.test(mime) ? 'mp3' : /ogg/.test(mime) ? 'ogg' : 'webm';
      const t0 = Date.now();
      const d = new Date(Date.now() + 7 * 3600e3); // Asia/Bangkok label
      const name = 'Desk Robot clone ' + String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0');
      const form = new FormData();
      form.append('name', name);
      form.append('files', new Blob([buf], { type: mime }), 'sample.' + ext);
      const r = await fetch('https://api.elevenlabs.io/v1/voices/add', { method: 'POST', headers: { 'xi-api-key': EL_KEY }, body: form, signal: AbortSignal.timeout(60000) });
      const txt = await r.text();
      if (!r.ok) return sendJson(res, 502, { ok: false, error: 'elevenlabs ' + r.status + ': ' + txt.slice(0, 200) });
      let voice_id = ''; try { voice_id = JSON.parse(txt).voice_id; } catch {}
      if (!voice_id) return sendJson(res, 502, { ok: false, error: 'no voice_id returned' });
      // Probe: ElevenLabs sometimes demands voice verification (captcha) before a clone can speak.
      const probe = await fetch('https://api.elevenlabs.io/v1/text-to-speech/' + encodeURIComponent(voice_id) + '?output_format=mp3_22050_32', {
        method: 'POST', headers: { 'xi-api-key': EL_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Hi.', model_id: 'eleven_flash_v2_5' }), signal: AbortSignal.timeout(15000),
      }).catch(() => null);
      if (probe && !probe.ok) {
        const pt = (await probe.text()).slice(0, 300);
        fetch('https://api.elevenlabs.io/v1/voices/' + encodeURIComponent(voice_id), { method: 'DELETE', headers: { 'xi-api-key': EL_KEY } }).catch(() => {});
        return sendJson(res, 422, { ok: false, error: /verif|captcha/i.test(pt) ? 'ElevenLabs needs to verify this voice (captcha). Try again with a longer, clearer recording.' : 'clone cannot speak: ' + probe.status, ms: Date.now() - t0 });
      }
      sendJson(res, 200, { ok: true, voice_id, name, ms: Date.now() - t0 });
      pruneClones(voice_id).catch((e) => console.log('[clone] prune failed: ' + (e.message || e)));
      return;
    }

    if (route === 'POST /api/tts') {
      const body = await readBody(req);
      const text = String(body.text || '').trim();
      if (!text) return sendJson(res, 400, { ok: false, error: 'text required' });
      if (!EL_KEY) return sendJson(res, 503, { ok: false, error: 'ELEVENLABS_API_KEY not set' });
      const r = await fetch('https://api.elevenlabs.io/v1/text-to-speech/' + encodeURIComponent(body.voice_id || EL_VOICE) + '?output_format=mp3_44100_128', {
        method: 'POST',
        headers: { 'xi-api-key': EL_KEY, 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
        body: JSON.stringify({ text, model_id: 'eleven_flash_v2_5' }),
        signal: AbortSignal.timeout(20000),
      });
      if (!r.ok) return sendJson(res, 502, { ok: false, error: 'elevenlabs ' + r.status + ': ' + (await r.text()).slice(0, 200) });
      const audio = Buffer.from(await r.arrayBuffer());
      res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': audio.length, 'Cache-Control': 'no-store', ...CORS });
      return res.end(audio);
    }

    // Response: {agentId, signedUrl?}. signedUrl is present only when ElevenLabs issued one.
    if (route === 'GET /api/voice-session') {
      if (!EL_AGENT) return sendJson(res, 503, { ok: false, error: 'ELEVENLABS_AGENT_ID not set' });
      const out = { agentId: EL_AGENT };
      if (EL_KEY) {
        try {
          const r = await fetch('https://api.elevenlabs.io/v1/convai/conversation/get-signed-url?agent_id=' + encodeURIComponent(EL_AGENT), {
            headers: { 'xi-api-key': EL_KEY }, signal: AbortSignal.timeout(8000),
          });
          if (r.ok) out.signedUrl = (await r.json()).signed_url;
          else console.log('[voice-session] signed url ' + r.status + ', returning agentId only');
        } catch (e) { console.log('[voice-session] signed url failed: ' + (e.message || e)); }
      }
      return sendJson(res, 200, out);
    }

    sendJson(res, 404, { ok: false, error: 'not found: ' + route });
  } catch (e) {
    sendJson(res, e.code === 413 || e.code === 400 ? e.code : 500, { ok: false, error: String(e.message || e) });
  }
});

// ---------- tunnel (MODE=bots without PUBLIC_URL) ----------
function startTunnel() {
  console.log('[tunnel] starting cloudflared quick tunnel...');
  const child = spawn('npx', ['-y', 'cloudflared', 'tunnel', '--url', 'http://localhost:' + PORT], { stdio: ['ignore', 'pipe', 'pipe'] });
  const onData = (d) => {
    const m = !publicUrl && String(d).match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
    if (m) { publicUrl = m[0]; console.log('[tunnel] PUBLIC_URL = ' + publicUrl); }
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('error', (e) => console.log('[tunnel] could not start: ' + e.message + ' (callbacks fall back to the Host header; set PUBLIC_URL)'));
  child.on('exit', (c) => console.log('[tunnel] exited (' + c + ')'));
  process.on('exit', () => child.kill());
  for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => process.exit(0));
}

server.listen(PORT, HOST, () => {
  const yn = (v) => (v ? 'yes' : 'no');
  console.log('Desk robot running at http://localhost:' + PORT);
  console.log('mode: ' + MODE);
  console.log('keys: XAI_API_KEY=' + yn(XAI_API_KEY) + ' WEBHOOK_KEY=' + yn(WEBHOOK_KEY) + ' ELEVENLABS_API_KEY=' + yn(EL_KEY) +
    ' ELEVENLABS_AGENT_ID=' + yn(EL_AGENT) + ' ELEVENLABS_VOICE_ID=' + yn(env.ELEVENLABS_VOICE_ID) + ' PUBLIC_URL=' + yn(publicUrl));
  if (MODE === 'bots' && !publicUrl && !env.RENDER) startTunnel();
});
