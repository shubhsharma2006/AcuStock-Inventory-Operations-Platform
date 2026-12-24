#!/bin/bash
set -e
cd "$(dirname "$0")"
haproxy -c -f haproxy.cfg
dir=$(mktemp -d /private/tmp/acustock-ha.XXXXXXXX)
echo "$dir"
pids=()
trap 'kill "${pids[@]}" 2>/dev/null || true' EXIT
for port in 6395 6396; do
  replica=()
  if [ "$port" = 6396 ]; then replica=(--replicaof 127.0.0.1 6395); fi
  redis-server --port "$port" --bind 127.0.0.1 --dir "$dir" --save "" --appendonly no --repl-diskless-sync-delay 0 "${replica[@]}" > "$dir/$port.log" 2>&1 &
  pids+=($!)
done
for port in 26395 26396 26397; do
  cat > "$dir/$port.conf" <<CONFIG
bind 127.0.0.1
port $port
dir $dir
sentinel monitor pos 127.0.0.1 6395 2
sentinel down-after-milliseconds pos 2000
sentinel failover-timeout pos 15000
CONFIG
  redis-sentinel "$dir/$port.conf" > "$dir/$port.log" 2>&1 &
  pids+=($!)
done
haproxy -db -f haproxy.cfg &
pids+=($!)
wait "$!"
