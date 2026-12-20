#!/usr/bin/env bash
# Runs the subdomain attach repeatedly until nothing is left deferred.
#
# Netlify's free plan caps primary-domain changes at ~3 per hour, so a large
# batch cannot finish in one pass. Each pass attaches what the limit allows,
# defers the rest, and exits 10. This wrapper waits, then runs again, until the
# script exits 0 (everything done, or nothing left to do).
#
# Exit codes it reacts to:
#   0  -> done; stop.
#   10 -> Netlify hourly limit hit; wait INTERVAL, then another pass.
#   20 -> transient/network error (e.g. no connectivity after wake); wait
#         RETRY_INTERVAL, then retry. This keeps the loop alive through blips.
#   *  -> a real problem (bad config/token); stop so you can look.
#
# Usage:
#   ./run-until-done.sh                 # all eligible projects
#   ./run-until-done.sh --provider netlify
#   INTERVAL=3900 ./run-until-done.sh   # override wait between passes (seconds)
#   RETRY_INTERVAL=120 ./run-until-done.sh   # override wait after a network error
#
# Run it in the background so it survives across the hours:
#   nohup ./run-until-done.sh > run.log 2>&1 &
# Watch progress with:  tail -f run.log
# Stop it (the loop and any pass in progress):
#   pkill -f run-until-done.sh && pkill -f 'node src/index.js'
# Then re-run the same nohup line; it resumes where it left off.

set -u
cd "$(dirname "$0")"

INTERVAL="${INTERVAL:-3900}"        # seconds between passes; 65 min by default
RETRY_INTERVAL="${RETRY_INTERVAL:-120}" # seconds to wait after a transient error

while true; do
  echo "[run-until-done] $(date): starting a pass"
  node src/index.js "$@"
  code=$?

  if [ "$code" -eq 0 ]; then
    echo "[run-until-done] $(date): all done."
    break
  elif [ "$code" -eq 10 ]; then
    echo "[run-until-done] $(date): Netlify hourly limit hit; sleeping ${INTERVAL}s then continuing..."
    sleep "$INTERVAL"
  elif [ "$code" -eq 20 ]; then
    echo "[run-until-done] $(date): transient/network error; retrying in ${RETRY_INTERVAL}s..."
    sleep "$RETRY_INTERVAL"
  else
    echo "[run-until-done] $(date): script exited with code $code; stopping so you can look." >&2
    exit "$code"
  fi
done
