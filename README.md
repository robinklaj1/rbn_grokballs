# Desk Robot (hackathon demo)

A simulated desk robot on one web page: it watches your posture through the laptop camera and nudges you when you slouch. Voice (F2) and Grok Bot delegation (F3) come next.

## Run

Needs **Node 18+** (no npm install, zero dependencies) and Chrome.

```bash
git clone https://github.com/robinklaj1/rbn_grokballs.git
cd rbn_grokballs
node server.js
```

Then open **http://localhost:8787** in Chrome and allow the camera. Use `localhost`, not an IP address: browsers only allow the camera on localhost or https.

## Use (F1: posture coach)

1. Wait for "press Calibrate" (the pose model loads once from the CDN; after that no network is needed).
2. Sit up straight and click **Calibrate** (3 second countdown).
3. Slouch for 10 seconds: the LED ring turns red and the robot speaks a nudge (max one per 30 s). Sit up and the score recovers.

Troubleshooting: if the page says the camera is denied, click the camera icon in Chrome's address bar, allow it, and reload. Check Node with `node -v` (18 or newer).

## Keys

Later features read API keys from a `.env` file next to `server.js` (`KEY=value` per line). `.env` is git-ignored and keys never go into the HTML.

## Files

- `index.html`: the whole page (robot, camera + posture, task board).
- `server.js`: local server on port 8787. Routes: `/`, `GET /api/events` (SSE), stubs `POST /api/delegate`, `POST /api/callback`, `POST /api/tts`.

## Deploy to Render

1. In the Render dashboard, click **New > Blueprint** and pick this repo (`robinklaj1/rbn_grokballs`). Render reads `render.yaml`.
2. When prompted, fill in the 4 secret env vars: `ELEVENLABS_API_KEY`, `ELEVENLABS_AGENT_ID`, `XAI_API_KEY`, `WEBHOOK_KEY`. `MODE` is already set to `bots`.
3. Click deploy. The service is live at its `https://<name>.onrender.com` URL.

`PUBLIC_URL` is set automatically from Render's `RENDER_EXTERNAL_URL`, so bot callbacks reach `/api/callback`. No cloudflared tunnel runs on Render. The local one-command run (`node server.js` on port 8787) is unchanged.
