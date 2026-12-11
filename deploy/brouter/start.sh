#!/bin/bash
set -eu

java -Xmx768m -DmaxRunningTime=16 -cp brouter.jar btools.server.RouteServer \
  segments4 profiles2 customprofiles 17777 2 127.0.0.1 >/dev/null &
router_pid=$!
caddy run --config Caddyfile --adapter caddyfile &
proxy_pid=$!

cleanup() {
  kill "$router_pid" "$proxy_pid" 2>/dev/null || true
  wait "$router_pid" "$proxy_pid" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 143' TERM INT
wait -n "$router_pid" "$proxy_pid"
