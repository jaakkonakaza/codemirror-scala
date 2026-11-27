#!/bin/sh
# Report readiness after installing the SIGTERM handler to prevent a signal race.
# The child stays in this shell's process group.
trap '' TERM
body="{\"jsonrpc\":\"2.0\",\"method\":\"fixture/ready\",\"params\":{\"pid\":$$}}"
printf 'Content-Length: %s\r\n\r\n%s' "${#body}" "$body"
sleep 30 &
wait
