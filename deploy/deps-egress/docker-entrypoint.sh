#!/bin/sh
# Signal-forwarding entrypoint for deps-egress (Squid).
# Runs Squid in the foreground while tailing its log files to container stdout/stderr,
# and forwards SIGTERM/SIGINT directly to Squid so `docker stop` finishes within `shutdown_lifetime`.
set -eu

mkdir -p /var/log/squid /var/spool/squid
touch /var/log/squid/access.log /var/log/squid/cache.log
chown -R proxy:proxy /var/log/squid /var/spool/squid

tail -q -n 0 -F /var/log/squid/access.log /var/log/squid/cache.log &
TAIL_PID=$!

squid -N -f /etc/squid/squid.conf &
SQUID_PID=$!

shutdown() {
  kill -TERM "$SQUID_PID" 2>/dev/null || true
  wait "$SQUID_PID" 2>/dev/null || true
  kill -TERM "$TAIL_PID" 2>/dev/null || true
  wait "$TAIL_PID" 2>/dev/null || true
  exit 0
}

trap shutdown TERM INT

wait "$SQUID_PID"
STATUS=$?
kill -TERM "$TAIL_PID" 2>/dev/null || true
wait "$TAIL_PID" 2>/dev/null || true
exit "$STATUS"
