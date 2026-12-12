#!/usr/bin/env bash
# Smoke test for the desk robot server. Usage: scripts/smoke.sh [base_url]  (default http://localhost:8787)
# Needs bash, curl, grep, timeout. Exits nonzero if any check fails.
BASE=${1:-http://localhost:8787}
BASE=${BASE%/}
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"; [ -n "$SSE_PID" ] && kill "$SSE_PID" 2>/dev/null' EXIT
FAIL=0
pass() { echo "PASS $*"; }
fail() { echo "FAIL $*"; FAIL=1; }

# 1. GET /
code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 60 "$BASE/")
[ "$code" = 200 ] && pass "GET / -> 200" || fail "GET / -> $code"

# 2. SSE for 30 s: initial hello plus keepalive comments
timeout 30 curl -sN -D "$TMP/sse.h" "$BASE/api/events" > "$TMP/sse.txt"
grep -q 'event: hello' "$TMP/sse.txt" && pass "SSE initial hello event" || fail "SSE initial hello event missing"
pings=$(grep -c '^: ping' "$TMP/sse.txt")
[ "$pings" -ge 1 ] && pass "SSE keepalive comments in 30 s: $pings" || fail "SSE keepalive comments in 30 s: 0"
grep -qi '^content-type: text/event-stream' "$TMP/sse.h" && pass "SSE content-type text/event-stream" || fail "SSE content-type wrong"

# 3. voice session
code=$(curl -s -o "$TMP/voice.json" -w '%{http_code}' --max-time 20 "$BASE/api/voice-session")
if [ "$code" = 200 ] && grep -q '"signedUrl":"wss\?://' "$TMP/voice.json"; then pass "GET /api/voice-session -> signedUrl"
else fail "GET /api/voice-session -> $code, no signedUrl"; fi

# 4. TTS
code=$(curl -s -o "$TMP/tts.bin" -D "$TMP/tts.h" -w '%{http_code}' --max-time 30 -X POST "$BASE/api/tts" \
  -H 'Content-Type: application/json' -d '{"text":"smoke test"}')
size=$(wc -c < "$TMP/tts.bin")
if [ "$code" = 200 ] && grep -qi '^content-type: audio/mpeg' "$TMP/tts.h" && [ "$size" -gt 1000 ]; then pass "POST /api/tts -> audio/mpeg, $size bytes"
else fail "POST /api/tts -> $code, $size bytes: $(head -c 150 "$TMP/tts.bin" | tr -d '\n')"; fi

# 5. delegate round trip: SSE opened before the POST, done within 20 s
timeout 40 curl -sN "$BASE/api/events" > "$TMP/d.txt" &
SSE_PID=$!
sleep 2
start=$(date +%s%N)
resp=$(curl -s --max-time 20 -X POST "$BASE/api/delegate" -H 'Content-Type: application/json' -d '{"task":"what is the capital of France?"}')
id=$(printf '%s' "$resp" | sed -nE 's/.*"task_id":"([^"]+)".*/\1/p')
if [ -z "$id" ]; then
  fail "POST /api/delegate -> no task_id: $(printf '%s' "$resp" | head -c 150)"
else
  for _ in $(seq 1 110); do
    grep "$id" "$TMP/d.txt" | grep -qE '"status":"(done|error)"' && break
    sleep 0.2
  done
  end=$(date +%s%N)
  secs=$(awk -v s="$start" -v e="$end" 'BEGIN{printf "%.2f", (e-s)/1e9}')
  final=$(grep "$id" "$TMP/d.txt" | grep -E '"status":"(done|error)"' | tail -1 | sed 's/^data: //')
  if printf '%s' "$final" | grep -q '"status":"done"' && awk -v x="$secs" 'BEGIN{exit !(x <= 20)}'; then
    pass "delegate done in ${secs}s: $final"
  else
    fail "delegate not done within 20 s (${secs}s): ${final:-no final event}"
  fi
fi
kill "$SSE_PID" 2>/dev/null; SSE_PID=

[ "$FAIL" = 0 ] && echo "ALL PASS $BASE" || echo "SOME FAILED $BASE"
exit $FAIL
