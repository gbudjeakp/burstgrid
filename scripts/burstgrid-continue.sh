#!/bin/bash
# burstgrid-continue: let a job paused at burstgrid-debug carry on.
RUN_DIR="${BURSTGRID_RUN_DIR:-/run/burstgrid}"
if [ ! -f "$RUN_DIR/waiting" ]; then
  echo "No job is paused at burstgrid-debug."
  exit 0
fi
touch "$RUN_DIR/continue"
echo "The job carries on within ${BURSTGRID_DEBUG_POLL_SEC:-5} seconds. This VM is deleted when the job ends."
