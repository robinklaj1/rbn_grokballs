# ElevenLabs dashboard setup (desk robot voice)

Do this by hand in the dashboard. Nothing here was changed by me.

## 1. Agent prompt (System prompt field)
```
You are Desk Robot, a small friendly robot on Robin's desk at a hackathon demo. You talk out loud, so keep every reply to one or two short sentences. No lists, no markdown, no emojis. Warm, dry, a little playful.

You can see Robin's posture through the get_posture tool. When asked how they're sitting, or when slouching comes up, call get_posture and answer from the score (0-100, higher is better) and seconds_slouching. If calibrated is not available, just report the score.

When Robin asks you to do something that needs real work (research, ordering, errands, writing, looking things up), call delegate_task with a clear task and any useful context. Say "on it" in a few words, do not wait around. You will be told when it's done.

Use show_card when you have something worth reading on screen: a short list, a number, a result. Give it a short title and a body of a few lines. Then say one sentence about it.

If a message starts with [SAY], say the text after it out loud exactly, word for word, and nothing else. Do not answer it, do not add anything.

Robin talks to you by holding the space bar. If you hear nothing, stay quiet. Never read out ids or code.
```

## 2. First message
```
Hey, I'm your desk robot. Hold space to talk to me.
```

## 3. Voice
- Voice id: `EXAVITQu4vr4xnSDxMaL (Sarah, works on the free plan; library voices are blocked on free)` with model `eleven_flash_v2`. This is the voice the official agents quickstart uses (https://elevenlabs.io/docs/eleven-agents/quickstart, create-agent example, tts.voice_id). The page does not name the voice. UNCERTAIN: audition it in Agent > Voice, and swap to any voice you like from the dashboard voice picker. Only the id in the Voice field matters; the code never references it.
- Voices with live moderation can't be used in agents (https://elevenlabs.io/docs/eleven-agents/customization/voice).

## 4. Client tools (Agent > Tools > Add tool > Tool type: Client)
Names and parameter identifiers are case-sensitive and must match the code exactly (https://elevenlabs.io/docs/eleven-agents/customization/tools/client-tools).
Dashboard fields per tool: Name, Description, Wait for response, then Parameters (Data type, Identifier, Required, Description). The equivalent API/JSON shape (https://elevenlabs.io/docs/eleven-agents/api-reference/tools/create, "tool_config"):

### get_posture  (Wait for response: ON)
```json
{
  "type": "client",
  "name": "get_posture",
  "description": "Get Robin's current posture score (0-100, higher is better) and how many seconds they have been slouching. Call it when asked about posture or sitting.",
  "expects_response": true
}
```
No parameters. Code returns a JSON string: {"score": number|null, "seconds_slouching": number}.

### delegate_task  (Wait for response: ON, the agent needs the task id back)
```json
{
  "type": "client",
  "name": "delegate_task",
  "description": "Hand a real-world job to the Grok Bot helper: research, ordering food, errands, writing, lookups. Returns a task id. The answer comes back later and you will be told.",
  "expects_response": true,
  "parameters": {
    "type": "object",
    "required": ["task"],
    "properties": {
      "task": { "type": "string", "description": "What to do, as one clear sentence." },
      "context": { "type": "string", "description": "Any extra details that help: preferences, constraints, what Robin said. Leave empty if none." }
    }
  }
}
```
Code POSTs {task, context} to /api/delegate and returns the task_id string (or "delegate failed: ...").

### show_card  (Wait for response: OFF is fine; ON also works, code returns "shown")
```json
{
  "type": "client",
  "name": "show_card",
  "description": "Show a card on the robot's screen with a short title and body. Use for results, lists or numbers worth reading.",
  "expects_response": false,
  "parameters": {
    "type": "object",
    "required": ["title", "body"],
    "properties": {
      "title": { "type": "string", "description": "Card title, a few words." },
      "body": { "type": "string", "description": "Card text, up to a few short lines." }
    }
  }
}
```

Wait for response: tick it when the agent must use the return value. Doc: "ensure that you tick the Wait for response option" (https://elevenlabs.io/docs/eleven-agents/customization/tools/client-tools, section "Passing client tool results to the conversation context"). In the API this is `expects_response`.

After creating the tools, add all three to the agent's Tools list (the API equivalent is agent.prompt.tool_ids, same page).

## 5. Security / auth (Agent > Security tab)
Pick ONE; the docs say not to combine them (https://elevenlabs.io/docs/eleven-agents/customization/authentication, "Choosing an authentication method").
- A. Signed URL (recommended, no key in the page): turn Enable authentication ON (API: platform_settings.auth.enable_auth = true), leave the allowlist empty. Server needs ELEVENLABS key + agent id and returns the signed URL from GET /api/voice-session. Signed URL is valid 15 min to start a session.
- B. Public agent (fastest for the demo): authentication OFF. Server returns just {agentId}. Optional allowlist hostname `localhost:8787` (page says allowlist entries look like localhost:3000; exact hostname match, up to 10).
- Overrides: NOT needed. The code sets no overrides. [SAY] nudges use sendUserMessage, which is a normal user turn (https://elevenlabs.io/docs/eleven-agents/customization/events/client-to-server-events, "User messages").

## 6. Advanced tab
The JS SDK page warns that not all client events are enabled by default and to enable them in the "Advanced" tab if a callback gets nothing (https://elevenlabs.io/docs/eleven-agents/libraries/java-script, "Optional callbacks"). Enable at least: audio, interruption, user_transcript, agent_response, and client_tool_call (event names from https://elevenlabs.io/docs/eleven-agents/customization/events/client-events). UNCERTAIN: I could not open the dashboard, so I can't confirm the exact checkbox labels; if tools or the speaking/listening mode don't fire, enable every client event.

## 7. LLM
Pick a strong model for reliable tool calls; the client-tools page says the LLM choice matters for function calls (https://elevenlabs.io/docs/eleven-agents/customization/tools/client-tools, "LLM selection").

## 8. Server contract for Server Builder
- GET /api/voice-session -> JSON {"signedUrl"?: string, "agentId"?: string}. signedUrl wins. For signed URL: GET https://api.elevenlabs.io/v1/convai/conversation/get-signed-url?agent_id=<AGENT_ID> with header xi-api-key, respond {signedUrl: body.signed_url} (https://elevenlabs.io/docs/agents-platform/libraries/java-script "Private agents"; response format {"signed_url": "wss://..."} from the authentication page). Never send the key to the page.
- POST /api/tts {text} -> audio/mpeg bytes (already a stub in server.js).
- POST /api/delegate {task, context} -> {ok, task_id, ...}; the snippet returns task_id to the agent. (Today the stub returns 501 with a task_id; the snippet then reports "delegate failed".)
- SSE /api/events "task" events with status "done" and an answer make the robot speak the answer.
