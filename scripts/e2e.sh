#!/usr/bin/env bash
# End-to-end proof: hub server + macOS host/client over real HTTP.
# Usage: bash scripts/e2e.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d)"
PORT="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"
TOKEN="e2e-$(date +%s)-$RANDOM"
HUB_PID=""
SERVE_PID=""

cleanup() {
  [ -n "$SERVE_PID" ] && kill "$SERVE_PID" 2>/dev/null || true
  [ -n "$HUB_PID" ] && kill "$HUB_PID" 2>/dev/null || true
  rm -rf "$TMP"
}
trap cleanup EXIT

echo "== node $(node --version)"

echo "== start hub on 127.0.0.1:$PORT"
BRIDGE_DATA_DIR="$TMP/hub" BRIDGE_TOKEN="$TOKEN" BRIDGE_PORT="$PORT" \
  node "$ROOT/apps/server/src/index.js" >"$TMP/hub.log" 2>&1 &
HUB_PID=$!

for _ in $(seq 1 100); do
  if curl -sf "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1; then break; fi
  sleep 0.1
done
curl -sf "http://127.0.0.1:$PORT/healthz" >/dev/null || { cat "$TMP/hub.log"; echo "hub did not start"; exit 1; }

echo "== build macOS binary"
(cd "$ROOT/apps/macos" && swift build --disable-sandbox --scratch-path .build --cache-path "$TMP/swift-cache" >/dev/null)
BIN="$(cd "$ROOT/apps/macos" && swift build --disable-sandbox --scratch-path .build --cache-path "$TMP/swift-cache" --show-bin-path)/dsh-bridge"
[ -x "$BIN" ] || { echo "missing binary at $BIN"; exit 1; }

CONFIG="$TMP/macos.json"
echo "== register"
"$BIN" register --hub "http://127.0.0.1:$PORT" --token "$TOKEN" --name "e2e-mac" --config "$CONFIG"
"$BIN" doctor --config "$CONFIG"

echo "== push local DSH sessions"
"$BIN" push --limit 2 --config "$CONFIG"

echo "== list from the hub"
"$BIN" list --limit 10 --json --config "$CONFIG" >"$TMP/list.json"
python3 - "$TMP/list.json" <<'PY'
import json, sys
data = json.load(open(sys.argv[1]))
sessions = data.get("sessions") or []
assert sessions, "hub returned no sessions"
print("hub has", len(sessions), "session(s); first:", sessions[0]["id"], "-", sessions[0]["title"][:50])
PY
SID="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["sessions"][0]["id"])' "$TMP/list.json")"
DEVICE="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["deviceId"])' "$CONFIG")"

echo "== show one session"
# 不能直接 | head:set -o pipefail 下 head 提前关闭管道会让 show 收到 SIGPIPE(exit 141),
# 会话内容变长后就会随机失败。先落盘再截取。
"$BIN" show "$SID" --config "$CONFIG" >"$TMP/show.txt" 2>&1
head -4 "$TMP/show.txt"

echo "== live hub: host serves while client asks for the session"
"$BIN" serve --config "$CONFIG" --push-every 9999 --poll-wait 20 >"$TMP/serve.log" 2>&1 &
SERVE_PID=$!

LIVE=""
for _ in $(seq 1 60); do
  BODY="$(curl -s -X POST "http://127.0.0.1:$PORT/v1/hub/sessions/$SID/fetch" \
    -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
    -d "{\"deviceId\":\"$DEVICE\"}" || true)"
  if echo "$BODY" | grep -q '"source":"live"'; then LIVE="$BODY"; break; fi
  sleep 0.5
done
[ -n "$LIVE" ] || { echo "live hub did not answer"; cat "$TMP/serve.log"; exit 1; }
echo "$LIVE" | python3 -c 'import json,sys; d=json.load(sys.stdin); assert d["source"]=="live"; print("live hub ok:", d["session"]["title"])'

echo "== offline fallback after stopping the host"
kill "$SERVE_PID" 2>/dev/null || true
SERVE_PID=""
sleep 0.5
curl -s -X POST "http://127.0.0.1:$PORT/v1/hub/sessions/$SID/fetch" \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d "{\"deviceId\":\"$DEVICE\",\"fallback\":\"stored\"}" \
  | python3 -c 'import json,sys; d=json.load(sys.stdin); assert d["source"]=="stored"; print("stored fallback ok:", d["session"]["id"])'

echo "== full sync retains sessions beyond the recent-scan limit"
INVENTORY="$TMP/inventory"
FULL_CONFIG="$TMP/full-sync.json"
python3 - "$INVENTORY" <<'PY'
import json, pathlib, sys
for i in range(51):
    sid = f'full-session-{i}'
    directory = pathlib.Path(sys.argv[1]) / 'workspace' / sid
    directory.mkdir(parents=True)
    (directory / 'session.v4.jsonl').write_text(json.dumps({'type': 'session', 'id': sid, 'createdAt': 1767225600000}))
PY
"$BIN" register --hub "http://127.0.0.1:$PORT" --token "$TOKEN" --name e2e-full --config "$FULL_CONFIG"
"$BIN" push --sessions-dir "$INVENTORY" --config "$FULL_CONFIG" --limit 51
"$BIN" push --sessions-dir "$INVENTORY" --config "$FULL_CONFIG" --limit 51 --json \
  | python3 -c 'import json,sys; r=json.load(sys.stdin); assert (r["pushed"],r["skipped"],r["scanned"]) == (0,51,51), r'
python3 - "$INVENTORY/workspace/full-session-10/session.v4.jsonl" <<'PYEDIT'
import json, sys
with open(sys.argv[1], 'a') as f:
    f.write('\n' + json.dumps({'type':'session/title','time':1767225610000,'data':{'title':'Edited'}}))
PYEDIT
"$BIN" push --sessions-dir "$INVENTORY" --config "$FULL_CONFIG" --limit 51 --json \
  | python3 -c 'import json,sys; r=json.load(sys.stdin); assert (r["pushed"],r["skipped"]) == (1,50), r'
# Deletions performed outside this Mac invalidate previously confirmed file versions.
curl -fsS -X DELETE -H "authorization: Bearer $TOKEN" "http://127.0.0.1:$PORT/v1/sessions/full-session-0" >/dev/null
"$BIN" push --sessions-dir "$INVENTORY" --config "$FULL_CONFIG" --limit 51 >/dev/null
curl -fsS -H "authorization: Bearer $TOKEN" "http://127.0.0.1:$PORT/v1/sessions/full-session-0" >/dev/null
"$BIN" push --sessions-dir "$INVENTORY" --config "$FULL_CONFIG" --full --json \
  | python3 -c 'import json,sys; r=json.load(sys.stdin); assert r["scanned"] == 51 and r["removed"] == 0, r'
if "$BIN" push --sessions-dir "$INVENTORY" --config "$FULL_CONFIG" --full --limit 2; then
  echo "full sync accepted a truncated inventory" >&2
  exit 1
fi

echo
echo "E2E OK"
